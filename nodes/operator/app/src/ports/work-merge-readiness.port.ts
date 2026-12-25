// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@ports/work-merge-readiness`
 * Purpose: Ports for the work-item & artifact merge gate — reading readiness receipts
 *   (in-process for operator self, EdDSA-signed HTTP for sovereign nodes), checking
 *   whether a sovereign node release served `candidate-a`, and persisting append-only
 *   `vcs_merge_receipts`.
 * Scope: Interfaces and result types only. Zero I/O.
 * Invariants:
 *   - TYPED_FAILURES: every non-200 outcome is discriminated (`invalid_input`,
 *     `not_authorized`, `not_found`, `unavailable`, `invalid_response`) so the route
 *     maps strict vs advisory cleanly.
 *   - NO_TOKEN_IN_PORT: signing stays inside the adapter.
 * Side-effects: none
 * Links: packages/node-contracts/src/work.merge-readiness.v1.contract.ts,
 *   nodes/operator/app/src/app/api/v1/vcs/merge/route.ts
 * @public
 */

import type { MergeReadinessReceipt } from "@cogni/node-contracts";

export interface CheckWorkMergeReadinessInput {
  readonly nodeId: string;
  readonly workItemId: string;
  readonly prUrl: string;
  readonly headSha: string;
}

export type WorkMergeReadinessResult =
  | {
      readonly ok: true;
      readonly receipt: MergeReadinessReceipt;
      readonly workAuthorDegraded?: true | undefined;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_input"
        | "not_authorized"
        | "not_found"
        | "unavailable"
        | "invalid_response";
      readonly status?: number | undefined;
      readonly errorCode?: string | undefined;
      readonly message: string;
    };

export interface WorkMergeReadinessPort {
  check(input: CheckWorkMergeReadinessInput): Promise<WorkMergeReadinessResult>;
}

export interface NewVcsMergeReceipt {
  readonly nodeId: string;
  readonly repoOwner: string;
  readonly repoName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly mergeSha: string | null;
  readonly enqueued: boolean;
  readonly mergeMethod: string;
  readonly mergeActorPrincipalId: string;
  readonly authzPath: string;
  readonly policyMode: string;
  readonly gateOutcome: string;
  readonly workItemIds: readonly string[];
  readonly workAuthors: readonly Record<string, unknown>[];
  readonly readinessDigests: readonly string[];
  readonly readinessSnapshots: readonly Record<string, unknown>[];
  readonly candidateReleaseChecked: string;
  readonly waived: boolean;
  readonly waiverReason: string | null;
}

export interface VcsMergeReceiptStore {
  insert(row: NewVcsMergeReceipt): Promise<{ readonly id: string }>;
}

export interface CandidateReleaseServedPort {
  hasServedCandidateRelease(
    nodeId: string,
    sourceSha: string
  ): Promise<boolean>;
}
