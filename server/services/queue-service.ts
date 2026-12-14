import { and, desc, eq, ilike, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "../db/index.js";
import {
  campaignRecipients,
  campaigns,
  deliveryJobs,
  queueEvents,
} from "../db/schema.js";
import { AUDIT_ACTIONS } from "../lib/audit-taxonomy.js";
import { resolveRecipientOwnerIdForUserId } from "../lib/org-workspace.js";
import { recordCampaignEvent } from "./campaign-audit.js";
import { recordAuditEvent } from "./audit-log.js";
import { validateCampaignContentFields } from "./campaign-content.js";
import {
  getCampaignById,
  refreshCampaignRecipientSnapshot,
} from "./campaigns.js";
import { isQueueEnabled } from "../queue/connection.js";
import { loadQueueEnv } from "../queue/configuration.js";
import { campaignDispatchBullmqJobId } from "../queue/job-types.js";
import { getCampaignDispatchQueue, getEmailProcessingQueue } from "../queue/queues.js";
import {
  loadBullJobLiveness,
  planResumeJobs,
  resumeBlockReason,
  type ResumeJobSnapshot,
} from "./campaign-resume.js";
import { getDailySendUsage } from "./daily-send-cap.js";
import { recordQueueEvent } from "./queue-events.js";
import {
  cancelPendingJobsForCampaign,
  publishPendingDeliveryJobs,
} from "./queue-reconciliation.js";
import {
  readDispatcherHeartbeat,
  readWorkerHeartbeat,
  type WorkerHealth,
} from "./worker-heartbeat.js";
import type { CampaignStatus } from "../validation/campaigns.js";

const ENQUEUEABLE_STATUSES: CampaignStatus[] = ["ready", "scheduled"];
const ACTIVE_QUEUE_STATUSES: CampaignStatus[] = ["queued", "processing", "sending", "paused"];

export function serializeDeliveryJob(row: typeof deliveryJobs.$inferSelect) {
  return {
    id: row.id,
    campaignId: row.campaignId,
    campaignRecipientId: row.campaignRecipientId,
    userId: row.userId,
    status: row.status,
    bullmqJobId: row.bullmqJobId,
    queueGeneration: row.queueGeneration,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    scheduledAt: row.scheduledAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    skipReason: row.skipReason,
    providerMessageId: row.providerMessageId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getQueueOverview(db: Database, userId: string) {
  const rows = await db
    .select({
      status: deliveryJobs.status,
      count: sql<number>`count(*)::int`,
    })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.userId, userId))
    .groupBy(deliveryJobs.status);

  const stats = {
    pending: 0,
    queued: 0,
    processing: 0,
    simulation_completed: 0,
    simulation_failed: 0,
    delivered: 0,
    send_failed: 0,
    skipped: 0,
    retry_wait: 0,
    cancelled: 0,
    total: 0,
  };

  for (const row of rows) {
    stats.total += row.count;
    const key = row.status as keyof typeof stats;
    if (key in stats && key !== "total") {
      stats[key] = row.count;
    }
  }

  const queueEnv = loadQueueEnv();
  const [dailyUsage, worker, dispatcher] = await Promise.all([
    getDailySendUsage(queueEnv),
    readWorkerHeartbeat(queueEnv),
    readDispatcherHeartbeat(queueEnv),
  ]);

  return {
    stats,
    queueEnabled: isQueueEnabled(),
    simulationOnly: queueEnv.QUEUE_SIMULATION_ONLY,
    dailySendCap: queueEnv.QUEUE_DAILY_SEND_CAP,
    dailySendUsage: dailyUsage,
    worker,
    dispatcher,
  };
}

export async function listDeliveryJobs(
  db: Database,
  userId: string,
  options: {
    page: number;
    limit: number;
    status?: string;
    q?: string;
    campaignId?: string;
  },
) {
  const conditions = [eq(deliveryJobs.userId, userId)];
  if (options.status) conditions.push(eq(deliveryJobs.status, options.status));
  if (options.campaignId) conditions.push(eq(deliveryJobs.campaignId, options.campaignId));
  if (options.q?.trim()) {
    conditions.push(ilike(deliveryJobs.id, `%${options.q.trim()}%`));
  }

  const whereClause = and(...conditions);
  const offset = (options.page - 1) * options.limit;

  const [rows, countRow, recipientRows] = await Promise.all([
    db
      .select()
      .from(deliveryJobs)
      .where(whereClause)
      .orderBy(desc(deliveryJobs.updatedAt))
      .limit(options.limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(deliveryJobs)
      .where(whereClause),
    db
      .select({
        jobId: deliveryJobs.id,
        email: campaignRecipients.email,
      })
      .from(deliveryJobs)
      .innerJoin(campaignRecipients, eq(deliveryJobs.campaignRecipientId, campaignRecipients.id))
      .where(whereClause),
  ]);

  const emailByJob = new Map(recipientRows.map((r) => [r.jobId, r.email]));
  const total = countRow[0]?.count ?? 0;

  return {
    jobs: rows.map((row) => ({
      ...serializeDeliveryJob(row),
      recipientEmail: emailByJob.get(row.id) ?? null,
    })),
    pagination: {
      page: options.page,
      limit: options.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / options.limit)),
    },
  };
}

