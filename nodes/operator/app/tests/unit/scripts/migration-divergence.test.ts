// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/scripts/migration-divergence`
 * Purpose: Pin the pure decisions behind the candidate-a database reset (story.5036).
 * Scope: Pure functions of scripts/db/migration-divergence.mjs; no database, no process env.
 * Invariants: PREFIX_NEVER_RESETS; reset only on candidate-a; no DROP OWNED; one preserved foreign object.
 * Side-effects: none
 * Links: scripts/db/migration-divergence.mjs, scripts/db/migrate.mjs
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
  firstDivergentIndex,
  isRetryableWipeError,
  ledgerAheadBy,
  planAllocations,
  planDivergence,
  planRequestedReset,
  planWipe,
  REQUEST_MAX_AGE_MS,
  RESET_WIPE,
  resolveDivergenceMode,
  withWipeRetries,
} from "../../../../../../scripts/db/migration-divergence.mjs";

const journal = [
  { hash: "a", when: 1 },
  { hash: "b", when: 2 },
  { hash: "c", when: 3 },
];
const row = (hash: string, when: number) => ({ hash, when });

describe("resolveDivergenceMode", () => {
  it("is explicit-only: report or refuse; the retired reset and anything unknown are refuse", () => {
    expect(resolveDivergenceMode("report")).toBe("report");
    for (const raw of [
      "reset",
      "reset-always",
      "RESET",
      "",
      undefined,
      "bogus",
    ])
      expect(resolveDivergenceMode(raw)).toBe("refuse");
  });
});

describe("planRequestedReset", () => {
  const SHA = "a".repeat(40);
  const now = Date.parse("2026-11-30T12:00:00Z");
  const row = (over: Record<string, unknown> = {}) => ({
    id: "11111111-1111-4111-8111-111111111111",
    targetSha: SHA,
    requestedAt: new Date(now - 60_000),
    ...over,
  });
  const base = { buildSha: SHA, deployEnvironment: "candidate-a", nowMs: now };

  it("resets for a young request that names this build, on candidate-a", () => {
    expect(planRequestedReset({ ...base, row: row() })).toEqual({
      requestId: "11111111-1111-4111-8111-111111111111",
    });
  });

  it("ignores a request for another build (B's request is never used by C)", () => {
    expect(
      planRequestedReset({ ...base, row: row({ targetSha: "b".repeat(40) }) })
    ).toBeNull();
  });

  it("ignores it outside candidate-a, without a request, with no build sha, or when it is too old", () => {
    for (const env of ["preview", "production", undefined])
      expect(
        planRequestedReset({ ...base, deployEnvironment: env, row: row() })
      ).toBeNull();
    expect(planRequestedReset({ ...base, row: null })).toBeNull();
    expect(
      planRequestedReset({ ...base, buildSha: "", row: row() })
    ).toBeNull();
    expect(
      planRequestedReset({
        ...base,
        row: row({ requestedAt: new Date(now - REQUEST_MAX_AGE_MS - 1) }),
      })
    ).toBeNull();
  });
});

describe("firstDivergentIndex", () => {
  it("treats an empty, partial or full prefix ledger as not divergent", () => {
    expect(firstDivergentIndex([], journal)).toBeNull();
    expect(firstDivergentIndex([row("a", 1)], journal)).toBeNull();
    expect(
      firstDivergentIndex([row("a", 1), row("b", 2), row("c", 3)], journal)
    ).toBeNull();
  });

  it("finds the first differing row, and a ledger longer than the journal", () => {
    expect(firstDivergentIndex([row("a", 1), row("x", 2)], journal)).toBe(1);
    expect(
      firstDivergentIndex(
        [row("a", 1), row("b", 2), row("c", 3), row("d", 4)],
        journal
      )
    ).toBe(3);
  });

  it("accepts an exercised variant hash only at its own slot", () => {
    const accepted = new Map([[2, new Set(["b2"])]]);
    expect(
      firstDivergentIndex([row("a", 1), row("b2", 2)], journal, accepted)
    ).toBeNull();
    expect(firstDivergentIndex([row("b2", 1)], journal, accepted)).toBe(0);
    expect(
      firstDivergentIndex([row("a", 1), row("b2", 9)], journal, accepted)
    ).toBe(1);
  });
});

