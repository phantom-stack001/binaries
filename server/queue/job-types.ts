export type CampaignDispatchJobData = {
  campaignId: string;
};

export type EmailProcessingJobData = {
  deliveryJobId: string;
};

/** BullMQ custom job IDs must not contain ":". */
export function emailProcessingBullmqJobId(deliveryJobId: string, suffix?: string | number) {
  const base = `email-${deliveryJobId}`;
  if (suffix === undefined || suffix === "") return base;
  return `${base}-${suffix}`;
}

/**
 * New id for every publish. BullMQ ignores a second add while a completed job
 * with the same id is still inside the retention window, which dropped resumes
 * and retries. Resend idempotency stays on the delivery job id, not this id.
 */
export function nextEmailProcessingBullmqJobId(deliveryJobId: string) {
  const suffix = `${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  return emailProcessingBullmqJobId(deliveryJobId, suffix);
}

export function campaignDispatchBullmqJobId(
  campaignId: string,
  generation: number,
  suffix?: string | number,
) {
  const base = `dispatch-${campaignId}-${generation}`;
  return suffix === undefined || suffix === "" ? base : `${base}-${suffix}`;
}