export async function getDeliveryJobDetail(db: Database, userId: string, jobId: string) {
  const [row] = await db
    .select()
    .from(deliveryJobs)
    .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.userId, userId)))
    .limit(1);
  if (!row) return null;

  const [recipient] = await db
    .select()
    .from(campaignRecipients)
    .where(eq(campaignRecipients.id, row.campaignRecipientId))
    .limit(1);

  const events = await db
    .select()
    .from(queueEvents)
    .where(eq(queueEvents.deliveryJobId, jobId))
    .orderBy(desc(queueEvents.createdAt))
    .limit(20);

  return {
    job: serializeDeliveryJob(row),
    recipientEmail: recipient?.email ?? null,
    events: events.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      metadata: e.metadata ?? null,
      createdAt: e.createdAt.toISOString(),
    })),
  };
}

export async function enqueueCampaignForSimulation(
  db: Database,
  userId: string,
  campaignId: string,
  actorUserId = userId,
) {
  if (!isQueueEnabled()) {
    throw new Error("QUEUE_DISABLED");
  }

  const env = loadQueueEnv();
  const campaign = await getCampaignById(db, userId, campaignId);
  if (!campaign) return null;

  if (ACTIVE_QUEUE_STATUSES.includes(campaign.status as CampaignStatus)) {
    const existing = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(deliveryJobs)
      .where(
        and(
          eq(deliveryJobs.campaignId, campaignId),
          eq(deliveryJobs.queueGeneration, campaign.queueGeneration),
        ),
      );

    let recoveredPending = 0;
    if (!campaign.queuePaused) {
      const orphaned = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(deliveryJobs)
        .where(
          and(
            eq(deliveryJobs.campaignId, campaignId),
            eq(deliveryJobs.queueGeneration, campaign.queueGeneration),
            eq(deliveryJobs.status, "pending"),
            isNull(deliveryJobs.bullmqJobId),
          ),
        );
      const orphanCount = orphaned[0]?.count ?? 0;
      if (orphanCount > 0) {
        const published = await publishPendingDeliveryJobs(db, campaignId);
        recoveredPending = published.published;
        const dispatchQueue = getCampaignDispatchQueue();
        await dispatchQueue.add(
          "dispatch",
          { campaignId },
          {
            jobId: campaignDispatchBullmqJobId(campaignId, campaign.queueGeneration, Date.now()),
          },
        );
      }
    }

    return {
      campaign,
      created: 0,
      totalJobs: existing[0]?.count ?? 0,
      idempotent: true,
      recoveredPending,
    };
  }

  if (!ENQUEUEABLE_STATUSES.includes(campaign.status as CampaignStatus)) {
    throw new Error("NOT_ENQUEUEABLE");
  }

  const contentIssues = validateCampaignContentFields({
    senderName: campaign.senderName,
    senderEmail: campaign.senderEmail,
    subject: campaign.subject,
    bodyHtml: campaign.bodyHtml,
    bodyText: campaign.bodyText,
  });
  if (contentIssues.length > 0) {
    throw new Error("INVALID_CONTENT");
  }

  const recipientOwnerId = await resolveRecipientOwnerIdForUserId(db, userId);
  const summary = await refreshCampaignRecipientSnapshot(
    db,
    userId,
    campaignId,
    recipientOwnerId,
    actorUserId,
  );
  if (!summary) return null;
  const eligibleRecipientRows = await db
    .select()
    .from(campaignRecipients)
    .where(
      and(
        eq(campaignRecipients.campaignId, campaignId),
        eq(campaignRecipients.eligibilityStatus, "eligible"),
      ),
    );

  if (eligibleRecipientRows.length === 0) {
    throw new Error("NO_ELIGIBLE_RECIPIENTS");
  }

  const nextGeneration = campaign.queueGeneration + 1;
  const now = new Date();
  const dispatchAt =
    campaign.scheduledAt && campaign.scheduledAt.getTime() > now.getTime()
      ? campaign.scheduledAt
      : now;

  const createdJobs = await db.transaction(async (tx) => {
    const [updatedCampaign] = await tx
      .update(campaigns)
      .set({
        queueGeneration: nextGeneration,
        queuePaused: false,
        status: "queued",
        enqueuedAt: now,
        revision: campaign.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.userId, userId)))
      .returning();

    if (!updatedCampaign) throw new Error("UPDATE_FAILED");

    const jobValues = eligibleRecipientRows.map((recipient) => ({
      id: crypto.randomUUID(),
      campaignId,
      campaignRecipientId: recipient.id,
      userId,
      status: "pending" as const,
      queueGeneration: nextGeneration,
      maxAttempts: env.QUEUE_MAX_ATTEMPTS,
      scheduledAt: dispatchAt,
    }));

    await tx.insert(deliveryJobs).values(jobValues);

    await recordCampaignEvent(tx, {
      campaignId,
      actorUserId,
      eventType: "campaign_updated",
      metadata: {
        action: env.QUEUE_SIMULATION_ONLY ? "enqueue_simulation" : "enqueue_delivery",
        jobs: jobValues.length,
        generation: nextGeneration,
      },
    });

    await recordQueueEvent(tx, {
      campaignId,
      actorUserId,
      eventType: "campaign_enqueued",
      metadata: {
        generation: nextGeneration,
        jobs: jobValues.length,
        simulationOnly: env.QUEUE_SIMULATION_ONLY,
      },
    });

    return jobValues.length;
  });

  const delay = Math.max(0, dispatchAt.getTime() - Date.now());
  const dispatchQueue = getCampaignDispatchQueue();
  await dispatchQueue.add(
    "dispatch",
    { campaignId },
    {
      jobId: campaignDispatchBullmqJobId(campaignId, nextGeneration),
      delay,
    },
  );

  let publishedPending = 0;
  if (delay === 0) {
    const published = await publishPendingDeliveryJobs(db, campaignId);
    publishedPending = published.published;
  }

  const refreshed = await getCampaignById(db, userId, campaignId);
  return {
    campaign: refreshed,
    created: createdJobs,
    totalJobs: createdJobs,
    idempotent: false,
    publishedPending,
    eligibilitySummary: summary,
  };
}

