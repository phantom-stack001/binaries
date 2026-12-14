import { and, eq, isNull } from "drizzle-orm";

import type { Database } from "../db/index.js";
import { campaigns, deliveryJobAttempts, deliveryJobs } from "../db/schema.js";
import { loadWorkerEnv } from "../env.js";
import { MailboxError } from "../mail/errors.js";
import { submitSingleRecipientMessage } from "../mail/smtp.js";
import {
  campaignDeliveryIdempotencyKey,
  loadQueueEnv,
} from "../queue/configuration.js";
import { loadCampaignSenderEnv, resolveCampaignMailAddresses } from "./campaign-mail-addresses.js";
import { loadActiveMailConfig } from "./mail-provider.js";
import { recordQueueEvent } from "./queue-events.js";
import { recheckRecipientEligibility } from "./simulation-processor.js";
import {
  msUntilUtcMidnight,
  releaseDailySendSlot,
  reserveDailySendSlot,
} from "./daily-send-cap.js";

export type DeliverySkipReason =
  | "campaign_cancelled"
  | "campaign_paused"
  | "recipient_ineligible"
  | "contact_missing"
  | "daily_cap_exceeded";

export type DeliveryResult =
  | { outcome: "completed"; providerMessageId: string | null }
  | { outcome: "skipped"; reason: DeliverySkipReason; message: string }
  | { outcome: "deferred"; reason: "daily_cap_exceeded"; message: string; delayMs: number }
  | { outcome: "paused"; message: string }
  | { outcome: "failed"; code: string; message: string; retryable: boolean };

export function isRetryableMailboxError(error: MailboxError) {
  if (error.code === "SMTP_UNCERTAIN") return false;
  if (error.code === "SMTP_REJECTED" || error.code === "SMTP_SEND_FAILED") return false;
  if (error.status === 400 || error.status === 404) return false;
  return error.status === 502 || error.status === 503;
}

export const TERMINAL_DELIVERY_JOB_STATUSES = new Set([
  "delivered",
  "send_failed",
  "skipped",
  "cancelled",
  "simulation_completed",
  "simulation_failed",
]);

export async function deliverCampaignJob(
  db: Database,
  deliveryJobId: string,
): Promise<DeliveryResult> {
  const env = loadQueueEnv();
  if (env.QUEUE_SIMULATION_ONLY) {
    return {
      outcome: "failed",
      code: "delivery_disabled",
      message: "Live campaign delivery requires QUEUE_SIMULATION_ONLY=false",
      retryable: false,
    };
  }

  const [job] = await db.select().from(deliveryJobs).where(eq(deliveryJobs.id, deliveryJobId)).limit(1);
  if (!job) {
    return { outcome: "failed", code: "job_not_found", message: "Job not found", retryable: false };
  }

  if (job.providerMessageId) {
    return { outcome: "completed", providerMessageId: job.providerMessageId };
  }

  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, job.campaignId)).limit(1);
  if (!campaign) {
    return { outcome: "failed", code: "campaign_not_found", message: "Campaign not found", retryable: false };
  }

  if (campaign.status === "cancelled") {
    return { outcome: "skipped", reason: "campaign_cancelled", message: "Campaign was cancelled" };
  }
  if (campaign.queuePaused || campaign.status === "paused") {
    return { outcome: "paused", message: "Campaign is paused" };
  }

  const eligibility = await recheckRecipientEligibility(db, job.userId, job.campaignRecipientId);
  if (!eligibility.eligible) {
    return {
      outcome: "skipped",
      reason: eligibility.reason === "contact_missing" ? "contact_missing" : "recipient_ineligible",
      message: eligibility.reason,
    };
  }

  const workerEnv = loadWorkerEnv();
  const { loaded } = await loadActiveMailConfig(db, workerEnv);
  if (!loaded.ok) {
    return {
      outcome: "failed",
      code: "mail_not_configured",
      message: "Outbound mail is not configured on this worker",
      retryable: false,
    };
  }

  const reservation = await reserveDailySendSlot(env);
  if (!reservation.allowed) {
    return {
      outcome: "deferred",
      reason: "daily_cap_exceeded",
      message: `Daily send cap of ${reservation.cap} messages has been reached`,
      delayMs: msUntilUtcMidnight(),
    };
  }

  try {
    const campaignSender = loadCampaignSenderEnv();
    const addresses = resolveCampaignMailAddresses({
      campaignFromEnv: campaignSender.CAMPAIGN_FROM_EMAIL,
      campaignReplyToEnv: campaignSender.CAMPAIGN_REPLY_TO_EMAIL,
      campaignSenderEmail: campaign.senderEmail,
      configFromEmail: loaded.config.fromEmail,
      configReplyToEmail: loaded.config.email,
    });
    const submitted = await submitSingleRecipientMessage(loaded.config, {
      to: eligibility.email,
      subject: campaign.subject,
      text: campaign.bodyText || campaign.subject,
      html: campaign.bodyHtml || `<p>${campaign.bodyText || campaign.subject}</p>`,
      idempotencyKey: campaignDeliveryIdempotencyKey(deliveryJobId),
      from: addresses.fromEmail,
      replyTo: addresses.replyToEmail,
    });

    if (!submitted.accepted) {
      await releaseDailySendSlot(env).catch(() => undefined);
      return {
        outcome: "failed",
        code: "SMTP_REJECTED",
        message: submitted.response || "The outgoing server rejected the message.",
        retryable: false,
      };
    }

    return {
      outcome: "completed",
      providerMessageId: submitted.providerId || submitted.messageId || null,
    };
  } catch (error) {
    await releaseDailySendSlot(env).catch(() => undefined);
    if (error instanceof MailboxError) {
      return {
        outcome: "failed",
        code: error.code,
        message: error.message,
        retryable: isRetryableMailboxError(error),
      };
    }
    return {
      outcome: "failed",
      code: "send_failed",
      message: error instanceof Error ? error.message : "Send failed",
      retryable: true,
    };
  }
}

