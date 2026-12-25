// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { CiStatusResult } from "@cogni/ai-tools";
import type { MergeReadinessReceipt } from "@cogni/node-contracts";
import { describe, expect, it } from "vitest";
import {
  classifyMergeFailure,
  evaluateCandidateReleaseGate,
  evaluateMergeGate,
  evaluateWorkGateReceipt,
  normalizeWorkItemIds,
} from "./merge-gate";

/** A green, mergeable PR on main — the only input that passes the gate. */
function greenCi(overrides: Partial<CiStatusResult> = {}): CiStatusResult {
  return {
    prNumber: 1776,
    prTitle: "feat: thing",
    author: "flock-leader",
    baseBranch: "main",
    headSha: "a".repeat(40),
    mergeable: true,
    reviewDecision: null,
    labels: [],
    draft: false,
    allGreen: true,
    pending: false,
    checks: [],
    ...overrides,
  };
}

describe("evaluateMergeGate", () => {
  it("passes a green, mergeable PR targeting main", () => {
    expect(evaluateMergeGate(greenCi())).toBeNull();
  });

  it("rejects a non-main base", () => {
    expect(
      evaluateMergeGate(greenCi({ baseBranch: "deploy/preview" }))
    ).toEqual(
      expect.objectContaining({ status: 422, errorCode: "wrong_base" })
    );
  });

  it("rejects a draft PR", () => {
    expect(evaluateMergeGate(greenCi({ draft: true }))).toEqual(
      expect.objectContaining({ status: 422, errorCode: "pr_draft" })
    );
  });

  it("rejects when checks are not all green", () => {
    expect(evaluateMergeGate(greenCi({ allGreen: false }))).toEqual(
      expect.objectContaining({ status: 422, errorCode: "not_green" })
    );
  });

  it("rejects when checks are still pending (even if allGreen is true)", () => {
    expect(evaluateMergeGate(greenCi({ pending: true }))).toEqual(
      expect.objectContaining({ status: 422, errorCode: "not_green" })
    );
  });

  it("rejects an unmergeable PR (conflicts)", () => {
    expect(evaluateMergeGate(greenCi({ mergeable: false }))).toEqual(
      expect.objectContaining({ status: 422, errorCode: "pr_not_mergeable" })
    );
  });

  it("rejects (retryable) when mergeability is still computing (null)", () => {
    const r = evaluateMergeGate(greenCi({ mergeable: null }));
    expect(r).toEqual(
      expect.objectContaining({ status: 422, errorCode: "pr_not_mergeable" })
    );
    expect(r?.error).toMatch(/computing|retry/i);
  });

  it("checks base before greenness (base failure wins)", () => {
    expect(
      evaluateMergeGate(greenCi({ baseBranch: "x", allGreen: false }))
        ?.errorCode
    ).toBe("wrong_base");
  });
});

describe("classifyMergeFailure", () => {
  it("maps GitHub 405 to merge_rejected (409)", () => {
    expect(classifyMergeFailure(405, "Pull Request is not mergeable")).toEqual(
      expect.objectContaining({ status: 409, errorCode: "merge_rejected" })
    );
  });

  it("maps GitHub 409 to head_modified (409)", () => {
    expect(classifyMergeFailure(409, "Head branch was modified")).toEqual(
      expect.objectContaining({ status: 409, errorCode: "head_modified" })
    );
  });

  it("maps an unknown / missing status to merge_failed (502)", () => {
    expect(classifyMergeFailure(undefined, "boom")).toEqual(
      expect.objectContaining({ status: 502, errorCode: "merge_failed" })
    );
    expect(classifyMergeFailure(500, "boom").errorCode).toBe("merge_failed");
  });

  it("preserves GitHub's message", () => {
    expect(classifyMergeFailure(405, "specific reason").error).toBe(
      "specific reason"
    );
  });
});

function makeReceipt(
  overrides: Partial<MergeReadinessReceipt> = {}
): MergeReadinessReceipt {
  return {
    contractVersion: "work.merge-readiness.v1",
    ok: true,
    nodeId: "11111111-1111-4111-8111-111111111111",
    workItemId: "task.1234",
    workItemRevision: 5,
    status: "needs_merge",
    prUrl: "https://github.com/cogni-dao/creative/pull/42",
    headSha: "a".repeat(40),
    workAuthor: { actor: "actor:agent-1", actorKind: "ai" },
    evaluation: {
      scores: {
        goal: { v: 4 },
        time: { v: 3 },
        unblocks: { v: 4 },
        ease: { v: 3 },
        confidence: { v: 4 },
        agent: { v: 5 },
      },
      rankScore: 4,
      movesCount: 1,
    },
    artifacts: {
      validation: {
        id: "val-1",
        seq: 4,
        verdict: "pass",
        passGrade: true,
        allRowsNa: false,
        author: "actor:validator",
        createdAt: "2026-12-24T00:00:00Z",
      },
    },
    missing: [],
    readinessDigest: "b".repeat(64),
    ...overrides,
  };
}

describe("normalizeWorkItemIds", () => {
  it("merges and deduplicates workItemId and workItemIds preserving order", () => {
    expect(
      normalizeWorkItemIds({
        workItemId: " task.0001 ",
        workItemIds: ["task.0002", "task.0001", "bug.0003", "  "],
      })
    ).toEqual(["task.0001", "task.0002", "bug.0003"]);
  });
});

