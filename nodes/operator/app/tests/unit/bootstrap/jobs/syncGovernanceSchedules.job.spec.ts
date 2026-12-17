// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/jobs/syncGovernanceSchedules.job.spec`
 * Purpose: Unit tests for upsertGovernanceScheduleRow and enableGovernanceScheduleRow pause survival (bug.5518).
 * Scope: Mocked Drizzle serviceDb verifying enabled preservation on upsert and nextRunAt recomputation on enable.
 * Invariants:
 *   - New governance schedule inserts start enabled: true with computed nextRunAt
 *   - Existing disabled schedule preserves enabled: false and keeps nextRunAt: null on upsert
 *   - enableGovernanceScheduleRow recomputes nextRunAt from stored { cron, timezone }
 * Side-effects: none (mocked Drizzle client)
 * Links: src/bootstrap/jobs/syncGovernanceSchedules.job.ts
 * @internal
 */

import { describe, expect, it, vi } from "vitest";
import {
  enableGovernanceScheduleRow,
  type GovernanceScheduleDb,
  upsertGovernanceScheduleRow,
} from "@/bootstrap/jobs/syncGovernanceSchedules.job";

describe("syncGovernanceSchedules.job DB helpers", () => {
  it("inserts new governance schedule with enabled=true and computed nextRunAt", async () => {
    const insertValues = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: "new-row-id" }]),
    });
    const fakeDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({ values: insertValues }),
      update: vi.fn(),
    } as unknown as GovernanceScheduleDb;

    const id = await upsertGovernanceScheduleRow(fakeDb, {
      temporalScheduleId: "governance:work_prioritizer",
      ownerUserId: "00000000-0000-4000-a000-000000000001",
      executionGrantId: "grant-1",
      graphId: "langgraph:work-prioritizer",
      input: { messages: [] },
      cron: "*/30 * * * *",
      timezone: "UTC",
    });

    expect(id).toBe("new-row-id");
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        temporalScheduleId: "governance:work_prioritizer",
        enabled: true,
        nextRunAt: expect.any(Date),
      })
    );
  });

  it("preserves existing enabled=false and sets nextRunAt=null on upsert", async () => {
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const fakeDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi
              .fn()
              .mockResolvedValue([
                { id: "existing-disabled-id", enabled: false },
              ]),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({ set: updateSet }),
      insert: vi.fn(),
    } as unknown as GovernanceScheduleDb;

    const id = await upsertGovernanceScheduleRow(fakeDb, {
      temporalScheduleId: "governance:work_prioritizer",
      ownerUserId: "00000000-0000-4000-a000-000000000001",
      executionGrantId: "grant-1",
      graphId: "langgraph:work-prioritizer",
      input: { messages: [] },
      cron: "*/30 * * * *",
      timezone: "UTC",
    });

    expect(id).toBe("existing-disabled-id");
    const setPayload = updateSet.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("enabled" in setPayload).toBe(false);
    expect(setPayload.nextRunAt).toBeNull();
  });

  it("preserves existing enabled=true and updates nextRunAt on upsert", async () => {
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const fakeDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi
              .fn()
              .mockResolvedValue([
                { id: "existing-enabled-id", enabled: true },
              ]),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({ set: updateSet }),
      insert: vi.fn(),
    } as unknown as GovernanceScheduleDb;

    const id = await upsertGovernanceScheduleRow(fakeDb, {
      temporalScheduleId: "governance:heartbeat",
      ownerUserId: "00000000-0000-4000-a000-000000000001",
      executionGrantId: "grant-1",
      graphId: "sandbox:openclaw",
      input: { message: "HEARTBEAT" },
      cron: "0 * * * *",
      timezone: "UTC",
    });

    expect(id).toBe("existing-enabled-id");
    const setPayload = updateSet.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(setPayload.nextRunAt).toBeInstanceOf(Date);
  });

  it("enableGovernanceScheduleRow recomputes nextRunAt from stored cron + timezone", async () => {
    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const fakeDb = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: "row-1",
                cron: "*/15 * * * *",
                timezone: "America/New_York",
              },
            ]),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({ set: updateSet }),
      insert: vi.fn(),
    } as unknown as GovernanceScheduleDb;

    await enableGovernanceScheduleRow(fakeDb, "governance:work_prioritizer");

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        nextRunAt: expect.any(Date),
        updatedAt: expect.any(Date),
      })
    );
  });
});
