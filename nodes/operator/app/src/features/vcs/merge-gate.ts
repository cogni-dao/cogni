// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/vcs/merge-gate`
 * Purpose: Pure decision logic for the operator-executed PR merge — the pre-merge
 *   CI/state gate and the failure classifier. No IO; the route composes these with
 *   auth, env, and the VcsCapability.
 * Scope: Two total functions over `CiStatusResult` / a GitHub status. Unit-testable
 *   without a container or GitHub.
 * Invariants:
 *   - BRANCH_PROTECTION_IS_AUTHORITY: this gate is fast-fail UX. GitHub branch
 *     protection independently rejects a non-green merge (405) — the real backstop.
 *   - REQUIRED_CHECKS_ARE_GITHUB_DEFINED: `ci.allGreen` reflects GitHub's OWN
 *     required-status-check set for the PR's base branch (read from branch
 *     protection by GitHubVcsAdapter), not an operator-invented list. Green ⇔
 *     every required context is satisfied; an unprotected branch (no required
 *     checks) is NOT green. There is no bespoke greenness rule here.
 *   - STATUS_NOT_SUBSTRING: failures are classified on the surfaced GitHub HTTP
 *     status, never a message substring.
 * Side-effects: none (pure)
 * Links: nodes/operator/app/src/app/api/v1/vcs/merge/route.ts
 * @public
 */

import type { CiStatusResult } from "@cogni/ai-tools";
import type { MergeReadinessReceipt } from "@cogni/node-contracts";