export async function persistDeliveryOutcome(
  db: Database,
  deliveryJobId: string,
  result: DeliveryResult,
  attemptNumber: number,
) {
  const now = new Date();
  const attemptId = crypto.randomUUID();

  if (result.outcome === "completed") {
    await db.insert(deliveryJobAttempts).values({
      id: attemptId,
      deliveryJobId,
      attemptNumber,
      status: "delivered",
      startedAt: now,
      finishedAt: now,
    });
    await db
      .update(deliveryJobs)
      .set({
        status: "delivered",
        attemptCount: attemptNumber,
        finishedAt: now,
        updatedAt: now,
        lastErrorCode: null,
        lastErrorMessage: null,
        providerMessageId: result.providerMessageId,
      })
      .where(eq(deliveryJobs.id, deliveryJobId));
    await recordQueueEvent(db, {
      deliveryJobId,
      eventType: "job_delivered",
      metadata: { attemptNumber, providerMessageId: result.providerMessageId },
    });
    return;
  }

  if (result.outcome === "paused") {
    await db.insert(deliveryJobAttempts).values({
      id: attemptId,
      deliveryJobId,
      attemptNumber,
      status: "skipped",
      startedAt: now,
      finishedAt: now,
      errorCode: "campaign_paused",
      errorMessage: result.message,
    });
    await db
      .update(deliveryJobs)
      .set({
        status: "queued",
        bullmqJobId: null,
        attemptCount: attemptNumber,
        finishedAt: null,
        updatedAt: now,
        lastErrorCode: "campaign_paused",
        lastErrorMessage: result.message,
        skipReason: null,
      })
      .where(
        and(
          eq(deliveryJobs.id, deliveryJobId),
          eq(deliveryJobs.attemptCount, attemptNumber),
          eq(deliveryJobs.status, "processing"),
          isNull(deliveryJobs.providerMessageId),
        ),
      );
    await recordQueueEvent(db, {
      deliveryJobId,
      eventType: "job_paused_requeued",
      metadata: { reason: "campaign_paused" },
    });
    return;
  }

  if (result.outcome === "deferred") {
    await db.insert(deliveryJobAttempts).values({
      id: attemptId,
      deliveryJobId,
      attemptNumber,
      status: "retry_wait",
      startedAt: now,
      finishedAt: now,
      errorCode: result.reason,
      errorMessage: result.message,
    });
    await db
      .update(deliveryJobs)
      .set({
        status: "retry_wait",
        attemptCount: attemptNumber,
        finishedAt: null,
        updatedAt: now,
        lastErrorCode: result.reason,
        lastErrorMessage: result.message,
        skipReason: null,
      })
      .where(eq(deliveryJobs.id, deliveryJobId));
    await recordQueueEvent(db, {
      deliveryJobId,
      eventType: "job_deferred_daily_cap",
      metadata: { delayMs: result.delayMs },
    });
    throw Object.assign(new Error("DELIVERY_DEFER_CAP"), { delayMs: result.delayMs });
  }

  if (result.outcome === "skipped") {
    await db.insert(deliveryJobAttempts).values({
      id: attemptId,
      deliveryJobId,
      attemptNumber,
      status: "skipped",
      startedAt: now,
      finishedAt: now,
      errorCode: result.reason,
      errorMessage: result.message,
    });
    await db
      .update(deliveryJobs)
      .set({
        status: "skipped",
        skipReason: result.reason,
        attemptCount: attemptNumber,
        finishedAt: now,
        updatedAt: now,
        lastErrorCode: result.reason,
        lastErrorMessage: result.message,
      })
      .where(eq(deliveryJobs.id, deliveryJobId));
    await recordQueueEvent(db, {
      deliveryJobId,
      eventType: "job_skipped",
      metadata: { reason: result.reason },
    });
    return;
  }

  await db.insert(deliveryJobAttempts).values({
    id: attemptId,
    deliveryJobId,
    attemptNumber,
    status: "send_failed",
    startedAt: now,
    finishedAt: now,
    errorCode: result.code,
    errorMessage: result.message,
  });

  const [job] = await db.select().from(deliveryJobs).where(eq(deliveryJobs.id, deliveryJobId)).limit(1);
  const maxAttempts = job?.maxAttempts ?? 3;
  const terminal = !result.retryable || attemptNumber >= maxAttempts;

  await db
    .update(deliveryJobs)
    .set({
      status: terminal ? "send_failed" : "retry_wait",
      attemptCount: attemptNumber,
      finishedAt: terminal ? now : null,
      updatedAt: now,
      lastErrorCode: result.code,
      lastErrorMessage: result.message,
    })
    .where(eq(deliveryJobs.id, deliveryJobId));

  await recordQueueEvent(db, {
    deliveryJobId,
    eventType: "job_send_failed",
    metadata: { code: result.code, retryable: result.retryable, terminal },
  });

  if (!terminal) {
    throw new Error("DELIVERY_RETRY");
  }
}
