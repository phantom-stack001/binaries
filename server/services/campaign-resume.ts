import type { WorkerHealthStatus } from "./worker-heartbeat.js";

const TERMINAL_JOB_STATUSES = new Set([
  "simulation_completed",
  "simulation_failed",
  "delivered",
  "send_failed",
  "skipped",
  "cancelled",
]);

const RESUMABLE_JOB_STATUSES = new Set(["pending", "queued", "processing", "retry_wait"]);

const RUNNABLE_BULL_STATES = new Set([
  "waiting",
  "delayed",
  "active",
  "prioritized",
  "waiting-children",
  "paused",
]);

export type BullJobLiveness = "running" | "finished" | "missing";

export type ResumeJobSnapshot = {
  id: string;
  status: string;
  bullmqJobId: string | null;
  providerMessageId: string | null;
};

export type ResumeJobPlan = {
  /** Held or stranded jobs that must be published again. */
  republishIds: string[];
  /** Jobs whose BullMQ entry is still waiting, delayed, or active. */
  keepIds: string[];
  /** Provider already accepted these; never publish them again. */
  alreadyAcceptedIds: string[];
};

export type ResumeBullQueue = {
  getJob: (id: string) => Promise<{ getState: () => Promise<string> } | null | undefined>;
};

export function classifyBullState(state: string | null | undefined): BullJobLiveness {
  if (!state) return "missing";
  return RUNNABLE_BULL_STATES.has(state) ? "running" : "finished";
}

export function workerCanContinue(status: WorkerHealthStatus | null | undefined) {
  return status === "ready" || status === "degraded";
}

export function resumeBlockReason(input: {
  campaignStatus: string;
  queueEnabled: boolean;
  workerStatus: WorkerHealthStatus | null;
}): "NOT_RESUMABLE" | "QUEUE_DISABLED" | "WORKER_UNAVAILABLE" | null {
  if (input.campaignStatus !== "paused") return "NOT_RESUMABLE";
  if (!input.queueEnabled) return "QUEUE_DISABLED";
  if (!workerCanContinue(input.workerStatus)) return "WORKER_UNAVAILABLE";
  return null;
}

export function resumeFailureHttp(code: string): { status: 400 | 503; error: string } | null {
  switch (code) {
    case "NOT_RESUMABLE":
      return { status: 400, error: "Campaign cannot be resumed" };
    case "QUEUE_DISABLED":
      return {
        status: 503,
        error: "Queue is disabled. Set QUEUE_ENABLED=true and start Redis.",
      };
    case "WORKER_UNAVAILABLE":
      return {
        status: 503,
        error:
          "Delivery worker is unavailable. The campaign is still paused. Start the email worker and try again.",
      };
    case "RESUME_FAILED":
      return {
        status: 503,
        error: "Resume failed before jobs could be queued. The campaign is still paused.",
      };
    default:
      return null;
  }
}

/**
 * Pause completes the BullMQ job and leaves the row queued with a null id.
 * A later add with that same custom id is ignored while the completed job is
 * retained, so those rows must be published under a new id. Jobs Resend already
 * accepted stay terminal.
 */
export function planResumeJobs(
  jobs: ResumeJobSnapshot[],
  livenessByBullId: ReadonlyMap<string, BullJobLiveness>,
): ResumeJobPlan {
  const republishIds: string[] = [];
  const keepIds: string[] = [];
  const alreadyAcceptedIds: string[] = [];

  for (const job of jobs) {
    const liveness = job.bullmqJobId
      ? (livenessByBullId.get(job.bullmqJobId) ?? "missing")
      : "missing";

    if (job.providerMessageId) {
      if (!TERMINAL_JOB_STATUSES.has(job.status) && liveness !== "running") {
        alreadyAcceptedIds.push(job.id);
      }
      continue;
    }

    if (!RESUMABLE_JOB_STATUSES.has(job.status)) continue;

    if (job.bullmqJobId && liveness === "running") {
      keepIds.push(job.id);
      continue;
    }

    republishIds.push(job.id);
  }

  return { republishIds, keepIds, alreadyAcceptedIds };
}

export async function loadBullJobLiveness(queue: ResumeBullQueue, bullIds: string[]) {
  const unique = [...new Set(bullIds.filter((id) => id.length > 0))];
  const liveness = new Map<string, BullJobLiveness>();
  const chunkSize = 25;

  for (let index = 0; index < unique.length; index += chunkSize) {
    const chunk = unique.slice(index, index + chunkSize);
    const found = await Promise.all(
      chunk.map(async (id) => {
        const bullJob = await queue.getJob(id);
        if (!bullJob) return [id, "missing"] as const;
        const state = await bullJob.getState();
        return [id, classifyBullState(state)] as const;
      }),
    );
    for (const [id, state] of found) liveness.set(id, state);
  }

  return liveness;
}