/** A merge refusal: the HTTP status to return, a stable code, and a human message. */
export interface MergeGateRejection {
  readonly status: number;
  readonly errorCode: string;
  readonly error: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

function normalizePrUrl(url: string): string {
  const match = url
    .trim()
    .match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/i);
  if (match?.[1] && match[2] && match[3]) {
    return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}/pull/${match[3]}`;
  }
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/** Merge + deduplicate `workItemId` and `workItemIds`, preserving first-seen order. */
export function normalizeWorkItemIds(input: {
  readonly workItemId?: string | undefined;
  readonly workItemIds?: readonly string[] | undefined;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const id = raw?.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  add(input.workItemId);
  for (const id of input.workItemIds ?? []) add(id);
  return out;
}

/**
 * Validate a `work.merge-readiness.v1` receipt against the PR being merged.
 * Checks node binding (when non-empty), work-item id, normalized PR URL,
 * lowercased head SHA, and `receipt.ok`.
 */
export function evaluateWorkGateReceipt(input: {
  readonly receipt: MergeReadinessReceipt;
  readonly expectedNodeId: string;
  readonly expectedWorkItemId: string;
  readonly expectedPrUrl: string;
  readonly expectedHeadSha: string;
}): MergeGateRejection | null {
  const { receipt } = input;
  if (!input.expectedNodeId) {
    return {
      status: 422,
      errorCode: "work_gate_receipt_mismatch",
      error: "expectedNodeId is required to validate readiness receipt",
      details: { workItemId: input.expectedWorkItemId },
    };
  }
  if (receipt.nodeId !== input.expectedNodeId) {
    return {
      status: 422,
      errorCode: "work_gate_receipt_mismatch",
      error: `readiness receipt nodeId '${receipt.nodeId}' does not match '${input.expectedNodeId}'`,
      details: { workItemId: input.expectedWorkItemId },
    };
  }
  if (receipt.workItemId !== input.expectedWorkItemId) {
    return {
      status: 422,
      errorCode: "work_gate_receipt_mismatch",
      error: `readiness receipt workItemId '${receipt.workItemId}' does not match '${input.expectedWorkItemId}'`,
      details: { workItemId: input.expectedWorkItemId },
    };
  }
  if (normalizePrUrl(receipt.prUrl) !== normalizePrUrl(input.expectedPrUrl)) {
    return {
      status: 422,
      errorCode: "work_gate_receipt_mismatch",
      error: `readiness receipt prUrl '${receipt.prUrl}' does not match '${input.expectedPrUrl}'`,
      details: { workItemId: input.expectedWorkItemId },
    };
  }
  if (receipt.headSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
    return {
      status: 422,
      errorCode: "work_gate_receipt_mismatch",
      error: `readiness receipt headSha '${receipt.headSha}' does not match '${input.expectedHeadSha}'`,
      details: { workItemId: input.expectedWorkItemId },
    };
  }
  if (!receipt.ok) {
    const reasons = receipt.missing.map((m) => m.code).join(", ");
    return {
      status: 422,
      errorCode: "work_gate_unmet",
      error: reasons
        ? `work item ${input.expectedWorkItemId} is not merge-ready: ${reasons}`
        : `work item ${input.expectedWorkItemId} is not merge-ready`,
      details: {
        workItemId: input.expectedWorkItemId,
        missing: receipt.missing,
      },
    };
  }
  return null;
}

export type CandidateReleaseCheckStatus =
  | "skipped_policy"
  | "skipped_all_na"
  | "unsupported_operator_self"
  | "served"
  | "missing";

/**
 * Pure decision helper for whether a PR must prove a served `candidate-a` release.
 * Only applies to sovereign nodes when policy requires it and at least one receipt
 * is NOT `allRowsNa`.
 */
export function evaluateCandidateReleaseGate(input: {
  readonly receipts: readonly MergeReadinessReceipt[];
  readonly expectedReceiptCount?: number | undefined;
  readonly requireCandidateRelease: boolean;
  readonly isOperatorSelf: boolean;
  readonly candidateReleaseServed: boolean | undefined;
}): {
  readonly checked: CandidateReleaseCheckStatus;
  readonly rejection: MergeGateRejection | null;
} {
  if (!input.requireCandidateRelease) {
    return { checked: "skipped_policy", rejection: null };
  }
  if (input.isOperatorSelf) {
    return { checked: "unsupported_operator_self", rejection: null };
  }
  const expectedCount = input.expectedReceiptCount ?? input.receipts.length;
  const allNa =
    input.receipts.length > 0 &&
    input.receipts.length === expectedCount &&
    input.receipts.every((r) => r.artifacts.validation?.allRowsNa === true);
  if (allNa) {
    return { checked: "skipped_all_na", rejection: null };
  }
  if (input.candidateReleaseServed) {
    return { checked: "served", rejection: null };
  }
  return {
    checked: "missing",
    rejection: {
      status: 422,
      errorCode: "candidate_release_missing",
      error:
        "no served candidate-a release found for this PR head SHA; flight to candidate-a before merging",
    },
  };
}

/**
 * Pre-merge gate over a PR's CI/state. Returns `null` when the PR is mergeable,
 * or the first failing reason. Order: base → draft → green → mergeable.
 */
export function evaluateMergeGate(
  ci: CiStatusResult
): MergeGateRejection | null {
  if (ci.baseBranch !== "main") {
    return {
      status: 422,
      errorCode: "wrong_base",
      error: `PR base is '${ci.baseBranch}', expected 'main'`,
    };
  }
  if (ci.draft) {
    return { status: 422, errorCode: "pr_draft", error: "PR is a draft" };
  }
  if (!ci.allGreen || ci.pending) {
    return {
      status: 422,
      errorCode: "not_green",
      error: "required checks are not all green",
    };
  }
  if (ci.mergeable === false) {
    return {
      status: 422,
      errorCode: "pr_not_mergeable",
      error: "PR is not mergeable (conflicts)",
    };
  }
  if (ci.mergeable === null) {
    return {
      status: 422,
      errorCode: "pr_not_mergeable",
      error: "mergeability is still computing, retry",
    };
  }
  return null;
}

/**
 * Classify a failed `mergePr()` by the surfaced GitHub HTTP status.
 * 405 → GitHub refused (not mergeable / branch protection / already merged/closed);
 * 409 → PR head modified mid-merge (retry); anything else → opaque merge failure.
 */
export function classifyMergeFailure(
  status: number | undefined,
  message: string
): MergeGateRejection {
  if (status === 405) {
    return {
      status: 409,
      errorCode: "merge_rejected",
      error:
        message ||
        "GitHub refused the merge (not mergeable, branch protection, or already merged)",
    };
  }
  if (status === 409) {
    return {
      status: 409,
      errorCode: "head_modified",
      error: message || "PR head was modified during merge; retry",
    };
  }
  return {
    status: 502,
    errorCode: "merge_failed",
    error: message || "merge failed",
  };
}