export async function dispatchCampaignJobs(db: Database, campaignId: string) {
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign) throw new Error("CAMPAIGN_NOT_FOUND");
  if (campaign.status === "cancelled") return { published: 0 };
  if (campaign.queuePaused) return { published: 0 };

  const queueEnv = loadQueueEnv();
  const nextStatus = queueEnv.QUEUE_SIMULATION_ONLY ? "processing" : "sending";
  await db
    .update(campaigns)
    .set({ status: nextStatus, updatedAt: new Date() })
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.status, "queued")));

  let published = 0;
  const maxIterations = 50;
  for (let i = 0; i < maxIterations; i += 1) {
    const batch = await publishPendingDeliveryJobs(db, campaignId);
    published += batch.published;
    if (batch.published === 0) break;
  }
  const result = { published };
  await recordQueueEvent(db, {
    campaignId,
    eventType: "campaign_dispatch_completed",
    metadata: result,
  });
  return result;
}

/** @deprecated Use updateCampaignDeliveryProgress */
export async function updateCampaignSimulationProgress(db: Database, campaignId: string) {
  return updateCampaignDeliveryProgress(db, campaignId);
}

export async function updateCampaignDeliveryProgress(db: Database, campaignId: string) {
  const queueEnv = loadQueueEnv();
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign || campaign.queuePaused || campaign.status === "paused" || campaign.status === "cancelled") {
    return;
  }

  const counts = await db
    .select({
      status: deliveryJobs.status,
      count: sql<number>`count(*)::int`,
    })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.campaignId, campaignId))
    .groupBy(deliveryJobs.status);

  const byStatus = new Map(counts.map((c) => [c.status, c.count]));
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  const terminal =
    (byStatus.get("simulation_completed") ?? 0) +
    (byStatus.get("simulation_failed") ?? 0) +
    (byStatus.get("delivered") ?? 0) +
    (byStatus.get("send_failed") ?? 0) +
    (byStatus.get("skipped") ?? 0) +
    (byStatus.get("cancelled") ?? 0);

  if (total > 0 && terminal >= total) {
    if (queueEnv.QUEUE_SIMULATION_ONLY) {
      const failed = byStatus.get("simulation_failed") ?? 0;
      const nextStatus = failed > 0 ? "simulation_failed" : "simulation_completed";
      await db
        .update(campaigns)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(eq(campaigns.id, campaignId));
      try {
        await recordAuditEvent(db, {
          action:
            failed > 0
              ? AUDIT_ACTIONS.campaignSimulationFailed
              : AUDIT_ACTIONS.campaignSimulationCompleted,
          category: "CAMPAIGN",
          actorType: "worker",
          resourceType: "campaign",
          resourceId: campaignId,
          result: failed > 0 ? "failure" : "success",
          metadata: { simulationOnly: true, failedJobs: failed, totalJobs: total },
        });
      } catch (error) {
        console.error(
          "[audit] campaign simulation summary failed",
          error instanceof Error ? error.message : "unknown",
        );
      }
      return;
    }

    const failed = byStatus.get("send_failed") ?? 0;
    const nextStatus = failed > 0 ? "failed" : "completed";
    await db
      .update(campaigns)
      .set({ status: nextStatus, updatedAt: new Date() })
      .where(eq(campaigns.id, campaignId));
    try {
      await recordAuditEvent(db, {
        action:
          failed > 0 ? AUDIT_ACTIONS.campaignDeliveryFailed : AUDIT_ACTIONS.campaignDeliveryCompleted,
        category: "CAMPAIGN",
        actorType: "worker",
        resourceType: "campaign",
        resourceId: campaignId,
        result: failed > 0 ? "failure" : "success",
        metadata: {
          simulationOnly: false,
          failedJobs: failed,
          deliveredJobs: byStatus.get("delivered") ?? 0,
          totalJobs: total,
        },
      });
    } catch (error) {
      console.error(
        "[audit] campaign delivery summary failed",
        error instanceof Error ? error.message : "unknown",
      );
    }
  }
}

