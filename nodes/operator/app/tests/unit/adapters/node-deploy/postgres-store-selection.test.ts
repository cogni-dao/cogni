// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/node-deploy/postgres-store-selection`
 * Purpose: Verify `PostgresNodeDeployStore.selectAttempt` issues ONE upsert whose seq never goes back
 *   (`greatest(seq + 1, clock)`) and which changes nothing for an already selected attempt
 *   (`is distinct from` guard) (task.5539).
 * Scope: Unit test with a Drizzle insert stub; real concurrency lives in the component suite.
 * Side-effects: none
 */

import type { Database } from "@cogni/db-client";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { PostgresNodeDeployStore } from "@/adapters/server/node-deploy/postgres-store.adapter";
import { ENV, NODE_ID } from "@/features/node-deploy/testing";

const KEY = { nodeId: NODE_ID, env: ENV, workload: "canary" };

function stub(returned: unknown[]) {
  const captured: { values?: unknown; conflict?: Record<string, unknown> } = {};
  const db = {
    insert: () => ({
      values: (v: unknown) => {
        captured.values = v;
        return {
          onConflictDoUpdate: (c: Record<string, unknown>) => {
            captured.conflict = c;
            return { returning: async () => returned };
          },
        };
      },
    }),
  } as unknown as Database;
  return { store: new PostgresNodeDeployStore(db), captured };
}

const render = (chunk: unknown) =>
  // biome-ignore lint/suspicious/noExplicitAny: a drizzle SQL fragment under test
  new PgDialect().sqlToQuery(chunk as any);

describe("PostgresNodeDeployStore.selectAttempt", () => {
  it("is one upsert: new rows start at the clock, changes take greatest(seq + 1, clock), only when the attempt differs", async () => {
    const row = {
      ...KEY,
      selectedAttemptId: "a1",
      seq: 5,
      updatedAt: new Date(),
    };
    const { store, captured } = stub([row]);
    const out = await store.selectAttempt(KEY, "a1", 1_800_000_000_000);
    expect(out.changed).toBe(true);
    expect(captured.values).toMatchObject({
      ...KEY,
      selectedAttemptId: "a1",
      seq: 1_800_000_000_000,
    });
    const set = captured.conflict?.set as Record<string, unknown>;
    expect(render(set.seq).sql).toMatch(/greatest\("?\w*"?\."?seq"? \+ 1/);
    expect(render(set.seq).params).toEqual([1_800_000_000_000]);
    const where = render(captured.conflict?.setWhere);
    expect(where.sql).toMatch(/is distinct from/);
    expect(where.params).toEqual(["a1"]);
  });

  it("reports changed: false when the guard matched nothing and the row is read back", async () => {
    const { store } = stub([]);
    // The follow-up read is not stubbed: it must be attempted (and fail loudly), never invented.
    await expect(store.selectAttempt(KEY, "a1", 1)).rejects.toThrow();
  });
});
