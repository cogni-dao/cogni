// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store/tests/confidence-policy`
 * Purpose: Unit coverage for the central confidence policy — initialize, recompute, and guards.
 * Scope: Pure domain policy assertions; does not connect to the database, adapters, or any I/O.
 * Invariants: CONFIDENCE_IS_POLICY, DERIVED_CONFIDENCE_REQUIRES_BASIS, NO_NULL_CONFIDENCE_WRITES.
 * Side-effects: none
 * Links: packages/knowledge-store/src/domain/confidence-policy.ts, https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
  CONFIDENCE_POLICY_VERSION,
  ConfidencePolicyError,
  clampConfidence,
  explainConfidence,
  initializeConfidence,
  recomputeConfidence,
  resolveContributionConfidence,
} from "../src/domain/confidence-policy.js";
import { KnowledgeEntryInputSchema } from "../src/domain/contribution-schemas.js";

describe("initializeConfidence — baselines by source type", () => {
  it("preserves an explicit, valid confidence value", () => {
    const d = initializeConfidence({ sourceType: "agent", confidencePct: 88 });
    expect(d.confidencePct).toBe(88);
    expect(d.basis).toBe("explicit:agent");
    expect(d.policyVersion).toBe(CONFIDENCE_POLICY_VERSION);
  });

  it("agent → 30 when confidence is omitted", () => {
    expect(initializeConfidence({ sourceType: "agent" }).confidencePct).toBe(
      30
    );
  });

  it("analysis_signal → 40 when confidence is omitted", () => {
    expect(
      initializeConfidence({ sourceType: "analysis_signal" }).confidencePct
    ).toBe(40);
  });

  it("external → 50 when confidence is omitted", () => {
    expect(initializeConfidence({ sourceType: "external" }).confidencePct).toBe(
      50
    );
  });

  it("human → 70 when confidence is omitted", () => {
    expect(initializeConfidence({ sourceType: "human" }).confidencePct).toBe(
      70
    );
  });

  it("treats null confidence as omitted (NO_NULL_CONFIDENCE_WRITES)", () => {
    expect(
      initializeConfidence({ sourceType: "human", confidencePct: null })
        .confidencePct
    ).toBe(70);
  });
});

describe("initializeConfidence — derived initialize-then-recompute", () => {
  it("initializes derived to the conservative baseline (40) without a cited basis", () => {
    const d = initializeConfidence({ sourceType: "derived" });
    expect(d.confidencePct).toBe(40);
    expect(d.basis).toBe("derived:baseline");
  });

  it("falls back to baseline when a citation lacks citedConfidencePct", () => {
    const d = initializeConfidence(
      { sourceType: "derived" },
      { citations: [{ citationType: "supports" }] }
    );
    expect(d.confidencePct).toBe(40);
    expect(d.basis).toBe("derived:baseline");
  });

  it("derives the minimum cited confidence when a basis is present", () => {
    const d = initializeConfidence(
      { sourceType: "derived" },
      {
        citations: [
          { citationType: "supports", citedConfidencePct: 70 },
          { citationType: "supports", citedConfidencePct: 45 },
        ],
      }
    );
    expect(d.confidencePct).toBe(45);
    expect(d.basis).toBe("derived:min-cited-confidence");
  });

  it("preserves explicit confidence even for derived", () => {
    expect(
      initializeConfidence({ sourceType: "derived", confidencePct: 60 })
        .confidencePct
    ).toBe(60);
  });
});

describe("initializeConfidence — principal cap + value guards", () => {
  it("caps agent principals at 30 even for higher-baseline sources", () => {
    expect(
      initializeConfidence(
        { sourceType: "external" },
        { principalKind: "agent" }
      ).confidencePct
    ).toBe(30);
  });

  it("does not cap user principals", () => {
    expect(
      initializeConfidence(
        { sourceType: "external" },
        { principalKind: "user" }
      ).confidencePct
    ).toBe(50);
  });

  it.each([
    150,
    -1,
    3.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])("rejects invalid explicit confidence %p", (value) => {
    expect(() =>
      initializeConfidence({ sourceType: "agent", confidencePct: value })
    ).toThrow(ConfidencePolicyError);
  });
});

describe("recomputeConfidence — citation-driven adjustment", () => {
  it("bumps by support and clamps the support contribution", () => {
    const d = recomputeConfidence({ sourceType: "agent" }, [
      { citationType: "supports" },
      { citationType: "validates" },
    ]);
    expect(d.confidencePct).toBe(50); // 30 + 10 + 10
  });

  it("penalizes contradictions", () => {
    const d = recomputeConfidence({ sourceType: "human" }, [
      { citationType: "contradicts" },
    ]);
    expect(d.confidencePct).toBe(55); // 70 - 15
  });

  it("recomputes derived from a conservative base without throwing", () => {
    const d = recomputeConfidence({ sourceType: "derived" }, [
      { citationType: "supports" },
    ]);
    expect(d.confidencePct).toBe(50); // 40 + 10
  });
});