describe("ledgerAheadBy", () => {
  it("counts the newer rows of another build when the whole journal is applied first", () => {
    const full = [row("a", 1), row("b", 2), row("c", 3)];
    expect(ledgerAheadBy([...full, row("x", 4)], journal)).toBe(1);
    expect(ledgerAheadBy([...full, row("x", 4), row("y", 5)], journal)).toBe(2);
  });

  it("is 0 for a prefix, an equal ledger, a mismatch, a missing journal row, or an older extra row", () => {
    expect(ledgerAheadBy([], journal)).toBe(0);
    expect(ledgerAheadBy([row("a", 1), row("b", 2)], journal)).toBe(0);
    expect(
      ledgerAheadBy([row("a", 1), row("b", 2), row("c", 3)], journal)
    ).toBe(0);
    // another build's migration sits in this build's slot: a true mismatch.
    expect(
      ledgerAheadBy(
        [row("a", 1), row("x", 2), row("c", 3), row("d", 4)],
        journal
      )
    ).toBe(0);
    // the journal holds c, which the ledger lacks: drizzle would skip it, so never ahead.
    expect(
      ledgerAheadBy(
        [row("a", 1), row("b", 2), row("x", 4), row("y", 5)],
        journal
      )
    ).toBe(0);
    expect(ledgerAheadBy([row("x", 4)], [])).toBe(0);
    // an extra row that is not newer than the journal's last row is never ahead.
    expect(
      ledgerAheadBy(
        [row("a", 1), row("b", 2), row("c", 3), row("x", 3)],
        journal
      )
    ).toBe(0);
  });

  it("honors an exercised variant hash inside the applied prefix", () => {
    const accepted = new Map([[2, new Set(["b2"])]]);
    expect(
      ledgerAheadBy(
        [row("a", 1), row("b2", 2), row("c", 3), row("x", 4)],
        journal,
        accepted
      )
    ).toBe(1);
  });
});

describe("planDivergence", () => {
  it("never resets a prefix ledger in any mode", () => {
    for (const mode of ["refuse", "report"])
      expect(planDivergence({ mode, index: null })).toEqual({ action: "none" });
  });

  it("refuses a divergent ledger in refuse mode", () => {
    expect(() => planDivergence({ mode: "refuse", index: 2 })).toThrow(
      "migration_history_unknown"
    );
  });

  it("reports and continues in report mode", () => {
    expect(planDivergence({ mode: "report", index: 2 })).toEqual({
      action: "report",
      firstDivergentIndex: 2,
    });
  });

  it("never resets from divergence; the requested-reset wipe keeps public, drops drizzle, 30s lock timeout, 3 tries", () => {
    expect(() => planDivergence({ mode: "reset", index: 4 })).toThrow(
      "migration_history_unknown"
    );
    expect(RESET_WIPE).toEqual({
      keepSchema: "public",
      dropSchemas: ["drizzle"],
      lockTimeout: "30s",
      maxTries: 3,
    });
  });
});

describe("planAllocations", () => {
  const open = [{ walletScope: "w", cogniKey: "nd:k", externalName: "777" }];

  it("passes when nothing is open and refuses open ones without the binding", () => {
    expect(planAllocations([], undefined)).toEqual([]);
    expect(() => planAllocations(open, undefined)).toThrow(
      "migration_reset_open_allocations"
    );
    expect(() => planAllocations(open, "prod")).toThrow(
      "migration_reset_open_allocations"
    );
  });

  it("lists every abandoned key and provider handle under the test-fleet binding", () => {
    expect(
      planAllocations(
        [...open, { walletScope: "w", cogniKey: "nd:j", externalName: null }],
        "test-fleet"
      )
    ).toEqual([
      { walletScope: "w", cogniKey: "nd:k", externalName: "777" },
      { walletScope: "w", cogniKey: "nd:j", externalName: null },
    ]);
  });
});

