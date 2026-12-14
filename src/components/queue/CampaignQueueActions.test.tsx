import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const notify = vi.hoisted(() => vi.fn());

vi.mock("@/lib/queue-api", () => ({
  enqueueCampaignSimulation: vi.fn(),
  pauseCampaignQueue: vi.fn(),
  resumeCampaignQueue: vi.fn(),
  QueueApiError: class QueueApiError extends Error {},
}));

vi.mock("@/components/notices/AppNotice", () => ({
  useAppNotice: () => ({ notify }),
}));

import { enqueueCampaignSimulation, resumeCampaignQueue } from "@/lib/queue-api";
import type { Campaign } from "@/lib/campaigns-api";
import { CampaignQueueActions } from "./CampaignQueueActions";

const campaign = {
  id: "camp_1",
  status: "ready",
  eligibleRecipientCount: 12,
} as Campaign;

describe("CampaignQueueActions", () => {
  beforeEach(() => {
    vi.mocked(enqueueCampaignSimulation).mockReset();
    vi.mocked(resumeCampaignQueue).mockReset();
    notify.mockReset();
  });

  it("shows Queuing… and ignores duplicate activate clicks", async () => {
    const user = userEvent.setup();
    let resolveEnqueue!: () => void;
    vi.mocked(enqueueCampaignSimulation).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEnqueue = () => resolve({} as never);
        }),
    );

    render(<CampaignQueueActions campaign={campaign} queueEnabled simulationOnly />);

    await user.click(screen.getByRole("button", { name: /Activate simulation queue/i }));
    const queuing = await screen.findByRole("button", { name: /Queuing/i });
    expect(queuing).toBeDisabled();
    expect(enqueueCampaignSimulation).toHaveBeenCalledTimes(1);

    await user.click(queuing);
    expect(enqueueCampaignSimulation).toHaveBeenCalledTimes(1);

    resolveEnqueue();
    await waitFor(() => expect(screen.getByRole("button", { name: /Activate simulation queue/i })).toBeEnabled());
  });

  it("shows an error and re-enables on failure", async () => {
    const user = userEvent.setup();
    vi.mocked(enqueueCampaignSimulation).mockRejectedValue(new Error("Queue unavailable"));

    render(<CampaignQueueActions campaign={campaign} queueEnabled simulationOnly />);
    await user.click(screen.getByRole("button", { name: /Activate simulation queue/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Queue unavailable");
    expect(screen.getByRole("button", { name: /Activate simulation queue/i })).toBeEnabled();
  });

  it("requires live confirmation with audience and daily cap before enqueue", async () => {
    const user = userEvent.setup();
    vi.mocked(enqueueCampaignSimulation).mockResolvedValue({} as never);

    render(
      <CampaignQueueActions
        campaign={campaign}
        queueEnabled
        simulationOnly={false}
        eligibleRecipientCount={12}
        dailySendCap={2000}
        dailySendUsage={{ used: 10, cap: 2000, remaining: 1990 }}
        worker={{ status: "ready", lastSeenAt: new Date().toISOString() }}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Start campaign delivery/i }));
    expect(enqueueCampaignSimulation).not.toHaveBeenCalled();

    expect(await screen.findByRole("heading", { name: /Send real campaign emails/i })).toBeInTheDocument();
    expect(screen.getByText(/12 eligible recipients/i)).toBeInTheDocument();
    expect(screen.getByText(/Daily send cap:/i)).toHaveTextContent(/2,000/);
    expect(screen.getAllByText(/1,990 remaining today/i).length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /Send real emails/i }));
    await waitFor(() => expect(enqueueCampaignSimulation).toHaveBeenCalledWith("camp_1"));
  });

  it("keeps a paused campaign paused when the worker is unavailable", async () => {
    const user = userEvent.setup();
    const onUpdated = vi.fn();
    vi.mocked(resumeCampaignQueue).mockRejectedValue(
      new Error(
        "Delivery worker is unavailable. The campaign is still paused. Start the email worker and try again.",
      ),
    );

    render(
      <CampaignQueueActions
        campaign={{ ...campaign, status: "paused" }}
        queueEnabled
        simulationOnly={false}
        worker={{ status: "stopped", lastSeenAt: null }}
        onUpdated={onUpdated}
      />,
    );

    expect(screen.getByText(/campaign stays paused until a worker is online/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Resume delivery/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/still paused/i);
    expect(notify).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("reports that pending jobs were queued when resume can continue", async () => {
    const user = userEvent.setup();
    const onUpdated = vi.fn();
    vi.mocked(resumeCampaignQueue).mockResolvedValue({
      campaign: {
        id: "camp_1",
        status: "sending",
        queuePaused: false,
        queueGeneration: 3,
      },
      published: 4,
      alreadyQueued: 0,
      worker: { status: "ready", lastSeenAt: "2026-01-01T00:00:00.000Z" },
    });

    render(
      <CampaignQueueActions
        campaign={{ ...campaign, status: "paused" }}
        queueEnabled
        simulationOnly={false}
        worker={{ status: "ready", lastSeenAt: "2026-01-01T00:00:00.000Z" }}
        onUpdated={onUpdated}
      />,
    );

    expect(screen.queryByText(/stays paused/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Resume delivery/i }));

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        tone: "success",
        message: "Delivery resumed. 4 pending jobs are queued for the worker.",
      }),
    );
    expect(onUpdated).toHaveBeenCalled();
  });
});
