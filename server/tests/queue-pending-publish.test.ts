import { beforeEach, describe, expect, it, vi } from "vitest";

const queueAdd = vi.fn(async (name: unknown, data: unknown, options: unknown) => {
  void name;
  void data;
  void options;
  return { id: "bull-1" };
});
const recordQueueEventMock = vi.fn(async (db: unknown, event: unknown) => {
  void db;
  void event;
});

vi.mock("../queue/connection.js", () => ({
  isQueueEnabled: () => true,
}));

vi.mock("../queue/queues.js", () => ({
  getEmailProcessingQueue: () => ({ add: queueAdd }),
}));

vi.mock("../services/queue-events.js", () => ({
  recordQueueEvent: (db: unknown, event: unknown) => recordQueueEventMock(db, event),
}));

import {
  publishPendingDeliveryJobs,
  reconcileOrphanedPendingJobs,
} from "../services/queue-reconciliation.js";

function makePendingJob(overrides: Record<string, unknown> = {}) {
  return {
    id: "job_1",
    campaignId: "camp_1",
    status: "pending",
    bullmqJobId: null,
    scheduledAt: null,
    ...overrides,
  };
}

describe("publishPendingDeliveryJobs", () => {
  beforeEach(() => {
    queueAdd.mockClear();
    recordQueueEventMock.mockClear();
  });

  it("publishes pending jobs into the email queue and marks them queued", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const job = makePendingJob();
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [job]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((values: Record<string, unknown>) => {
          updates.push(values);
          return {
            where: vi.fn(async () => undefined),
          };
        }),
      })),
    };

    const result = await publishPendingDeliveryJobs(db as never, "camp_1");
    expect(result).toEqual({ published: 1 });
    expect(queueAdd).toHaveBeenCalledWith(
      "process",
      { deliveryJobId: "job_1" },
      expect.objectContaining({
        jobId: expect.stringMatching(/^email-job_1-[0-9a-z]+-[0-9a-f]{8}$/),
      }),
    );
    expect(updates[0]).toMatchObject({
      status: "queued",
      bullmqJobId: expect.stringMatching(/^email-job_1-[0-9a-z]+-[0-9a-f]{8}$/),
    });
    expect(recordQueueEventMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        eventType: "job_published",
        deliveryJobId: "job_1",
      }),
    );
  });

  it("can publish a single pending job by id", async () => {
    const job = makePendingJob({ id: "job_only" });
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [job]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(async () => undefined),
        })),
      })),
    };

    const result = await publishPendingDeliveryJobs(db as never, "camp_1", 1, {
      jobIds: ["job_only"],
    });
    expect(result.published).toBe(1);
    expect(queueAdd).toHaveBeenCalledWith(
      "process",
      { deliveryJobId: "job_only" },
      expect.objectContaining({
        jobId: expect.stringMatching(/^email-job_only-[0-9a-z]+-[0-9a-f]{8}$/),
      }),
    );
  });

  it("uses a new BullMQ id when the same delivery job is published again", async () => {
    const job = makePendingJob();
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [job]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(async () => undefined),
        })),
      })),
    };

    await publishPendingDeliveryJobs(db as never, "camp_1");
    await publishPendingDeliveryJobs(db as never, "camp_1");

    const calls = queueAdd.mock.calls as unknown as Array<[string, unknown, { jobId?: string }]>;
    const firstId = calls[0]?.[2]?.jobId;
    const secondId = calls[1]?.[2]?.jobId;
    expect(firstId).toEqual(expect.stringMatching(/^email-job_1-/));
    expect(secondId).toEqual(expect.stringMatching(/^email-job_1-/));
    expect(secondId).not.toBe(firstId);
    expect(String(firstId)).not.toContain(":");
    expect(String(secondId)).not.toContain(":");
  });
});

describe("reconcileOrphanedPendingJobs", () => {
  beforeEach(() => {
    queueAdd.mockClear();
    recordQueueEventMock.mockClear();
  });

  it("skips paused and cancelled campaigns", async () => {
    const campaignSelects = [
      [{ id: "camp_paused", queuePaused: true, status: "paused" }],
      [{ id: "camp_cancelled", queuePaused: false, status: "cancelled" }],
      [{ id: "camp_ok", queuePaused: false, status: "sending" }],
    ];
    let campaignSelectIndex = 0;

    const pendingJob = makePendingJob({ campaignId: "camp_ok", id: "job_ok" });

    const db = {
      select: vi.fn((selection?: unknown) => {
        // First call: orphan campaign ids from delivery_jobs
        if (selection && typeof selection === "object" && selection !== null && "campaignId" in selection) {
          return {
            from: vi.fn(() => ({
              where: vi.fn(() => ({
                limit: vi.fn(async () => [
                  { campaignId: "camp_paused" },
                  { campaignId: "camp_cancelled" },
                  { campaignId: "camp_ok" },
                ]),
              })),
            })),
          };
        }
        // Campaign lookups then pending jobs for camp_ok
        if (campaignSelectIndex < campaignSelects.length) {
          const rows = campaignSelects[campaignSelectIndex]!;
          campaignSelectIndex += 1;
          return {
            from: vi.fn(() => ({
              where: vi.fn(() => ({
                limit: vi.fn(async () => rows),
              })),
            })),
          };
        }
        return {
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => [pendingJob]),
            })),
          })),
        };
      }),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(async () => undefined),
        })),
      })),
    };

    const result = await reconcileOrphanedPendingJobs(db as never, 200);
    expect(result.skippedPausedOrCancelled).toBe(2);
    expect(result.published).toBe(1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });
});