export async function pauseCampaignQueue(
  db: Database,
  userId: string,
  campaignId: string,
  actorUserId = userId,
) {
  const campaign = await getCampaignById(db, userId, campaignId);
  if (!campaign) return null;
  if (!["queued", "processing", "sending"].includes(campaign.status)) {
    throw new Error("NOT_PAUSABLE");
  }

  const [row] = await db
    .update(campaigns)
    .set({
      queuePaused: true,
      status: "paused",
      revision: campaign.revision + 1,
      updatedAt: new Date(),
    })
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.userId, userId)))
    .returning();

  await recordQueueEvent(db, {
    campaignId,
    actorUserId,
    eventType: "campaign_paused",
  });

  return row ?? null;
}

export type ResumeCampaignResult = {
  campaign: NonNullable<Awaited<ReturnType<typeof getCampaignById>>>;
  published: number;
  alreadyQueued: number;
  worker: WorkerHealth;
};

export async function resumeCampaignQueue(
  db: Database,
  userId: string,
  campaignId: string,
  actorUserId = userId,
): Promise<ResumeCampaignResult | null> {
  const campaign = await getCampaignById(db, userId, campaignId);
  if (!campaign) return null;

  const worker = isQueueEnabled()
    ? await readWorkerHeartbeat()
    : { status: "stopped" as const, lastSeenAt: null };
  const block = resumeBlockReason({
    campaignStatus: campaign.status,
    queueEnabled: isQueueEnabled(),
    workerStatus: worker.status,
  });
  if (block) throw new Error(block);

  const jobRows = await db
    .select({
      id: deliveryJobs.id,
      status: deliveryJobs.status,
      bullmqJobId: deliveryJobs.bullmqJobId,
      providerMessageId: deliveryJobs.providerMessageId,
    })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.campaignId, campaignId));

  const snapshots: ResumeJobSnapshot[] = jobRows.map((job) => ({
    id: job.id,
    status: job.status,
    bullmqJobId: job.bullmqJobId,
    providerMessageId: job.providerMessageId,
  }));

  let liveness: Awaited<ReturnType<typeof loadBullJobLiveness>>;
  try {
    liveness = await loadBullJobLiveness(
      getEmailProcessingQueue(),
      snapshots.flatMap((job) => (job.bullmqJobId ? [job.bullmqJobId] : [])),
    );
  } catch (error) {
    console.error(
      "[queue] resume could not read delivery jobs",
      campaignId,
      error instanceof Error ? error.message : "unknown",
    );
    throw new Error("RESUME_FAILED", { cause: error });
  }

  const plan = planResumeJobs(snapshots, liveness);
  const nextGeneration = campaign.queueGeneration + 1;
  const now = new Date();
  let opened = false;
  let published: number;
  let openedRow: NonNullable<Awaited<ReturnType<typeof getCampaignById>>>;

  try {
    const [updated] = await db
      .update(campaigns)
      .set({
        queuePaused: false,
        status: "queued",
        queueGeneration: nextGeneration,
        revision: campaign.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.userId, userId), eq(campaigns.status, "paused")))
      .returning();

    if (!updated) throw new Error("NOT_RESUMABLE");
    openedRow = updated;
    opened = true;

    if (plan.republishIds.length > 0) {
      await db
        .update(deliveryJobs)
        .set({
          status: "pending",
          bullmqJobId: null,
          finishedAt: null,
          queueGeneration: nextGeneration,
          updatedAt: now,
          lastErrorCode: null,
          lastErrorMessage: null,
        })
        .where(
          and(
            eq(deliveryJobs.campaignId, campaignId),
            inArray(deliveryJobs.id, plan.republishIds),
            isNull(deliveryJobs.providerMessageId),
          ),
        );
    }

    if (plan.keepIds.length > 0) {
      await db
        .update(deliveryJobs)
        .set({ queueGeneration: nextGeneration, updatedAt: now })
        .where(
          and(eq(deliveryJobs.campaignId, campaignId), inArray(deliveryJobs.id, plan.keepIds)),
        );
    }

    if (plan.alreadyAcceptedIds.length > 0) {
      await db
        .update(deliveryJobs)
        .set({
          status: "delivered",
          finishedAt: now,
          updatedAt: now,
          lastErrorCode: null,
          lastErrorMessage: null,
        })
        .where(
          and(
            eq(deliveryJobs.campaignId, campaignId),
            inArray(deliveryJobs.id, plan.alreadyAcceptedIds),
            sql`${deliveryJobs.providerMessageId} is not null`,
          ),
        );
    }

    // Publish onto the email queue here. A dispatch job alone never reaches the
    // email worker when the dispatcher is down, and reusing the old BullMQ id
    // is discarded while the paused attempt is still retained.
    const dispatched = await dispatchCampaignJobs(db, campaignId);
    if (plan.republishIds.length > 0 && dispatched.published === 0) {
      throw new Error("RESUME_FAILED");
    }

    published = dispatched.published;
  } catch (error) {
    if (opened && !(error instanceof Error && error.message === "NOT_RESUMABLE")) {
      try {
        await db
          .update(campaigns)
          .set({
            status: "paused",
            queuePaused: true,
            updatedAt: new Date(),
          })
          .where(and(eq(campaigns.id, campaignId), eq(campaigns.userId, userId)));
      } catch (revertError) {
        console.error(
          "[queue] resume revert failed",
          campaignId,
          revertError instanceof Error ? revertError.message : "unknown",
        );
      }
    }
    if (error instanceof Error && error.message === "NOT_RESUMABLE") throw error;
    if (error instanceof Error && error.message === "RESUME_FAILED") throw error;
    console.error(
      "[queue] campaign resume failed",
      campaignId,
      error instanceof Error ? error.message : "unknown",
    );
    throw new Error("RESUME_FAILED", { cause: error });
  }

  try {
    await updateCampaignDeliveryProgress(db, campaignId);
  } catch (error) {
    console.error(
      "[queue] resume progress update failed",
      campaignId,
      error instanceof Error ? error.message : "unknown",
    );
  }

  try {
    await recordQueueEvent(db, {
      campaignId,
      actorUserId,
      eventType: "campaign_resumed",
      metadata: {
        queueGeneration: nextGeneration,
        published,
        alreadyQueued: plan.keepIds.length,
        republishRequested: plan.republishIds.length,
        alreadyAccepted: plan.alreadyAcceptedIds.length,
        workerStatus: worker.status,
      },
    });
  } catch (error) {
    console.error(
      "[queue] resume event failed",
      campaignId,
      error instanceof Error ? error.message : "unknown",
    );
  }

  console.info("[queue] campaign resumed", {
    campaignId,
    published,
    alreadyQueued: plan.keepIds.length,
    workerStatus: worker.status,
  });

  const refreshed = await getCampaignById(db, userId, campaignId);
  return {
    campaign: refreshed ?? openedRow,
    published,
    alreadyQueued: plan.keepIds.length,
    worker,
  };
}

