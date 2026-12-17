// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/node-deploy/postgres-store-exclusive-epoch`
 * Purpose: Verify `PostgresNodeDeployStore.insertAttempt` acquires the per-workload advisory lock,
 *   queries max `exclusive_epoch` across releases for `(node_id, env, workload)`, and persists
 *   `exclusiveEpoch` only when `exclusive` is true (task.5519).
 * Scope: Unit test with an in-memory Drizzle transaction stub; real PostgreSQL concurrency and joins
 *   live in `tests/component/db/node-deploy-bundle-seal.adapter.int.test.ts`.
 * Side-effects: none
 */

import type { Database } from "@cogni/db-client";
import { describe, expect, it } from "vitest";
import { PostgresNodeDeployStore } from "@/adapters/server/node-deploy/postgres-store.adapter";
import { canaryApp, NODE_ID, SHA_1 } from "@/features/node-deploy/testing";

function createFakeStore(specExclusive: boolean) {
  const executedLocks: string[] = [];
  const insertedValues: Record<string, unknown>[] = [];
  let joinedReleases = false;
  let storedMaxAttempt = 0;
  let storedMaxEpoch = 0;

  const releaseRow = {
    id: "00000000-0000-4000-8000-000000000001",
    nodeId: NODE_ID,
    env: "production",
    workload: "canary",
    sourceSha: SHA_1,
    spec: canaryApp({ exclusive: specExclusive }),
    resolvedImage: null,
    createdBy: "test",
    createdAt: new Date("2026-12-16T00:00:00Z"),
  };

  const tx = {
    execute: async (query: { queryChunks?: unknown[] }) => {
      executedLocks.push(JSON.stringify(query));
      return [];
    },
    select: (fields?: Record<string, unknown>) => ({
      from: () => {
        if (!fields) {
          return {
            where: () => ({
              for: async () => [releaseRow],
            }),
          };
        }
        if ("n" in fields) {
          return {
            where: async () => [{ n: storedMaxAttempt }],
          };
        }
        return {
          innerJoin: () => {
            joinedReleases = true;
            return {
              where: async () => [{ e: storedMaxEpoch }],
            };
          },
        };
      },
    }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals);
        const now = new Date("2026-12-16T00:00:01Z");
        storedMaxAttempt = Number(vals.attempt ?? 1);
        if (typeof vals.exclusiveEpoch === "number") {
          storedMaxEpoch = vals.exclusiveEpoch;
        }
        return {
          returning: async () => [
            {
              id: `attempt-${storedMaxAttempt}`,
              releaseId: vals.releaseId,
              attempt: vals.attempt,
              cogniKey: vals.cogniKey,
              externalName: null,
              provider: null,
              endpoints: [],
              phase: vals.phase,
              error: null,
              unhealthySince: null,
              createdAt: now,
              leasedAt: null,
              activatedAt: null,
              parkedAt: null,
              updatedAt: now,
              steps: null,
              transport: vals.transport ?? null,
              mesh: null,
              exclusiveEpoch:
                typeof vals.exclusiveEpoch === "number"
                  ? vals.exclusiveEpoch
                  : null,
            },
          ],
        };
      },
    }),
  };

  const db = {
    transaction: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> =>
      fn(tx),
  } as unknown as Database;

  return {
    store: new PostgresNodeDeployStore(db),
    executedLocks,
    insertedValues,
    wasJoined: () => joinedReleases,
  };
}

describe("PostgresNodeDeployStore.insertAttempt exclusiveEpoch", () => {
  it("takes per-workload advisory lock, joins node_workload_releases, and increments exclusiveEpoch", async () => {
    const fake = createFakeStore(true);
    const a1 = await fake.store.insertAttempt(
      "00000000-0000-4000-8000-000000000001",
      (n) => `nd:k:${n}`
    );
    const a2 = await fake.store.insertAttempt(
      "00000000-0000-4000-8000-000000000001",
      (n) => `nd:k:${n}`
    );
    expect(a1.exclusiveEpoch).toBe(1);
    expect(a2.exclusiveEpoch).toBe(2);
    expect(fake.executedLocks).toHaveLength(2);
    expect(fake.executedLocks[0]).toContain(
      `exclusive-epoch:${NODE_ID}/production/canary`
    );
    expect(fake.wasJoined()).toBe(true);
    expect(fake.insertedValues[0]?.exclusiveEpoch).toBe(1);
    expect(fake.insertedValues[1]?.exclusiveEpoch).toBe(2);
  });

  it("omits exclusiveEpoch and skips advisory lock when non-exclusive", async () => {
    const fake = createFakeStore(false);
    const a1 = await fake.store.insertAttempt(
      "00000000-0000-4000-8000-000000000001",
      (n) => `nd:k:${n}`
    );
    expect(a1.exclusiveEpoch).toBeUndefined();
    expect(fake.executedLocks).toHaveLength(0);
    expect(fake.wasJoined()).toBe(false);
    expect(fake.insertedValues[0]).not.toHaveProperty("exclusiveEpoch");
  });
});