describe("CONFIDENCE_NOT_AUTHOR_SET — confidence is not a caller input", () => {
  it("accepts an integer confidencePct from 1 to 95 on a knowledge entry input", () => {
    const base = {
      id: "confidence-input",
      domain: "meta",
      title: "an entry",
      content: "body",
    };
    expect(
      KnowledgeEntryInputSchema.parse({ ...base, confidencePct: 95 })
        .confidencePct
    ).toBe(95);
    expect(
      KnowledgeEntryInputSchema.parse({ ...base, confidencePct: 1 })
        .confidencePct
    ).toBe(1);
    expect(KnowledgeEntryInputSchema.parse(base).confidencePct).toBeUndefined();
    for (const bad of [0, 96, 100, -5, 50.5, "50"]) {
      expect(
        KnowledgeEntryInputSchema.safeParse({ ...base, confidencePct: bad })
          .success
      ).toBe(false);
    }
  });
});

describe("resolveContributionConfidence — contribution write guards (task.0296)", () => {
  const agent = { principalKind: "agent" as const, entryType: "finding" };
  const human = { principalKind: "user" as const, entryType: "finding" };

  it("keeps a stored 90 at 90 when an agent update omits confidencePct (bug.0119)", () => {
    expect(
      resolveContributionConfidence({
        ...agent,
        op: "update",
        requested: undefined,
        stored: 90,
        onMain: 90,
      })
    ).toEqual({ confidencePct: 90 });
  });

  it("starts an agent insert at 30 and clamps a higher request to 30", () => {
    expect(
      resolveContributionConfidence({
        ...agent,
        op: "insert",
        requested: undefined,
      }).confidencePct
    ).toBe(30);
    expect(
      resolveContributionConfidence({ ...agent, op: "insert", requested: 80 })
    ).toEqual({ confidencePct: 30, requestedPct: 80 });
    expect(
      resolveContributionConfidence({ ...agent, op: "insert", requested: 20 })
    ).toEqual({ confidencePct: 20 });
  });

  it("starts a human insert at 50 and stores a stated value", () => {
    expect(
      resolveContributionConfidence({
        ...human,
        op: "insert",
        requested: undefined,
      }).confidencePct
    ).toBe(50);
    expect(
      resolveContributionConfidence({ ...human, op: "insert", requested: 80 })
        .confidencePct
    ).toBe(80);
  });

  it("raises an update at most 20 above the value on main and lowers freely", () => {
    const base = { ...agent, op: "update" as const, stored: 40, onMain: 40 };
    expect(resolveContributionConfidence({ ...base, requested: 55 })).toEqual({
      confidencePct: 55,
    });
    expect(resolveContributionConfidence({ ...base, requested: 90 })).toEqual({
      confidencePct: 60,
      requestedPct: 90,
    });
    expect(resolveContributionConfidence({ ...base, requested: 5 })).toEqual({
      confidencePct: 5,
    });
  });

  it("measures the raise bound against main, so repeated updates in one inbox cannot compound", () => {
    // commit 1 raised main 40 -> 60 on the branch; commit 2 asks for 80 again
    const second = resolveContributionConfidence({
      ...agent,
      op: "update",
      requested: 80,
      stored: 60,
      onMain: 40,
    });
    expect(second.confidencePct).toBe(60);
  });

  it("holds the new-row rule for a row that is not on main yet", () => {
    const grow = (stored: number, requested?: number) =>
      resolveContributionConfidence({
        ...agent,
        op: "update",
        requested,
        stored,
        onMain: null,
      });
    expect(grow(30, 70)).toEqual({ confidencePct: 30, requestedPct: 70 });
    expect(grow(30)).toEqual({ confidencePct: 30 });
  });

  it("caps a raise at 95", () => {
    expect(
      resolveContributionConfidence({
        ...human,
        op: "update",
        requested: 95,
        stored: 90,
        onMain: 90,
      }).confidencePct
    ).toBe(95);
  });

  it("ignores the field on hypothesis and goal rows", () => {
    for (const entryType of ["hypothesis", "goal"]) {
      expect(
        resolveContributionConfidence({
          principalKind: "user",
          entryType,
          op: "update",
          requested: 80,
          stored: 55,
          onMain: 55,
        })
      ).toEqual({ confidencePct: 55, requestedPct: 80 });
      expect(
        resolveContributionConfidence({
          principalKind: "agent",
          entryType,
          op: "insert",
          requested: 80,
        })
      ).toEqual({ confidencePct: 30, requestedPct: 80 });
    }
  });

  it("rejects a value outside 1 to 95", () => {
    for (const requested of [0, 96, 100, 12.5]) {
      expect(() =>
        resolveContributionConfidence({ ...agent, op: "insert", requested })
      ).toThrow(ConfidencePolicyError);
    }
  });
});

describe("helpers", () => {
  it("clamps to [0,100]", () => {
    expect(clampConfidence(-5)).toBe(0);
    expect(clampConfidence(120)).toBe(100);
    expect(clampConfidence(42)).toBe(42);
  });

  it("explainConfidence is inspectable", () => {
    const d = initializeConfidence({ sourceType: "agent" });
    expect(explainConfidence(d)).toBe(
      `${CONFIDENCE_POLICY_VERSION}:baseline:agent:30`
    );
  });
});