export async function cancelCampaignQueue(
  db: Database,
  userId: string,
  campaignId: string,
  actorUserId = userId,
) {
  const campaign = await getCampaignById(db, userId, campaignId);
  if (!campaign) return null;

  const cancellable = [
    "draft",
    "ready",
    "scheduled",
    "queued",
    "processing",
    "sending",
    "paused",
  ];
  if (!cancellable.includes(campaign.status)) {
    throw new Error("NOT_CANCELLABLE");
  }

  await cancelPendingJobsForCampaign(db, campaignId);

  const [row] = await db
    .update(campaigns)
    .set({
      status: "cancelled",
      queuePaused: false,
      revision: campaign.revision + 1,
      updatedAt: new Date(),
    })
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.userId, userId)))
    .returning();

  await recordCampaignEvent(db, {
    campaignId,
    actorUserId,
    eventType: "campaign_cancelled",
    metadata: { source: "queue_cancel" },
  });

  await recordQueueEvent(db, {
    campaignId,
    actorUserId,
    eventType: "campaign_queue_cancelled",
  });

  return row ?? null;
}

export async function retryDeliveryJob(
  db: Database,
  userId: string,
  jobId: string,
  actorUserId = userId,
) {
  if (!isQueueEnabled()) throw new Error("QUEUE_DISABLED");

  const [job] = await db
    .select()
    .from(deliveryJobs)
    .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.userId, userId)))
    .limit(1);

  if (!job) return null;
  if (job.providerMessageId) {
    throw new Error("NOT_RETRYABLE");
  }
  if (!["simulation_failed", "send_failed", "retry_wait", "pending"].includes(job.status)) {
    throw new Error("NOT_RETRYABLE");
  }

  if (job.status !== "pending") {
    await db
      .update(deliveryJobs)
      .set({
        status: "pending",
        bullmqJobId: null,
        updatedAt: new Date(),
        finishedAt: null,
      })
      .where(eq(deliveryJobs.id, jobId));
  } else if (job.bullmqJobId) {
    await db
      .update(deliveryJobs)
      .set({
        bullmqJobId: null,
        updatedAt: new Date(),
      })
      .where(eq(deliveryJobs.id, jobId));
  }

  await publishPendingDeliveryJobs(db, job.campaignId, 1, { jobIds: [jobId] });

  await recordQueueEvent(db, {
    campaignId: job.campaignId,
    deliveryJobId: jobId,
    actorUserId,
    eventType: "job_retry_requested",
  });

  const [updated] = await db.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId)).limit(1);
  return updated ?? null;
}

