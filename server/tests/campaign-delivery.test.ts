import { beforeEach, describe, expect, it, vi } from "vitest";

import { MailboxError } from "../mail/errors.js";
import { campaignDeliveryIdempotencyKey } from "../queue/configuration.js";
import {
  loadCampaignSenderEnv,
  resolveCampaignMailAddresses,
} from "../services/campaign-mail-addresses.js";
import {
  isRetryableMailboxError,
  TERMINAL_DELIVERY_JOB_STATUSES,
} from "../services/campaign-delivery-processor.js";
import { msUntilUtcMidnight, secondsUntilUtcMidnight } from "../services/daily-send-cap.js";
import { campaignDispatchBullmqJobId } from "../queue/job-types.js";

vi.mock("../queue/configuration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../queue/configuration.js")>();
  return {
    ...actual,
    loadQueueEnv: () => ({
      QUEUE_ENABLED: true,
      QUEUE_SIMULATION_ONLY: false,
      QUEUE_DAILY_SEND_CAP: 2000,
      QUEUE_NAMESPACE: "test",
      QUEUE_WORKER_CONCURRENCY: 2,
      QUEUE_MAX_JOBS_PER_SECOND: 5,
      QUEUE_MAX_ATTEMPTS: 3,
      QUEUE_JOB_RETENTION_DAYS: 7,
      QUEUE_SIMULATION_DELAY_MS: 0,
    }),
  };
});

vi.mock("../env.js", () => ({
  loadWorkerEnv: () => ({
    AUTH_EMAIL_DELIVERY: "resend",
    DATABASE_URL: "postgres://localhost/test",
    BETTER_AUTH_SECRET: "x".repeat(32),
  }),
}));

const releaseDailySendSlot = vi.fn(async () => undefined);
const reserveDailySendSlot = vi.fn(async () => ({ allowed: true, count: 1, cap: 2000 }));

vi.mock("../services/daily-send-cap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/daily-send-cap.js")>();
  return {
    ...actual,
    reserveDailySendSlot: () => reserveDailySendSlot(),
    releaseDailySendSlot: () => releaseDailySendSlot(),
  };
});

vi.mock("../services/mail-provider.js", () => ({
  loadActiveMailConfig: vi.fn(async () => ({
    provider: "resend",
    loaded: {
      ok: true,
      config: {
        provider: "resend",
        fromEmail: "sales@mail.binaries.nl",
        email: "sales@mail.binaries.nl",
        senderName: "Binaries",
        resendApiKey: "re_test",
      },
    },
  })),
}));

vi.mock("../services/simulation-processor.js", () => ({
  recheckRecipientEligibility: vi.fn(async () => ({
    eligible: true,
    reason: "eligible",
    email: "recipient@example.com",
  })),
}));

const submitSingleRecipientMessage = vi.fn();
vi.mock("../mail/smtp.js", () => ({
  submitSingleRecipientMessage: (...args: unknown[]) => submitSingleRecipientMessage(...args),
}));

describe("campaign delivery mapping", () => {
  it("treats SMTP_UNCERTAIN as terminal (no Bull retry)", () => {
    const error = new MailboxError("Uncertain", 502, "SMTP_UNCERTAIN");
    expect(isRetryableMailboxError(error)).toBe(false);
  });

  it("treats transient 503 as retryable", () => {
    const error = new MailboxError("Unavailable", 503, "SMTP_UNAVAILABLE");
    expect(isRetryableMailboxError(error)).toBe(true);
  });

  it("uses a stable provider idempotency key across attempts", () => {
    const key = campaignDeliveryIdempotencyKey("abc");
    expect(key).toBe("campaign-delivery:abc");
    expect(vi.fn(() => campaignDeliveryIdempotencyKey("abc"))()).toBe(key);
  });

  it("keeps the same Resend idempotency key across worker restart retries", () => {
    const deliveryJobId = "dj_restart_1";
    const firstAttempt = campaignDeliveryIdempotencyKey(deliveryJobId);
    const afterCrashRetry = campaignDeliveryIdempotencyKey(deliveryJobId);
    expect(firstAttempt).toBe(`campaign-delivery:${deliveryJobId}`);
    expect(afterCrashRetry).toBe(firstAttempt);
  });

  it("treats delivered and send_failed as terminal for restart idempotency", () => {
    expect(TERMINAL_DELIVERY_JOB_STATUSES.has("delivered")).toBe(true);
    expect(TERMINAL_DELIVERY_JOB_STATUSES.has("send_failed")).toBe(true);
    expect(TERMINAL_DELIVERY_JOB_STATUSES.has("simulation_completed")).toBe(true);
    expect(TERMINAL_DELIVERY_JOB_STATUSES.has("processing")).toBe(false);
    expect(TERMINAL_DELIVERY_JOB_STATUSES.has("queued")).toBe(false);
  });
});

