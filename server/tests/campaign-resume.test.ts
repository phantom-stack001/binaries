import { beforeEach, describe, expect, it, vi } from "vitest";

const queueEnabled = vi.hoisted(() => ({ value: true }));
const heartbeat = vi.hoisted(() => ({
  status: "ready" as "ready" | "degraded" | "connecting" | "stopped",
}));
const publishMock = vi.hoisted(() =>
  vi.fn(async (db: unknown, campaignId: unknown) => {
    void db;
    void campaignId;
    return { published: 0 };
  }),
);
const getJobMock = vi.hoisted(() =>
  vi.fn(async (id: string): Promise<{ getState: () => Promise<string> } | null> => {
    void id;
    return null;
  }),
);

vi.mock("../queue/connection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../queue/connection.js")>();
  return {
    ...actual,
    isQueueEnabled: () => queueEnabled.value,
  };
});

vi.mock("../services/worker-heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/worker-heartbeat.js")>();
  return {
    ...actual,
    readWorkerHeartbeat: async () => ({
      status: heartbeat.status,
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    }),
  };
});

vi.mock("../queue/queues.js", () => ({
  getEmailProcessingQueue: () => ({ getJob: (id: string) => getJobMock(id) }),
  getCampaignDispatchQueue: () => ({ add: vi.fn() }),
}));

vi.mock("../services/queue-reconciliation.js", () => ({
  publishPendingDeliveryJobs: (db: unknown, campaignId: unknown) => publishMock(db, campaignId),
  cancelPendingJobsForCampaign: vi.fn(),
  reconcileOrphanedPendingJobs: vi.fn(),
}));

vi.mock("../services/queue-events.js", () => ({
  recordQueueEvent: vi.fn(async () => undefined),
}));

import {
  classifyBullState,
  planResumeJobs,
  resumeBlockReason,
  resumeFailureHttp,
} from "../services/campaign-resume.js";
import { resumeCampaignQueue } from "../services/queue-service.js";

const held = {
  id: "job_held",
  status: "queued",
  bullmqJobId: null,
  providerMessageId: null,
};
const stale = {
  id: "job_stale",
  status: "queued",
  bullmqJobId: "email-job_stale",
  providerMessageId: null,
};
const live = {
  id: "job_live",
  status: "queued",
  bullmqJobId: "email-job_live",
  providerMessageId: null,
};
const accepted = {
  id: "job_sent",
  status: "processing",
  bullmqJobId: "email-job_sent",
  providerMessageId: "re_accepted",
};
const delivered = {
  id: "job_done",
  status: "delivered",
  bullmqJobId: "email-job_done",
  providerMessageId: "re_done",
};

describe("resume job planning", () => {
  it("republishes paused holds and finished BullMQ ids, and keeps live jobs", () => {
    const liveness = new Map([
      ["email-job_stale", "finished" as const],
      ["email-job_live", "running" as const],
      ["email-job_sent", "finished" as const],
      ["email-job_done", "finished" as const],
    ]);

    expect(planResumeJobs([held, stale, live, accepted, delivered], liveness)).toEqual({
      republishIds: ["job_held", "job_stale"],
      keepIds: ["job_live"],
      alreadyAcceptedIds: ["job_sent"],
    });
  });

  it("does not republish a job Resend already accepted", () => {
    const plan = planResumeJobs([delivered, accepted], new Map([
      ["email-job_sent", "missing"],
      ["email-job_done", "missing"],
    ]));
    expect(plan.republishIds).toEqual([]);
    expect(plan.alreadyAcceptedIds).toEqual(["job_sent"]);
  });

  it("classifies retained completed jobs as finished so resume can publish a new id", () => {
    expect(classifyBullState("completed")).toBe("finished");
    expect(classifyBullState("failed")).toBe("finished");
    expect(classifyBullState("waiting")).toBe("running");
    expect(classifyBullState("delayed")).toBe("running");
    expect(classifyBullState("active")).toBe("running");
    expect(classifyBullState(null)).toBe("missing");
  });

  it("blocks resume when the worker cannot process jobs", () => {
    expect(
      resumeBlockReason({
        campaignStatus: "paused",
        queueEnabled: true,
        workerStatus: "stopped",
      }),
    ).toBe("WORKER_UNAVAILABLE");
    expect(
      resumeBlockReason({
        campaignStatus: "paused",
        queueEnabled: false,
        workerStatus: "ready",
      }),
    ).toBe("QUEUE_DISABLED");
    expect(
      resumeBlockReason({
        campaignStatus: "paused",
        queueEnabled: true,
        workerStatus: "ready",
      }),
    ).toBeNull();
    expect(resumeFailureHttp("WORKER_UNAVAILABLE")?.error).toMatch(/still paused/);
    expect(resumeFailureHttp("RESUME_FAILED")?.status).toBe(503);
  });
});