export async function getCampaignQueueSummary(db: Database, userId: string, campaignId: string) {
  const campaign = await getCampaignById(db, userId, campaignId);
  if (!campaign) return null;

  const counts = await db
    .select({
      status: deliveryJobs.status,
      count: sql<number>`count(*)::int`,
    })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.campaignId, campaignId))
    .groupBy(deliveryJobs.status);

  const recentErrors = await db
    .select({
      id: deliveryJobs.id,
      status: deliveryJobs.status,
      lastErrorCode: deliveryJobs.lastErrorCode,
      lastErrorMessage: deliveryJobs.lastErrorMessage,
      skipReason: deliveryJobs.skipReason,
      providerMessageId: deliveryJobs.providerMessageId,
      updatedAt: deliveryJobs.updatedAt,
    })
    .from(deliveryJobs)
    .where(
      and(
        eq(deliveryJobs.campaignId, campaignId),
        sql`${deliveryJobs.status} in ('send_failed', 'skipped', 'retry_wait')`,
      ),
    )
    .orderBy(desc(deliveryJobs.updatedAt))
    .limit(10);

  const queueEnv = loadQueueEnv();
  const [dailyUsage, worker, dispatcher] = await Promise.all([
    getDailySendUsage(queueEnv),
    readWorkerHeartbeat(queueEnv),
    readDispatcherHeartbeat(queueEnv),
  ]);

  return {
    campaign: {
      id: campaign.id,
      status: campaign.status,
      queuePaused: campaign.queuePaused,
      queueGeneration: campaign.queueGeneration,
      enqueuedAt: campaign.enqueuedAt?.toISOString() ?? null,
      eligibleRecipientCount: campaign.eligibleRecipientCount,
    },
    jobCounts: counts,
    recentErrors: recentErrors.map((row) => ({
      id: row.id,
      status: row.status,
      lastErrorCode: row.lastErrorCode,
      lastErrorMessage: row.lastErrorMessage,
      skipReason: row.skipReason,
      providerMessageId: row.providerMessageId,
      updatedAt: row.updatedAt.toISOString(),
    })),
    simulationOnly: queueEnv.QUEUE_SIMULATION_ONLY,
    dailySendCap: queueEnv.QUEUE_DAILY_SEND_CAP,
    dailySendUsage: dailyUsage,
    worker,
    dispatcher,
  };
}

export async function listQueueEvents(
  db: Database,
  userId: string,
  options: { campaignId?: string; limit: number },
) {
  if (options.campaignId) {
    const owned = await getCampaignById(db, userId, options.campaignId);
    if (!owned) return null;
  }

  const events = await db
    .select({
      id: queueEvents.id,
      campaignId: queueEvents.campaignId,
      deliveryJobId: queueEvents.deliveryJobId,
      eventType: queueEvents.eventType,
      metadata: queueEvents.metadata,
      createdAt: queueEvents.createdAt,
    })
    .from(queueEvents)
    .innerJoin(campaigns, eq(queueEvents.campaignId, campaigns.id))
    .where(
      options.campaignId
        ? and(
            eq(campaigns.userId, userId),
            eq(queueEvents.campaignId, options.campaignId),
          )
        : eq(campaigns.userId, userId),
    )
    .orderBy(desc(queueEvents.createdAt))
    .limit(options.limit);

  return events.map((e) => ({
    id: e.id,
    campaignId: e.campaignId,
    deliveryJobId: e.deliveryJobId,
    eventType: e.eventType,
    metadata: e.metadata ?? null,
    createdAt: e.createdAt.toISOString(),
  }));
}