describe("planWipe", () => {
  const obj = (
    kind: string,
    name: string,
    owner = "app_x",
    extra: Record<string, unknown> = {}
  ) => ({ schema: "public", kind, name, args: "", owner, ...extra });
  const drizzle = (kind: string, name: string, owner = "app_x") => ({
    schema: "drizzle",
    kind,
    name,
    args: "",
    owner,
  });

  it("drops each app-owned object by name, relations then functions then types, then schema drizzle", () => {
    const statements = planWipe(
      [
        obj("type", 'we"ird'),
        obj("function", "touch", "app_x", { args: "integer" }),
        obj("table", "users"),
        obj("sequence", "owned_seq", "app_x", { dependent: true }),
        obj("view", "v"),
        drizzle("table", "__drizzle_migrations"),
        drizzle("schema", "drizzle"),
      ],
      "app_x"
    );
    expect(statements).toEqual([
      'DROP VIEW IF EXISTS public."v" CASCADE',
      'DROP TABLE IF EXISTS public."users" CASCADE',
      'DROP FUNCTION IF EXISTS public."touch"(integer) CASCADE',
      'DROP TYPE IF EXISTS public."we""ird" CASCADE',
      "DROP SCHEMA IF EXISTS drizzle CASCADE",
    ]);
    expect(statements.join(";")).not.toMatch(
      /DROP OWNED|DROP SCHEMA IF EXISTS public/i
    );
  });

  it("skips exactly the provisioned recovery probe", () => {
    const probe = obj("function", "database_recovery_probe", "postgres");
    expect(planWipe([probe, obj("table", "t")], "app_x")).toEqual([
      'DROP TABLE IF EXISTS public."t" CASCADE',
    ]);
    // the same name with arguments, or as another kind, is not the probe
    expect(() => planWipe([{ ...probe, args: "integer" }], "app_x")).toThrow(
      "migration_reset_foreign_owner"
    );
    expect(() =>
      planWipe([obj("table", "database_recovery_probe", "postgres")], "app_x")
    ).toThrow("migration_reset_foreign_owner");
  });

  it("refuses any other foreign-owned object, including schema drizzle", () => {
    expect(() =>
      planWipe([obj("table", "t"), obj("table", "other", "postgres")], "app_x")
    ).toThrow("migration_reset_foreign_owner");
    expect(() =>
      planWipe([drizzle("schema", "drizzle", "postgres")], "app_x")
    ).toThrow("migration_reset_foreign_owner");
  });
});

describe("withWipeRetries", () => {
  const lockTimeout = Object.assign(new Error("x"), { code: "55P03" });
  const noSleep = () => Promise.resolve();

  it("retries lock timeouts, at most three tries", async () => {
    let calls = 0;
    await expect(
      withWipeRetries(
        async () => {
          calls++;
          throw lockTimeout;
        },
        { sleep: noSleep }
      )
    ).rejects.toBe(lockTimeout);
    expect(calls).toBe(3);
    calls = 0;
    await expect(
      withWipeRetries(
        async () => (++calls < 3 ? Promise.reject(lockTimeout) : "ok"),
        { sleep: noSleep }
      )
    ).resolves.toBe("ok");
  });

  it("never retries a refusal", async () => {
    let calls = 0;
    const refusal = Object.assign(new Error("r"), {
      code: "migration_reset_foreign_owner",
    });
    await expect(
      withWipeRetries(
        async () => {
          calls++;
          throw refusal;
        },
        { sleep: noSleep }
      )
    ).rejects.toBe(refusal);
    expect(calls).toBe(1);
    expect(isRetryableWipeError(refusal)).toBe(false);
  });
});
