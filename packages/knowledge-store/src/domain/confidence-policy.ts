// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store/domain/confidence-policy`
 * Purpose: Central confidence policy for knowledge writes and recomputes.
 * Scope: Pure domain policy. Does not perform I/O or own persistence.
 * Invariants:
 *   - CONFIDENCE_IS_POLICY: application writes initialize confidence explicitly.
 *   - DB_DEFAULT_IS_GUARDRAIL: database defaults are not normal write semantics.
 *   - DERIVED_INIT_THEN_RECOMPUTE: derived rows init to min-of-cited when a basis
 *     is supplied, else a conservative baseline; never NULL, never throws.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-recall-path
 * @public
 */

import type { CitationType, NewKnowledge, SourceType } from "./schemas.js";

export const CONFIDENCE_POLICY_VERSION = "confidence-policy.v1.baseline";

export const BASELINE_CONFIDENCE_BY_SOURCE: Readonly<
  Record<Exclude<SourceType, "derived">, number>
> = {
  agent: 30,
  analysis_signal: 40,
  external: 50,
  human: 70,
};

const SUPPORT_BUMP = 10;
const SUPPORT_CAP = 50;
const CONTRADICT_PENALTY = 15;
const AGENT_PRINCIPAL_CAP = 30;
const MIN_CONFIDENCE = 0;
const MAX_CONFIDENCE = 100;

// Derived rows (e.g. the goal-loop's system-sourced hypotheses/outcomes) are
// created before their evidence chain exists — citations + the judge recompute
// confidence post-hoc. So derived initializes to a conservative baseline and is
// recomputed as evidence accrues; it computes min-of-cited only when a cited
// basis is actually supplied at write time. Matches the pre-policy base.
const DERIVED_BASELINE = 40;

export interface ConfidenceCitationBasis {
  readonly citationType: CitationType | string;
  readonly citedConfidencePct?: number | null;
}

export interface InitializeConfidenceContext {
  readonly principalKind?: "agent" | "user";
  readonly citations?: readonly ConfidenceCitationBasis[];
}

export interface ConfidenceDecision {
  readonly confidencePct: number;
  readonly policyVersion: string;
  readonly basis: string;
}

export class ConfidencePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfidencePolicyError";
  }
}

export function explainConfidence(decision: ConfidenceDecision): string {
  return `${decision.policyVersion}:${decision.basis}:${decision.confidencePct}`;
}

export function initializeConfidence(
  entry: Pick<NewKnowledge, "confidencePct" | "sourceType">,
  context: InitializeConfidenceContext = {}
): ConfidenceDecision {
  const explicit = explicitConfidence(entry.confidencePct);
  const raw =
    explicit ??
    (entry.sourceType === "derived"
      ? derivedConfidence(context.citations ?? [])
      : BASELINE_CONFIDENCE_BY_SOURCE[entry.sourceType]);

  return decision(
    applyPrincipalCap(raw, context),
    basisFor(entry, explicit, context.citations ?? [])
  );
}

/**
 * Entry types whose confidence is NOT moved by citations. A DAO `goal` is a
 * human commitment, not a claim agents can prove or erode by citing it.
 */
export const CONFIDENCE_EXEMPT_ENTRY_TYPES: readonly string[] = ["goal"];

/** True when citation-driven recompute must leave this row's confidence alone. */
export function isConfidenceExempt(
  entryType: string | null | undefined
): boolean {
  return CONFIDENCE_EXEMPT_ENTRY_TYPES.includes(entryType ?? "");
}

export function recomputeConfidence(
  entry: Pick<NewKnowledge, "sourceType">,
  citations: readonly ConfidenceCitationBasis[]
): ConfidenceDecision {
  const initial =
    entry.sourceType === "derived"
      ? DERIVED_BASELINE
      : BASELINE_CONFIDENCE_BY_SOURCE[entry.sourceType];

  let supportCount = 0;
  let contradictCount = 0;
  for (const c of citations) {
    if (isSupporting(c.citationType)) supportCount++;
    else if (isContradicting(c.citationType)) contradictCount++;
  }

  const supportBump = Math.min(SUPPORT_CAP, SUPPORT_BUMP * supportCount);
  const penalty = CONTRADICT_PENALTY * contradictCount;
  return decision(
    clampConfidence(initial + supportBump - penalty),
    `recompute:${entry.sourceType}:support=${supportCount}:contradict=${contradictCount}`
  );
}

export function assertWritableConfidence(
  value: unknown
): asserts value is number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < MIN_CONFIDENCE ||
    value > MAX_CONFIDENCE
  ) {
    throw new ConfidencePolicyError(
      "confidencePct must be an integer from 0 to 100"
    );
  }
}

export function clampConfidence(value: number): number {
  return Math.max(MIN_CONFIDENCE, Math.min(MAX_CONFIDENCE, value));
}

function explicitConfidence(value: number | null | undefined): number | null {
  if (value == null) return null;
  assertWritableConfidence(value);
  return value;
}

function hasCitedBasis(citations: readonly ConfidenceCitationBasis[]): boolean {
  return citations.some((c) => c.citedConfidencePct != null);
}

