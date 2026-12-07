// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/candidate-main-guard`
 * Purpose: The pure decisions behind CANDIDATE_CONTAINS_MAIN (bug.5684). candidate-a is ONE shared lane per
 *   node; a head that does not contain the node repo's default-branch head silently rolls merged behavior
 *   back for every user of the lane. The release writer asks `candidateMainScope` whether the POST is
 *   guarded at all, and `decideCandidateMain` what to do with the compare it then made.
 * Scope: Pure. No IO, no clock. The writer (`record-node-release.server.ts`) does the reads and the refusal.
 * Invariants:
 *   - ONLY_CANDIDATE_NODE_LANES: only `env=candidate-a` is guarded. Test envs (`testEnv`, per-dev lanes) and
 *     explicit database resets are exempt, and so is a same-sha re-POST of the workload's current desired sha on the lane (the
 *     documented self-heal after `lease_lost`). Preview and production are never guarded here: preview takes
 *     merge bursts and production must be able to roll back.
 *   - STRICT_RULE: admitted only when the head contains the default-branch head (`behindBy === 0`).
 *     `behind` and `diverged` are both refused; there is no "main as of CI" or "contains what is deployed" rule.
 *   - NODE_OWNED_OPT_OUT: `deployment.candidate.allow_behind_main` is read by the writer at the DEFAULT-BRANCH
 *     head, never at the release sha, so a stale head cannot waive the rule for itself. This function only
 *     receives the resolved boolean.
 * Side-effects: none
 * Links: _facades/deploy/record-node-release.server.ts, ports/deploy-plane.port.ts (`DefaultBranchCompare`),
 *   https://cognidao.org/work/items/bug.5684
 * @public
 */

import type { DefaultBranchCompare } from "@/ports";

export type CandidateMainExemption =
  | "exempt_test_env"
  | "exempt_reset"
  | "exempt_same_sha";

export type CandidateMainScope =
  | { readonly guarded: true }
  /** Not a candidate-a node lane: the guard does not apply and nothing is logged. */
  | { readonly guarded: false; readonly outcome: "out_of_scope" }
  | { readonly guarded: false; readonly outcome: CandidateMainExemption };

/**
 * Whether this POST is subject to the guard (the writer must compare only when `guarded`). `desiredSameSha`
 * is true when this workload's running desired row on the lane already carries `sourceSha` (desired, not
 * necessarily serving).
 */
export function candidateMainScope(input: {
  readonly env: string;
  readonly testEnv: boolean;
  readonly databaseReset: boolean;
  readonly desiredSameSha: boolean;
}): CandidateMainScope {
  if (input.env !== "candidate-a")
    return { guarded: false, outcome: "out_of_scope" };
  if (input.testEnv) return { guarded: false, outcome: "exempt_test_env" };
  if (input.databaseReset) return { guarded: false, outcome: "exempt_reset" };
  if (input.desiredSameSha)
    return { guarded: false, outcome: "exempt_same_sha" };
  return { guarded: true };
}

export type CandidateMainDecision =
  | {
      readonly outcome: "admitted" | "opted_out";
      readonly defaultBranch: string;
      readonly mainSha: string;
      readonly behindBy: number;
      readonly aheadBy: number;
    }
  | { readonly outcome: "head_not_comparable" }
  | {
      readonly outcome: "refused";
      readonly defaultBranch: string;
      readonly mainSha: string;
      readonly behindBy: number;
      readonly aheadBy: number;
    };

/**
 * The verdict for a guarded POST. `optedOut` is the node's own `allow_behind_main` read at the default-branch
 * head (false when absent or unreadable: an unreadable spec enforces). A head the compare could not reach is
 * `head_not_comparable`, never admitted.
 */
export function decideCandidateMain(input: {
  readonly compare: DefaultBranchCompare;
  readonly optedOut: boolean;
}): CandidateMainDecision {
  const { compare } = input;
  if (compare.kind === "head_not_found")
    return { outcome: "head_not_comparable" };
  const facts = {
    defaultBranch: compare.defaultBranch,
    mainSha: compare.mainSha,
    behindBy: compare.behindBy,
    aheadBy: compare.aheadBy,
  };
  if (compare.behindBy === 0) return { outcome: "admitted", ...facts };
  return input.optedOut
    ? { outcome: "opted_out", ...facts }
    : { outcome: "refused", ...facts };
}