describe("evaluateWorkGateReceipt", () => {
  const expected = {
    expectedNodeId: "11111111-1111-4111-8111-111111111111",
    expectedWorkItemId: "task.1234",
    expectedPrUrl: "https://github.com/Cogni-DAO/Creative/pull/42/",
    expectedHeadSha: "A".repeat(40),
  };

  it("passes a matching ok receipt (case-insensitive PR URL and SHA)", () => {
    expect(
      evaluateWorkGateReceipt({ receipt: makeReceipt(), ...expected })
    ).toBeNull();
  });

  it("rejects mismatched nodeId, workItemId, prUrl, and headSha", () => {
    expect(
      evaluateWorkGateReceipt({
        receipt: makeReceipt({
          nodeId: "22222222-2222-4222-8222-222222222222",
        }),
        ...expected,
      })?.errorCode
    ).toBe("work_gate_receipt_mismatch");
    expect(
      evaluateWorkGateReceipt({
        receipt: makeReceipt({ workItemId: "task.9999" }),
        ...expected,
      })?.errorCode
    ).toBe("work_gate_receipt_mismatch");
    expect(
      evaluateWorkGateReceipt({
        receipt: makeReceipt({
          prUrl: "https://github.com/cogni-dao/creative/pull/99",
        }),
        ...expected,
      })?.errorCode
    ).toBe("work_gate_receipt_mismatch");
    expect(
      evaluateWorkGateReceipt({
        receipt: makeReceipt({ headSha: "c".repeat(40) }),
        ...expected,
      })?.errorCode
    ).toBe("work_gate_receipt_mismatch");
  });

  it("fails closed when expectedNodeId is empty", () => {
    expect(
      evaluateWorkGateReceipt({
        receipt: makeReceipt({ nodeId: "" }),
        expectedNodeId: "",
        expectedWorkItemId: "task.1234",
        expectedPrUrl: "https://github.com/Cogni-DAO/Creative/pull/42/",
        expectedHeadSha: "A".repeat(40),
      })?.errorCode
    ).toBe("work_gate_receipt_mismatch");
  });

  it("rejects unmet receipt with missing details", () => {
    const r = evaluateWorkGateReceipt({
      receipt: makeReceipt({
        ok: false,
        missing: [{ code: "validation_missing", detail: "missing validation" }],
      }),
      ...expected,
    });
    expect(r).toEqual(
      expect.objectContaining({
        status: 422,
        errorCode: "work_gate_unmet",
        details: expect.objectContaining({
          workItemId: "task.1234",
          missing: [
            { code: "validation_missing", detail: "missing validation" },
          ],
        }),
      })
    );
  });
});

describe("evaluateCandidateReleaseGate", () => {
  it("skips when policy disables candidate release check", () => {
    expect(
      evaluateCandidateReleaseGate({
        receipts: [makeReceipt()],
        requireCandidateRelease: false,
        isOperatorSelf: false,
        candidateReleaseServed: false,
      })
    ).toEqual({ checked: "skipped_policy", rejection: null });
  });

  it("marks operator self as unsupported_operator_self without blocking", () => {
    expect(
      evaluateCandidateReleaseGate({
        receipts: [makeReceipt()],
        requireCandidateRelease: true,
        isOperatorSelf: true,
        candidateReleaseServed: false,
      })
    ).toEqual({ checked: "unsupported_operator_self", rejection: null });
  });

  it("skips when every expected receipt has validation.allRowsNa === true, not on partial receipts", () => {
    const naReceipt = makeReceipt({
      artifacts: {
        validation: {
          id: "val-na",
          seq: 4,
          verdict: "pass",
          passGrade: true,
          allRowsNa: true,
          author: "actor:validator",
          createdAt: "2026-12-24T00:00:00Z",
        },
      },
    });
    expect(
      evaluateCandidateReleaseGate({
        receipts: [naReceipt],
        expectedReceiptCount: 1,
        requireCandidateRelease: true,
        isOperatorSelf: false,
        candidateReleaseServed: false,
      })
    ).toEqual({ checked: "skipped_all_na", rejection: null });

    expect(
      evaluateCandidateReleaseGate({
        receipts: [naReceipt],
        expectedReceiptCount: 2,
        requireCandidateRelease: true,
        isOperatorSelf: false,
        candidateReleaseServed: false,
      }).checked
    ).toBe("missing");
  });

  it("passes when served is true and rejects with 422 when missing", () => {
    expect(
      evaluateCandidateReleaseGate({
        receipts: [makeReceipt()],
        requireCandidateRelease: true,
        isOperatorSelf: false,
        candidateReleaseServed: true,
      })
    ).toEqual({ checked: "served", rejection: null });

    const missing = evaluateCandidateReleaseGate({
      receipts: [makeReceipt()],
      requireCandidateRelease: true,
      isOperatorSelf: false,
      candidateReleaseServed: false,
    });
    expect(missing.checked).toBe("missing");
    expect(missing.rejection?.status).toBe(422);
    expect(missing.rejection?.errorCode).toBe("candidate_release_missing");
  });
});
