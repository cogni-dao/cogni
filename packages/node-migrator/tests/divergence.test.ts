// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/tests/divergence`
 * Purpose: Pin the pure decisions of the node migrator: the shared fixture cases, retries, accepted-hashes parsing and the receipt and reset line shapes.
 * Scope: Pure functions of ./src; does not touch a database or process env.
 * Invariants: PREFIX_NEVER_RESETS; reset only on candidate-a; the V1 receipt advertises capabilities reset.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036, ./fixtures/divergence-cases.json
 * @internal
 */

import { describe, expect, it } from "vitest";

import * as pkg from "../src/index";
import { cases, expected, runCase } from "./fixtures/run-cases";

describe("shared divergence fixtures", () => {
  for (const c of cases)
    it(c.name, () => {
      expect(runCase(pkg, c)).toEqual(expected(c, "package"));
    });

  it("treats unset or empty MIGRATION_DIVERGENCE as report, but reset still needs candidate-a", () => {
    for (const env of [undefined, "candidate-a", "preview", "production"]) {
      expect(pkg.resolveDivergenceMode(undefined, env)).toBe("report");
      expect(pkg.resolveDivergenceMode("", env)).toBe("report");
      expect(pkg.resolveDivergenceMode("   ", env)).toBe("report");
    }
    expect(pkg.resolveDivergenceMode("reset", "preview")).toBe("refuse");
    expect(pkg.resolveDivergenceMode("reset", undefined)).toBe("refuse");
    expect(pkg.resolveDivergenceMode("bogus", "candidate-a")).toBe("refuse");
  });

  it("never emits a DROP OWNED or a drop of schema public", () => {
    for (const c of cases.filter((x) => x.fn === "planWipe")) {
      const outcome = runCase(pkg, c);
      if ("returns" in outcome)
        expect((outcome.returns as string[]).join(";")).not.toMatch(
          /DROP OWNED|DROP SCHEMA IF EXISTS public/i
        );
    }
  });
});

describe("withWipeRetries", () => {
  const lockTimeout = Object.assign(new Error("x"), { code: "55P03" });
  const noSleep = () => Promise.resolve();

  it("retries lock timeouts, at most three tries", async () => {
    let calls = 0;
    await expect(
      pkg.withWipeRetries(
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
      pkg.withWipeRetries(
        async () => (++calls < 3 ? Promise.reject(lockTimeout) : "ok"),
        { sleep: noSleep }
      )
    ).resolves.toBe("ok");
  });

  it("never retries a refusal", async () => {
    let calls = 0;
    const refusal = pkg.refuse("migration_reset_foreign_owner");
    await expect(
      pkg.withWipeRetries(
        async () => {
          calls++;
          throw refusal;
        },
        { sleep: noSleep }
      )
    ).rejects.toBe(refusal);
    expect(calls).toBe(1);
  });
});

describe("parseAcceptedHashes", () => {
  const h1 = "a".repeat(64);
  const h2 = "b".repeat(64);

  it("maps each accepted slot to its hashes", () => {
    const accepted = pkg.parseAcceptedHashes(
      { accepted: [{ when: 2, tag: "0001_x", hashes: [h1, h2] }] },
      [1, 2, 3]
    );
    expect([...(accepted.get(2) ?? [])]).toEqual([h1, h2]);
    expect(accepted.size).toBe(1);
  });

  it("accepts an empty list", () => {
    expect(pkg.parseAcceptedHashes({ accepted: [] }, [1]).size).toBe(0);
  });

  it.each([
    ["not an object", null],
    ["no accepted array", {}],
    ["accepted is not an array", { accepted: {} }],
    [
      "a slot the journal does not declare",
      { accepted: [{ when: 9, hashes: [h1] }] },
    ],
    ["a non-integer when", { accepted: [{ when: "2", hashes: [h1] }] }],
    [
      "a duplicate slot",
      {
        accepted: [
          { when: 2, hashes: [h1] },
          { when: 2, hashes: [h2] },
        ],
      },
    ],
    ["no hashes", { accepted: [{ when: 2, hashes: [] }] }],
    ["a malformed hash", { accepted: [{ when: 2, hashes: ["abc"] }] }],
    [
      "an uppercase hash",
      { accepted: [{ when: 2, hashes: ["A".repeat(64)] }] },
    ],
  ])("refuses %s", (_name, raw) => {
    expect(() => pkg.parseAcceptedHashes(raw, [1, 2, 3])).toThrow(
      "migration_accepted_hashes_invalid"
    );
  });
});

describe("line formats", () => {
  it("the V1 receipt keeps its shape and advertises the reset capability", () => {
    const line = pkg.formatReceiptLine({
      node: "poly",
      declared: ["0000_a"],
      applied: [{ tag: "0000_a", hash: "h", appliedAtMs: 1 }],
    });
    expect(line.startsWith("COGNI_MIGRATION_RECEIPT_V1 ")).toBe(true);
    expect(
      JSON.parse(line.slice("COGNI_MIGRATION_RECEIPT_V1 ".length))
    ).toEqual({
      node: "poly",
      declared: ["0000_a"],
      applied: [{ tag: "0000_a", hash: "h", appliedAtMs: 1 }],
      capabilities: ["reset"],
    });
  });

  it("the reset line carries node, reason, index and abandoned allocations", () => {
    const line = pkg.formatResetLine({
      node: "poly",
      firstDivergentIndex: 4,
      abandonedAllocations: [],
    });
    expect(line.startsWith("COGNI_MIGRATION_RESET_V1 ")).toBe(true);
    expect(JSON.parse(line.slice("COGNI_MIGRATION_RESET_V1 ".length))).toEqual({
      node: "poly",
      reason: "divergent",
      firstDivergentIndex: 4,
      abandonedAllocations: [],
    });
  });
});