function derivedConfidence(
  citations: readonly ConfidenceCitationBasis[]
): number {
  // Compute min-of-cited when a basis is supplied; otherwise fall back to the
  // conservative derived baseline (recomputed once the evidence chain exists).
  const cited = citations
    .map((c) => c.citedConfidencePct)
    .filter((v): v is number => v != null);
  if (cited.length === 0) return DERIVED_BASELINE;
  for (const v of cited) assertWritableConfidence(v);
  return Math.min(...cited);
}

function applyPrincipalCap(
  value: number,
  context: InitializeConfidenceContext
): number {
  return context.principalKind === "agent"
    ? Math.min(value, AGENT_PRINCIPAL_CAP)
    : value;
}

function basisFor(
  entry: Pick<NewKnowledge, "confidencePct" | "sourceType">,
  explicit: number | null,
  citations: readonly ConfidenceCitationBasis[]
): string {
  if (explicit != null) return `explicit:${entry.sourceType}`;
  if (entry.sourceType === "derived") {
    return hasCitedBasis(citations)
      ? "derived:min-cited-confidence"
      : "derived:baseline";
  }
  return `baseline:${entry.sourceType}`;
}

function decision(confidencePct: number, basis: string): ConfidenceDecision {
  return {
    confidencePct: clampConfidence(confidencePct),
    policyVersion: CONFIDENCE_POLICY_VERSION,
    basis,
  };
}

function isSupporting(citationType: string): boolean {
  return (
    citationType === "supports" ||
    citationType === "validates" ||
    citationType === "evidence_for" ||
    citationType === "extends"
  );
}

function isContradicting(citationType: string): boolean {
  return citationType === "contradicts" || citationType === "invalidates";
}

/** The most an `update` may raise a row above the value it has on `main`. */
export const MAX_CONTRIBUTION_RAISE = 20;
/** Contribution edits may state a value from 1 to this ceiling; 100 is never set. */
export const MIN_CONTRIBUTION_CONFIDENCE = 1;
export const MAX_CONTRIBUTION_CONFIDENCE = 95;

export interface ContributionConfidenceInput {
  readonly op: "insert" | "update";
  /** The caller's optional `confidencePct`. */
  readonly requested: number | undefined;
  /** The entry type the written row ends with. */
  readonly entryType: string;
  readonly principalKind: "agent" | "user";
  /** Update only: the value the row holds on the branch now. */
  readonly stored?: number | null;
  /** Update only: the row's value on `main`, or null when it is not on `main`. */
  readonly onMain?: number | null;
}

export interface ContributionConfidenceResult {
  readonly confidencePct: number;
  /** Set only when the caller's value was not stored as sent. */
  readonly requestedPct?: number;
}

/**
 * Deterministic guards for a contribution `insert` or `update` (task.0296).
 * No heuristic: whether the value fits the guide is the writer's call.
 *
 * - A value outside 1 to 95 throws `ConfidencePolicyError`.
 * - `hypothesis` and `goal` rows ignore the field: their value comes from EDO
 *   outcomes or stays a human commitment.
 * - A row that is new to `main` (an insert, or an update of a row still only on
 *   the branch) follows the initialize rule, so the agent cap holds and repeated
 *   updates inside one inbox cannot lift it.
 * - An `update` of a row on `main` that omits the field keeps the stored value
 *   (bug.0119); one that sends it stores at most `MAX_CONTRIBUTION_RAISE` above
 *   the value on `main` and may lower it freely.
 */
export function resolveContributionConfidence(
  input: ContributionConfidenceInput
): ContributionConfidenceResult {
  const { requested } = input;
  if (requested !== undefined) {
    if (
      !Number.isInteger(requested) ||
      requested < MIN_CONTRIBUTION_CONFIDENCE ||
      requested > MAX_CONTRIBUTION_CONFIDENCE
    ) {
      throw new ConfidencePolicyError(
        `confidencePct must be an integer from ${MIN_CONTRIBUTION_CONFIDENCE} to ${MAX_CONTRIBUTION_CONFIDENCE}`
      );
    }
  }
  const context = { principalKind: input.principalKind };
  const fresh = (explicit: number | undefined) =>
    initializeConfidence(
      { sourceType: "external", confidencePct: explicit },
      context
    ).confidencePct;
  const reported = (stored: number, wanted: number | undefined) =>
    wanted !== undefined && wanted !== stored
      ? { confidencePct: stored, requestedPct: wanted }
      : { confidencePct: stored };

  if (isConfidenceExempt(input.entryType) || input.entryType === "hypothesis") {
    const stored =
      input.op === "update" && input.stored != null
        ? input.stored
        : fresh(undefined);
    return reported(stored, requested);
  }
  if (input.op === "insert") {
    return reported(fresh(requested), requested);
  }
  if (input.onMain == null) {
    // New to main: the new-row rule holds. An omitted value keeps what the
    // branch row already has.
    const stored =
      requested === undefined && input.stored != null
        ? input.stored
        : fresh(requested);
    return reported(stored, requested);
  }
  if (requested === undefined) {
    return { confidencePct: input.stored ?? input.onMain };
  }
  const ceiling = Math.min(
    MAX_CONTRIBUTION_CONFIDENCE,
    input.onMain + MAX_CONTRIBUTION_RAISE
  );
  return reported(Math.min(requested, ceiling), requested);
}
