// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/temporal/schedule-control.adapter.spec`
 * Purpose: Unit tests for TemporalScheduleControlAdapter pauseNote, pauseSchedule(note), and resumeSchedule unpause clearing (bug.5518).
 * Scope: Mocks Temporal Client handle operations without live Temporal server.
 * Invariants: pauseSchedule passes note; resumeSchedule calls unpause("resumed"); describeSchedule exposes pauseNote.
 * Side-effects: none
 * Links: src/adapters/server/temporal/schedule-control.adapter.ts
 * @internal
 */

import { describe, expect, it, vi } from "vitest";
import { TemporalScheduleControlAdapter } from "@/adapters/server/temporal/schedule-control.adapter";

describe("TemporalScheduleControlAdapter pauseNote lifecycle", () => {
  it("passes optional note to handle.pause, clears note via handle.unpause('resumed'), and exposes pauseNote in describeSchedule", async () => {
    const handle = {
      pause: vi.fn().mockResolvedValue(undefined),
      unpause: vi.fn().mockResolvedValue(undefined),
      describe: vi.fn().mockResolvedValue({
        info: {
          nextActionTimes: [],
          recentActions: [],
        },
        state: {
          paused: true,
          note: "incident: bug.5518",
        },
        spec: {
          timezone: "UTC",
        },
        action: {
          type: "startWorkflow",
          args: [{ input: { message: "x" }, dbScheduleId: "db-1" }],
          taskQueue: "default",
        },
      }),
    };

    const adapter = new TemporalScheduleControlAdapter({
      address: "localhost:7233",
      namespace: "test",
      taskQueue: "default",
    });
    // Inject mocked client directly to avoid connecting to Temporal
    (adapter as unknown as { client: unknown }).client = {
      schedule: {
        getHandle: vi.fn().mockReturnValue(handle),
      },
    };

    await adapter.pauseSchedule(
      "governance:work_prioritizer",
      "incident: bug.5518"
    );
    expect(handle.pause).toHaveBeenCalledWith("incident: bug.5518");

    await adapter.resumeSchedule("governance:work_prioritizer");
    expect(handle.unpause).toHaveBeenCalledWith("resumed");

    const desc = await adapter.describeSchedule("governance:work_prioritizer");
    expect(desc?.isPaused).toBe(true);
    expect(desc?.pauseNote).toBe("incident: bug.5518");

    handle.describe.mockResolvedValueOnce({
      info: { nextActionTimes: [], recentActions: [] },
      state: { paused: true, note: "" },
      spec: { timezone: "UTC" },
      action: { type: "startWorkflow", args: [{}] },
    });
    const descNoNote = await adapter.describeSchedule(
      "governance:work_prioritizer"
    );
    expect(descNoNote?.pauseNote).toBeNull();
  });
});
