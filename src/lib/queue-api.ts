export type DeliveryJobStatus =
  | "pending"
  | "queued"
  | "processing"
  | "retry_wait"
  | "simulation_completed"
  | "simulation_failed"
  | "delivered"
  | "send_failed"
  | "skipped"
  | "cancelled";

export type DeliveryJob = {
  id: string;
  campaignId: string;
  campaignRecipientId: string;
  status: DeliveryJobStatus;
  bullmqJobId?: string | null;
  queueGeneration?: number;
  attemptCount: number;
  maxAttempts: number;
  scheduledAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  skipReason: string | null;
  providerMessageId?: string | null;
  updatedAt: string;
  recipientEmail?: string | null;
};

export type QueueJobEvent = {
  id: string;
  eventType: string;
  metadata: unknown;
  createdAt: string;
};

export type DailySendUsage = {
  used: number;
  cap: number;
  remaining: number;
};

export type WorkerHealth = {
  status: "connecting" | "ready" | "degraded" | "stopped";
  lastSeenAt: string | null;
};

export type QueueOverview = {
  stats: Record<string, number>;
  queueEnabled: boolean;
  simulationOnly: boolean;
  dailySendCap?: number;
  dailySendUsage?: DailySendUsage | null;
  worker?: WorkerHealth;
  dispatcher?: WorkerHealth;
};

export type CampaignQueueSummary = {
  campaign: {
    id: string;
    status: string;
    queuePaused: boolean;
    queueGeneration: number;
    enqueuedAt: string | null;
    eligibleRecipientCount?: number | null;
  };
  jobCounts: Array<{ status: string; count: number }>;
  recentErrors?: Array<{
    id: string;
    status: string;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    skipReason: string | null;
    providerMessageId: string | null;
    updatedAt: string;
  }>;
  simulationOnly: boolean;
  dailySendCap?: number;
  dailySendUsage?: DailySendUsage | null;
  worker?: WorkerHealth;
  dispatcher?: WorkerHealth;
};

export class QueueApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "QueueApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof payload.error === "string" ? payload.error : "Request failed";
    throw new QueueApiError(message, response.status);
  }
  return payload as T;
}

export function fetchQueueOverview() {
  return request<QueueOverview>("/api/queue/overview");
}

/** @deprecated Prefer enqueueCampaignQueue — name kept for call sites. */
export function enqueueCampaignQueue(campaignId: string) {
  return enqueueCampaignSimulation(campaignId);
}

export function fetchQueueJobs(params: {
  page?: number;
  limit?: number;
  status?: DeliveryJobStatus;
  q?: string;
  campaignId?: string;
}) {
  const search = new URLSearchParams();
  if (params.page) search.set("page", String(params.page));
  if (params.limit) search.set("limit", String(params.limit));
  if (params.status) search.set("status", params.status);
  if (params.q) search.set("q", params.q);
  if (params.campaignId) search.set("campaignId", params.campaignId);
  const qs = search.toString();
  return request<{
    jobs: DeliveryJob[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }>(`/api/queue/jobs${qs ? `?${qs}` : ""}`);
}

export function fetchQueueJob(id: string) {
  return request<{ job: DeliveryJob; recipientEmail: string | null; events: QueueJobEvent[] }>(
    `/api/queue/jobs/${id}`,
  );
}

export function deliveryJobStageMessage(
  status: DeliveryJobStatus,
  options?: { simulationOnly?: boolean },
) {
  const simulationOnly = options?.simulationOnly ?? false;
  switch (status) {
    case "pending":
      return "Waiting to be published to the email queue (dispatcher / enqueue publish). Not submitted to Resend yet.";
    case "queued":
      return "In the email queue, waiting for an email worker. Not submitted to Resend yet.";
    case "processing":
      return simulationOnly
        ? "Worker is simulating this job."
        : "Worker is processing this job and contacting the mail provider (Resend).";
    case "retry_wait":
      return "Temporarily deferred (for example daily cap or retry backoff). Will resume without creating a duplicate Resend key.";
    case "delivered":
      return "Provider accepted the message. The Resend message id is stored below.";
    case "send_failed":
      return "Provider submission failed. See error details below.";
    case "simulation_completed":
      return "Simulation finished successfully (no live email was sent).";
    case "simulation_failed":
      return "Simulation failed. See error details below.";
    case "skipped":
      return "Job was skipped (ineligible recipient, paused hold, or similar).";
    case "cancelled":
      return "Job was cancelled with the campaign.";
    default:
      return "Processing details for this queue job.";
  }
}

export function fetchCampaignQueueSummary(campaignId: string) {
  return request<CampaignQueueSummary>(`/api/campaigns/${campaignId}/queue`);
}

export function enqueueCampaignSimulation(campaignId: string) {
  return request<{ campaign: unknown; created: number; totalJobs: number; simulationOnly: boolean }>(
    `/api/campaigns/${campaignId}/enqueue`,
    { method: "POST" },
  );
}

export function pauseCampaignQueue(campaignId: string) {
  return request(`/api/campaigns/${campaignId}/pause`, { method: "POST" });
}

export type ResumeCampaignResult = {
  campaign: {
    id: string;
    status: string;
    queuePaused: boolean;
    queueGeneration: number;
  };
  published: number;
  alreadyQueued: number;
  worker?: WorkerHealth;
};

export function resumeCampaignQueue(campaignId: string) {
  return request<ResumeCampaignResult>(`/api/campaigns/${campaignId}/resume`, { method: "POST" });
}

export function retryQueueJob(jobId: string) {
  return request(`/api/queue/jobs/${jobId}/retry`, { method: "POST" });
}