describe("daily cap deferral helpers", () => {
  it("computes a positive delay until the next UTC midnight", () => {
    expect(secondsUntilUtcMidnight()).toBeGreaterThan(0);
    expect(msUntilUtcMidnight()).toBeGreaterThanOrEqual(1000);
  });
});

describe("resume dispatch job ids", () => {
  it("allows a unique suffix so resume is not discarded by BullMQ retention", () => {
    expect(campaignDispatchBullmqJobId("camp_1", 3)).toBe("dispatch-camp_1-3");
    expect(campaignDispatchBullmqJobId("camp_1", 3, 99)).toBe("dispatch-camp_1-3-99");
    expect(campaignDispatchBullmqJobId("camp_1", 3, 99)).not.toContain(":");
  });
});

describe("deliverCampaignJob live submission", () => {
  beforeEach(() => {
    submitSingleRecipientMessage.mockReset();
    reserveDailySendSlot.mockReset();
    releaseDailySendSlot.mockReset();
    reserveDailySendSlot.mockResolvedValue({ allowed: true, count: 1, cap: 2000 });
  });

  it("fails and releases the cap when Resend rejects the message", async () => {
    const { deliverCampaignJob } = await import("../services/campaign-delivery-processor.js");
    const { recheckRecipientEligibility } = await import("../services/simulation-processor.js");
    vi.mocked(recheckRecipientEligibility).mockResolvedValue({
      eligible: true,
      reason: "eligible",
      email: "recipient@example.com",
    });

    submitSingleRecipientMessage.mockResolvedValue({
      accepted: false,
      messageId: "<local@mail.binaries.nl>",
      response: "Resend rejected the message (HTTP 422: validation_error).",
      acceptedRecipients: [],
      rejectedRecipients: ["recipient@example.com"],
    });

    const job = {
      id: "job_1",
      campaignId: "camp_1",
      userId: "user_1",
      campaignRecipientId: "cr_1",
    };
    const campaign = {
      id: "camp_1",
      status: "sending",
      queuePaused: false,
      subject: "Hello",
      bodyText: "Hi",
      bodyHtml: "<p>Hi</p>",
      senderEmail: "sales@mail.binaries.nl",
    };

    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCount += 1;
              return [selectCount === 1 ? job : campaign];
            },
          }),
        }),
      }),
    };

    const result = await deliverCampaignJob(db as never, "job_1");
    expect(result).toEqual({
      outcome: "failed",
      code: "SMTP_REJECTED",
      message: "Resend rejected the message (HTTP 422: validation_error).",
      retryable: false,
    });
    expect(releaseDailySendSlot).toHaveBeenCalled();
  });

  it("stores the Resend provider id on acceptance", async () => {
    const { deliverCampaignJob } = await import("../services/campaign-delivery-processor.js");

    submitSingleRecipientMessage.mockResolvedValue({
      accepted: true,
      messageId: "<local@mail.binaries.nl>",
      providerId: "re_abc123",
      response: "Resend accepted message re_abc123.",
      acceptedRecipients: ["recipient@example.com"],
      rejectedRecipients: [],
    });

    const job = {
      id: "job_2",
      campaignId: "camp_1",
      userId: "user_1",
      campaignRecipientId: "cr_1",
    };
    const campaign = {
      id: "camp_1",
      status: "sending",
      queuePaused: false,
      subject: "Hello",
      bodyText: "Hi",
      bodyHtml: "<p>Hi</p>",
      senderEmail: "sales@mail.binaries.nl",
    };

    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCount += 1;
              return [selectCount === 1 ? job : campaign];
            },
          }),
        }),
      }),
    };

    const result = await deliverCampaignJob(db as never, "job_2");
    expect(result).toEqual({
      outcome: "completed",
      providerMessageId: "re_abc123",
    });
    expect(releaseDailySendSlot).not.toHaveBeenCalled();
  });

  it("defers when the daily cap is reached", async () => {
    const { deliverCampaignJob } = await import("../services/campaign-delivery-processor.js");
    reserveDailySendSlot.mockResolvedValue({ allowed: false, count: 2000, cap: 2000 });

    const job = {
      id: "job_3",
      campaignId: "camp_1",
      userId: "user_1",
      campaignRecipientId: "cr_1",
    };
    const campaign = {
      id: "camp_1",
      status: "sending",
      queuePaused: false,
      subject: "Hello",
      bodyText: "Hi",
      bodyHtml: "<p>Hi</p>",
      senderEmail: "sales@mail.binaries.nl",
    };

    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCount += 1;
              return [selectCount === 1 ? job : campaign];
            },
          }),
        }),
      }),
    };

    const result = await deliverCampaignJob(db as never, "job_3");
    expect(result.outcome).toBe("deferred");
    if (result.outcome === "deferred") {
      expect(result.reason).toBe("daily_cap_exceeded");
      expect(result.delayMs).toBeGreaterThan(0);
    }
    expect(submitSingleRecipientMessage).not.toHaveBeenCalled();
  });

  it("does not submit again when Resend already accepted the job", async () => {
    const { deliverCampaignJob } = await import("../services/campaign-delivery-processor.js");

    const job = {
      id: "job_sent",
      campaignId: "camp_1",
      userId: "user_1",
      campaignRecipientId: "cr_1",
      status: "processing",
      providerMessageId: "re_existing",
    };
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [job],
          }),
        }),
      }),
    };

    await expect(deliverCampaignJob(db as never, "job_sent")).resolves.toEqual({
      outcome: "completed",
      providerMessageId: "re_existing",
    });
    expect(submitSingleRecipientMessage).not.toHaveBeenCalled();
    expect(reserveDailySendSlot).not.toHaveBeenCalled();
  });

  it("requeues instead of skipping when the campaign is paused", async () => {
    const { deliverCampaignJob } = await import("../services/campaign-delivery-processor.js");

    const job = {
      id: "job_4",
      campaignId: "camp_1",
      userId: "user_1",
      campaignRecipientId: "cr_1",
    };
    const campaign = {
      id: "camp_1",
      status: "paused",
      queuePaused: true,
      subject: "Hello",
      bodyText: "Hi",
      bodyHtml: "<p>Hi</p>",
      senderEmail: "sales@mail.binaries.nl",
    };

    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCount += 1;
              return [selectCount === 1 ? job : campaign];
            },
          }),
        }),
      }),
    };

    await expect(deliverCampaignJob(db as never, "job_4")).resolves.toEqual({
      outcome: "paused",
      message: "Campaign is paused",
    });
  });
});

