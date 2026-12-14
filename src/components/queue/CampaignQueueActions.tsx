import { useState } from "react";

import { useAppNotice } from "@/components/notices/AppNotice";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import type { Campaign } from "@/lib/campaigns-api";
import {
  enqueueCampaignSimulation,
  pauseCampaignQueue,
  resumeCampaignQueue,
  type DailySendUsage,
  type ResumeCampaignResult,
  type WorkerHealth,
} from "@/lib/queue-api";

function workerIsOnline(status: WorkerHealth["status"] | undefined) {
  return status === "ready" || status === "degraded";
}

function resumeSuccessMessage(simulationOnly: boolean, result: ResumeCampaignResult) {
  const noun = simulationOnly ? "Simulation" : "Delivery";
  if (result.published > 0) {
    const jobs = `${result.published} pending job${result.published === 1 ? "" : "s"}`;
    const verb = result.published === 1 ? "is" : "are";
    return `${noun} resumed. ${jobs} ${verb} queued for the worker.`;
  }
  if (result.alreadyQueued > 0) {
    return `${noun} resumed. The worker already has the remaining jobs.`;
  }
  return `${noun} resumed. No pending jobs were waiting.`;
}

type CampaignQueueActionsProps = {
  campaign: Campaign;
  queueEnabled: boolean;
  simulationOnly?: boolean;
  eligibleRecipientCount?: number;
  dailySendCap?: number;
  dailySendUsage?: DailySendUsage | null;
  worker?: WorkerHealth;
  onUpdated?: () => void;
};

export function CampaignQueueActions({
  campaign,
  queueEnabled,
  simulationOnly = true,
  eligibleRecipientCount,
  dailySendCap,
  dailySendUsage,
  worker,
  onUpdated,
}: CampaignQueueActionsProps) {
  const { notify } = useAppNotice();
  const action = useAsyncAction("Action failed");
  const [pendingLabel, setPendingLabel] = useState("Working…");
  const [confirmOpen, setConfirmOpen] = useState(false);

  const canActivate = ["ready", "scheduled"].includes(campaign.status);
  const canPause = ["queued", "processing", "sending"].includes(campaign.status);
  const canResume = campaign.status === "paused";
  const audience =
    eligibleRecipientCount ??
    campaign.eligibleRecipientCount ??
    null;
  const cap = dailySendUsage?.cap ?? dailySendCap;
  const remaining = dailySendUsage?.remaining;

  const runLabeled = async (label: string, fn: () => Promise<unknown>, successMessage: string) => {
    setPendingLabel(label);
    const result = await action.run(fn);
    if (!result.ok) return;
    notify({ tone: "success", message: successMessage });
    onUpdated?.();
  };

  const enqueue = async () => {
    await enqueueCampaignSimulation(campaign.id);
  };

  const requestEnqueue = () => {
    if (!simulationOnly) {
      setConfirmOpen(true);
      return;
    }
    void runLabeled(
      "Queuing…",
      enqueue,
      "Simulation queue activated.",
    );
  };

  const confirmLiveEnqueue = async () => {
    setConfirmOpen(false);
    await runLabeled("Queuing…", enqueue, "Campaign delivery started.");
  };

  const resume = async () => {
    setPendingLabel("Resuming…");
    const result = await action.run(() => resumeCampaignQueue(campaign.id));
    if (!result.ok) return;
    notify({
      tone: "success",
      message: resumeSuccessMessage(simulationOnly, result.value),
    });
    onUpdated?.();
  };

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {simulationOnly
          ? "Simulation only — no SMTP or outbound email delivery occurs."
          : "Live delivery — workers will send real messages via the configured mail provider. Delivered means the provider accepted the message, not that it reached the inbox."}
      </p>
      {!simulationOnly && worker ? (
        <p className="text-xs text-muted-foreground">
          Worker:{" "}
          {worker.status === "ready"
            ? "active"
            : worker.status === "connecting"
              ? "connecting"
              : worker.status === "degraded"
                ? "degraded"
                : "stopped or unavailable"}
          {typeof cap === "number" ? ` · Daily cap ${cap.toLocaleString()}` : null}
          {typeof remaining === "number" ? ` (${remaining.toLocaleString()} remaining today)` : null}
        </p>
      ) : null}
      {canResume && worker && !workerIsOnline(worker.status) ? (
        <p className="text-sm text-destructive">
          {worker.status === "connecting"
            ? "The worker is still connecting. The campaign stays paused until it is online."
            : "The worker is unavailable. The campaign stays paused until a worker is online."}
        </p>
      ) : null}
      {action.error ? (
        <p className="text-sm text-destructive" role="alert">
          {action.error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canActivate ? (
          <Button
            size="sm"
            disabled={!queueEnabled || action.pending}
            pending={action.pending && pendingLabel === "Queuing…"}
            pendingLabel="Queuing…"
            onClick={requestEnqueue}
          >
            {simulationOnly ? "Activate simulation queue" : "Start campaign delivery"}
          </Button>
        ) : null}
        {canPause ? (
          <Button
            size="sm"
            variant="outline"
            disabled={action.pending}
            pending={action.pending && pendingLabel === "Pausing…"}
            pendingLabel="Pausing…"
            onClick={() =>
              void runLabeled(
                "Pausing…",
                () => pauseCampaignQueue(campaign.id),
                simulationOnly ? "Simulation paused." : "Delivery paused.",
              )
            }
          >
            {simulationOnly ? "Pause simulation" : "Pause delivery"}
          </Button>
        ) : null}
        {canResume ? (
          <Button
            size="sm"
            variant="outline"
            disabled={action.pending}
            pending={action.pending && pendingLabel === "Resuming…"}
            pendingLabel="Resuming…"
            onClick={() => void resume()}
          >
            {simulationOnly ? "Resume simulation" : "Resume delivery"}
          </Button>
        ) : null}
      </div>
      {!queueEnabled ? (
        <p className="text-xs text-muted-foreground">
          Queue is disabled. Enable QUEUE_ENABLED and REDIS_URL to process campaigns.
        </p>
      ) : null}

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send real campaign emails?</DialogTitle>
            <DialogDescription>
              This launches live delivery through Resend (or the configured mail provider). Messages
              go to the selected eligible, subscribed, non-suppressed audience. This is not a
              simulation.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1 text-sm">
            <li>
              Audience:{" "}
              {typeof audience === "number"
                ? `${audience.toLocaleString()} eligible recipient${audience === 1 ? "" : "s"}`
                : "eligible recipients from the campaign snapshot"}
            </li>
            <li>
              Daily send cap:{" "}
              {typeof cap === "number" ? cap.toLocaleString() : "configured QUEUE_DAILY_SEND_CAP"}
              {typeof remaining === "number" ? ` (${remaining.toLocaleString()} remaining today)` : ""}
            </li>
            <li>
              Worker:{" "}
              {worker?.status === "ready"
                ? "active"
                : worker?.status === "connecting"
                  ? "connecting"
                  : worker?.status === "degraded"
                    ? "degraded"
                    : "stopped or unavailable — queued work will wait until a worker is online"}
            </li>
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void confirmLiveEnqueue()}>Send real emails</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