function createResumeDb(jobs: Array<Record<string, unknown>>) {
  const updates: Array<Record<string, unknown>> = [];
  const campaign: Record<string, unknown> = {
    id: "camp_1",
    userId: "user_1",
    status: "paused",
    queuePaused: true,
    queueGeneration: 4,
    revision: 2,
  };

  const db = {
    select: (shape?: object) => ({
      from: () => ({
        where: () => {
          const rows =
            shape && "bullmqJobId" in shape
              ? jobs
              : [campaign];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => rows,
            groupBy: async () => [{ status: "pending", count: 1 }],
            returning: async () => [{ ...campaign }],
          });
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        if ("queuePaused" in values || ("status" in values && !("bullmqJobId" in values))) {
          Object.assign(campaign, values);
        }
        return {
          where: () =>
            Object.assign(Promise.resolve(undefined), {
              returning: async () => [{ ...campaign }],
            }),
        };
      },
    }),
  };

  return { db, updates, campaign };
}

describe("resumeCampaignQueue", () => {
  beforeEach(() => {
    queueEnabled.value = true;
    heartbeat.status = "ready";
    publishMock.mockReset();
    getJobMock.mockReset();
    let publishCalls = 0;
    publishMock.mockImplementation(async () => {
      publishCalls += 1;
      return { published: publishCalls === 1 ? 2 : 0 };
    });
    getJobMock.mockImplementation(async (id: string) => {
      if (id === "email-job_live") return { getState: async () => "waiting" };
      if (id === "email-job_stale") return { getState: async () => "completed" };
      if (id === "email-job_sent") return { getState: async () => "completed" };
      return null;
    });
  });

  it("leaves the campaign paused when the worker is unavailable", async () => {
    heartbeat.status = "stopped";
    const { db, updates } = createResumeDb([held, stale]);

    await expect(resumeCampaignQueue(db as never, "user_1", "camp_1", "user_1")).rejects.toThrow(
      "WORKER_UNAVAILABLE",
    );
    expect(updates).toEqual([]);
    expect(publishMock).not.toHaveBeenCalled();
  });

  it("leaves the campaign paused when the queue is disabled", async () => {
    queueEnabled.value = false;
    const { db, updates } = createResumeDb([held]);

    await expect(resumeCampaignQueue(db as never, "user_1", "camp_1")).rejects.toThrow(
      "QUEUE_DISABLED",
    );
    expect(updates).toEqual([]);
  });

  it("publishes paused jobs and keeps the campaign resumable only after publish", async () => {
    const { db, updates, campaign } = createResumeDb([held, stale, live, accepted, delivered]);

    const result = await resumeCampaignQueue(db as never, "user_1", "camp_1", "user_1");

    expect(result).toMatchObject({
      published: 2,
      alreadyQueued: 1,
      worker: { status: "ready" },
    });
    expect(["processing", "sending"]).toContain(result?.campaign.status);
    expect(result?.campaign.queuePaused).toBe(false);
    expect(["processing", "sending"]).toContain(campaign.status);
    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          queuePaused: false,
          status: "queued",
          queueGeneration: 5,
        }),
        expect.objectContaining({
          status: "pending",
          bullmqJobId: null,
          queueGeneration: 5,
          lastErrorCode: null,
        }),
        expect.objectContaining({ queueGeneration: 5 }),
        expect.objectContaining({ status: "delivered" }),
      ]),
    );
    expect(publishMock).toHaveBeenCalledWith(db, "camp_1");
    expect(getJobMock).toHaveBeenCalledWith("email-job_stale");
    expect(getJobMock).toHaveBeenCalledWith("email-job_live");
    expect(updates.some((update) => update.status === "paused")).toBe(false);
  });

  it("pauses the campaign again when jobs cannot be published", async () => {
    publishMock.mockRejectedValue(new Error("redis down"));
    const { db, updates, campaign } = createResumeDb([held, stale]);

    await expect(resumeCampaignQueue(db as never, "user_1", "camp_1")).rejects.toThrow(
      "RESUME_FAILED",
    );
    expect(campaign).toMatchObject({ status: "paused", queuePaused: true });
    expect(updates.at(-1)).toMatchObject({ status: "paused", queuePaused: true });
  });
});