describe("campaign mail addresses", () => {
  it("prefers CAMPAIGN_FROM_EMAIL and CAMPAIGN_REPLY_TO_EMAIL over campaign and config", () => {
    const addresses = resolveCampaignMailAddresses({
      campaignFromEnv: "sales@mail.binaries.nl",
      campaignReplyToEnv: "sales@mail.binaries.nl",
      campaignSenderEmail: "other@mail.binaries.nl",
      configFromEmail: "noreply@mail.binaries.nl",
    });
    expect(addresses).toEqual({
      fromEmail: "sales@mail.binaries.nl",
      replyToEmail: "sales@mail.binaries.nl",
    });
  });

  it("falls back to campaign.senderEmail then MailConfig, and reply-to mirrors from", () => {
    expect(
      resolveCampaignMailAddresses({
        campaignSenderEmail: "campaign@mail.binaries.nl",
        configFromEmail: "noreply@mail.binaries.nl",
      }),
    ).toEqual({
      fromEmail: "campaign@mail.binaries.nl",
      replyToEmail: "campaign@mail.binaries.nl",
    });

    expect(
      resolveCampaignMailAddresses({
        configFromEmail: "sales@mail.binaries.nl",
      }),
    ).toEqual({
      fromEmail: "sales@mail.binaries.nl",
      replyToEmail: "sales@mail.binaries.nl",
    });
  });

  it("loads optional campaign sender env without requiring RESEND_FROM_EMAIL", () => {
    expect(
      loadCampaignSenderEnv({
        CAMPAIGN_FROM_EMAIL: "sales@mail.binaries.nl",
        CAMPAIGN_REPLY_TO_EMAIL: "sales@mail.binaries.nl",
      }),
    ).toEqual({
      CAMPAIGN_FROM_EMAIL: "sales@mail.binaries.nl",
      CAMPAIGN_REPLY_TO_EMAIL: "sales@mail.binaries.nl",
    });
    expect(loadCampaignSenderEnv({})).toEqual({
      CAMPAIGN_FROM_EMAIL: undefined,
      CAMPAIGN_REPLY_TO_EMAIL: undefined,
    });
  });
});
