// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/vcs/local-work-merge-readiness`
 * Purpose: In-process `work.merge-readiness.v1` evaluator matching `node-template` PR #559 byte-for-byte.
 * Scope: Evaluates operator Doltgres work items, insert-only artifacts (with `latest()` + bounded backward
 *   `refs()`/`get()` pagination), bounded `historyPage()` work-author lookup, and bounded `knowledge:<id>`
 *   shared-design lookup. Does not mutate any store.
 * Invariants:
 *   - CONTRACT_PARITY: emits the exact `work.merge-readiness.v1` receipt shape and canonical sorted-key
 *     SHA-256 `readinessDigest` as `node-template` PR #559 (`d18ac80b`).
 *   - FAIL_CLOSED_PAGINATION: silent 50-row truncation of artifacts returns `503 artifacts_truncated`;
 *     history cap/stall/missing degrades `workAuthor` to `null` with `workAuthorDegraded: true`.
 *   - NO_DESIGN_OVERRIDE: an explicit direct `design_review` with `verdict !== "approve"` is never
 *     overridden by parent approval or legacy `triage.verdict === "implement"`.
 * Side-effects: IO (Doltgres reads via injected ports)
 * Links: packages/node-contracts/src/work.merge-readiness.v1.contract.ts,
 *   nodes/operator/app/src/ports/work-merge-readiness.port.ts
 * @internal
 */

/**
 * CD10 SEAM (bounded, 2026-12-24):
 *   Owner: operator platform / merge-gate lane (`task.5549`).
 *   Expiry: 2027-01-31.
 *   Closing proof: `nodes/operator/app` bumps `@cogni/work-items` to the published release
 *     exporting `./merge-readiness`, and `evaluateLocalWorkMergeReadiness` /
 *     `createLocalWorkMergeReadiness` delegate directly to `@cogni/work-items/merge-readiness`.
 */

import { createHash } from "node:crypto";
import {
  MERGE_READINESS_CONTRACT_VERSION,
  type MergeReadinessArtifactRef,
  type MergeReadinessMissing,
  MergeReadinessQuerySchema,
  type MergeReadinessReceipt,
  type MergeReadinessWorkAuthor,
} from "@cogni/node-contracts";
import {
  ARTIFACTS_LIST_MAX,
  type ArtifactKind,
  CITE_ID_PATTERN,
  HISTORY_READ_ROWS,
  type HistoryEntry,
  isLegacyStatus,
  isPassGrade,
  parseArtifactSubject,
  parsePullRequestUrl,
  rankScore,
  statusRank,
  TRIAGE_SCORE_AXES,
  toWorkItemId,
  type WorkItem,
  type WorkItemArtifact,
  type WorkItemArtifactStore,
  type WorkItemsContentPort,
} from "@cogni/work-items";
import type {
  CheckWorkMergeReadinessInput,
  WorkMergeReadinessPort,
  WorkMergeReadinessResult,
} from "@/ports";

export const MAX_ARTIFACT_REF_PAGES = 10;
export const MAX_SPEC_REF_LOOKUPS = 16;
export const MAX_HISTORY_PAGES = 10;

const ALL_NA_OVERALL = "⚪ N/A";
const SPEC_REF_PREFIX = "knowledge:";
const WORK_ITEM_ID_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/i;

function isSafeWorkItemId(id: string): boolean {
  return WORK_ITEM_ID_PATTERN.test(id) && !id.includes("..");
}

/** Matches `@cogni/work-items/spec-refs` `parseSpecRef` (not yet exported in `0.15.0`). */
export function parseSpecRef(ref: string): string | null {
  if (!ref.startsWith(SPEC_REF_PREFIX)) return null;
  const id = ref.slice(SPEC_REF_PREFIX.length);
  return CITE_ID_PATTERN.test(id) ? id : null;
}

/** Recursive sorted-key JSON serialization matching `node-template` PR #559. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalizeJson(entry))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const entries: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalizeJson(entry)}`);
  }
  return `{${entries.join(",")}}`;
}

/** Deterministic SHA-256 hex digest over a receipt payload excluding `readinessDigest`. */
export function computeReadinessDigest(
  payloadWithoutDigest: Omit<MergeReadinessReceipt, "readinessDigest">
): string {
  return createHash("sha256")
    .update(canonicalizeJson(payloadWithoutDigest))
    .digest("hex");
}

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Canonical comparison helper for GitHub PR URLs. */
export function prUrlsMatch(left: string, right: string): boolean {
  const normLeft = normalizePrUrl(left);
  const normRight = normalizePrUrl(right);
  const parsedLeft = parsePullRequestUrl(normLeft);
  const parsedRight = parsePullRequestUrl(normRight);
  if (parsedLeft && parsedRight) {
    return (
      parsedLeft.owner.toLowerCase() === parsedRight.owner.toLowerCase() &&
      parsedLeft.repo.toLowerCase() === parsedRight.repo.toLowerCase() &&
      parsedLeft.number === parsedRight.number
    );
  }
  return normLeft === normRight;
}

function latestArtifactOfKind(
  artifacts: readonly WorkItemArtifact[],
  kind: ArtifactKind,
  itemId: string,
  predicate?: (artifact: WorkItemArtifact) => boolean
): WorkItemArtifact | undefined {
  let best: WorkItemArtifact | undefined;
  for (const artifact of artifacts) {
    if (artifact.kind !== kind || artifact.itemId !== itemId) continue;
    if (predicate && !predicate(artifact)) continue;
    if (!best || artifact.seq > best.seq) best = artifact;
  }
  return best;
}

function toArtifactRef(
  artifact: WorkItemArtifact,
  extra?: {
    readonly passGrade?: boolean | undefined;
    readonly allRowsNa?: boolean | undefined;
    readonly inheritedFromItemId?: string | undefined;
  }
): MergeReadinessArtifactRef {
  const ext = artifact as WorkItemArtifact & {
    readonly runId?: string | undefined;
    readonly runKind?: string | undefined;
  };
  return {
    id: artifact.id,
    seq: artifact.seq,
    verdict: artifact.verdict,
    subject: artifact.subject,
    ...(extra?.passGrade !== undefined ? { passGrade: extra.passGrade } : {}),
    ...(extra?.allRowsNa !== undefined ? { allRowsNa: extra.allRowsNa } : {}),
    author: artifact.author,
    ...(ext.runId !== undefined ? { runId: ext.runId } : {}),
    ...(ext.runKind !== undefined ? { runKind: ext.runKind } : {}),
    createdAt: artifact.createdAt,
    ...(extra?.inheritedFromItemId !== undefined
      ? { inheritedFromItemId: extra.inheritedFromItemId }
      : {}),
  };
}

export interface EvaluateLocalReadinessInput {
  readonly nodeId: string;
  readonly item: WorkItem;
  readonly artifacts: readonly WorkItemArtifact[];
  readonly prUrl: string;
  readonly headSha: string;
  readonly workAuthor?: MergeReadinessWorkAuthor | null | undefined;
  readonly sharedDesign?:
    | {
        readonly specAtomExistsOnMain: boolean;
        readonly parentArtifacts?: readonly WorkItemArtifact[] | undefined;
      }
    | undefined;
}

/**
 * Pure local merge-readiness evaluator matching `node-template` PR #559 (`d18ac80b`).
 */
export function evaluateLocalWorkMergeReadiness(
  input: EvaluateLocalReadinessInput
): MergeReadinessReceipt {
  const { item, artifacts } = input;
  const prUrl = normalizePrUrl(input.prUrl);
  const headSha = input.headSha.trim().toLowerCase();
  const missing: MergeReadinessMissing[] = [];

  // 1. PR pairing (primary `item.pr` or secondary `github/pr` in `externalRefs`).
  const isPrimaryPr =
    typeof item.pr === "string" && prUrlsMatch(item.pr, prUrl);
  const isSecondaryPr =
    !isPrimaryPr &&
    (item.externalRefs ?? []).some(
      (ref) =>
        ref.system.toLowerCase() === "github" &&
        ref.kind.toLowerCase() === "pr" &&
        typeof ref.url === "string" &&
        prUrlsMatch(ref.url, prUrl)
    );
  if (!isPrimaryPr && !isSecondaryPr) {
    missing.push({
      code: "pr_not_linked",
      detail: `PR ${prUrl} is not linked as item.pr or a github/pr entry in item.externalRefs`,
    });
  }

  // 2. Status check (only when PR is linked as primary or secondary).
  if (isSecondaryPr) {
    const rank = statusRank(item.status);
    const ready =
      !isLegacyStatus(item.status) &&
      item.status !== "done" &&
      item.status !== "cancelled" &&
      rank >= statusRank("needs_implement");
    if (!ready) {
      missing.push({
        code: "status_not_ready",
        detail: `secondary PR requires status needs_implement or later before done/cancelled (got ${item.status})`,
      });
    }
  } else if (isPrimaryPr && item.status !== "needs_merge") {
    missing.push({
      code: "status_not_ready",
      detail: `primary PR requires status needs_merge (got ${item.status})`,
    });
  }

  // 3. Triage check: latest triage on `work:<item.id>`, 6 nonzero axes, `goal:` label, moves or note.
  const triage = latestArtifactOfKind(artifacts, "triage", item.id);
  const triageSubject = triage
    ? parseArtifactSubject(triage.subject)
    : undefined;
  const triageOnItem =
    triage !== undefined &&
    triageSubject?.form === "work" &&
    triageSubject.itemId === item.id;
  if (!triageOnItem) {
    missing.push({
      code: "triage_missing",
      detail: `no triage artifact recorded for work:${item.id}`,
    });
  }

  const missingAxes = TRIAGE_SCORE_AXES.filter(
    (axis) => !((item.scores?.[axis]?.v ?? 0) > 0)
  );
  if (missingAxes.length > 0) {
    missing.push({
      code: "scores_incomplete",
      detail: `missing nonzero triage score axes: ${missingAxes.join(", ")}`,
    });
  }

  const hasGoalLabel = (item.labels ?? []).some((label) =>
    label.startsWith("goal:")
  );
  if (!hasGoalLabel) {
    missing.push({
      code: "goal_label_missing",
      detail: "item requires a goal: label",
    });
  }

  const movesCount = item.moves?.length ?? 0;
  const triageNote = triageOnItem ? triage.note?.trim() : undefined;
  if (movesCount === 0 && !triageNote) {
    missing.push({
      code: "moves_or_gap_missing",
      detail:
        "item requires declared moves or a measurement-gap note on the triage artifact",
    });
  }

  // 4. Design check (legacy `triage.verdict === "implement"` is grandfathered ONLY when no explicit
  //    direct `design_review` rejects it; explicit `request_changes` is NEVER overridden).
  const isLegacyImplement = triageOnItem && triage.verdict === "implement";
  const directDesignReview = latestArtifactOfKind(
    artifacts,
    "design_review",
    item.id
  );
  let resolvedDesignReviewRef: MergeReadinessArtifactRef | undefined =
    directDesignReview ? toArtifactRef(directDesignReview) : undefined;

  if (directDesignReview && directDesignReview.verdict !== "approve") {
    missing.push({
      code: "design_review_missing",
      detail: `latest design_review verdict is ${directDesignReview.verdict}`,
    });
  } else if (!isLegacyImplement) {
    const hasDesignLink = (item.specRefs ?? []).some(
      (ref) => parseSpecRef(ref) !== null
    );
    if (!hasDesignLink) {
      missing.push({
        code: "design_link_missing",
        detail:
          "item specRefs must include at least one knowledge:<id> design link",
      });
    }

    if (directDesignReview?.verdict === "approve") {
      // Direct approval satisfies design_review requirement.
    } else if (
      !directDesignReview &&
      item.parentId &&
      input.sharedDesign?.specAtomExistsOnMain
    ) {
      const parentDesignReview = latestArtifactOfKind(
        input.sharedDesign.parentArtifacts ?? [],
        "design_review",
        item.parentId
      );
      if (parentDesignReview?.verdict === "approve") {
        resolvedDesignReviewRef = toArtifactRef(parentDesignReview, {
          inheritedFromItemId: item.parentId,
        });
      } else {
        missing.push({
          code: "design_review_missing",
          detail: parentDesignReview
            ? `parent ${item.parentId} latest design_review verdict is ${parentDesignReview.verdict}`
            : `no approving design_review found on item or parent ${item.parentId}`,
        });
      }
    } else {
      missing.push({
        code: "design_review_missing",
        detail:
          "no approving design_review artifact recorded for this item or eligible parent design",
      });
    }
  }

  // 5. Implementation review check (latest on matching PR URL).
  const matchesThisPr = (artifact: WorkItemArtifact): boolean => {
    const subject = parseArtifactSubject(artifact.subject);
    return subject?.form === "pr" && prUrlsMatch(subject.url, prUrl);
  };
  const implReview = latestArtifactOfKind(
    artifacts,
    "implementation_review",
    item.id,
    matchesThisPr
  );
  if (!implReview) {
    missing.push({
      code: "implementation_review_missing",
      detail: `no implementation_review artifact recorded for ${prUrl}`,
    });
  } else if (implReview.verdict !== "approve") {
    missing.push({
      code: "implementation_review_not_approved",
      detail: `latest implementation_review verdict for ${prUrl} is ${implReview.verdict}`,
    });
  } else {
    const subject = parseArtifactSubject(implReview.subject);
    const reviewedHead =
      subject?.form === "pr" ? subject.head.toLowerCase() : undefined;
    if (reviewedHead !== headSha) {
      missing.push({
        code: "implementation_review_stale_sha",
        detail: `implementation_review judged ${reviewedHead ?? "unknown"}, expected ${headSha}`,
      });
    }
  }

  // 6. Validation check (latest on matching PR URL).
  const validation = latestArtifactOfKind(
    artifacts,
    "validation",
    item.id,
    matchesThisPr
  );
  const passGrade = validation
    ? isPassGrade(validation.rows, validation.verdict)
    : undefined;
  const allRowsNa = validation
    ? (validation.rows?.length ?? 0) > 0 &&
      (validation.rows ?? []).every((row) => row.overall === ALL_NA_OVERALL)
    : undefined;
  if (!validation) {
    missing.push({
      code: "validation_missing",
      detail: `no validation artifact recorded for ${prUrl}`,
    });
  } else {
    if (!passGrade) {
      missing.push({
        code: "validation_not_pass_grade",
        detail: `latest validation verdict (${validation.verdict}) and rows are not PASS-grade`,
      });
    }
    const subject = parseArtifactSubject(validation.subject);
    const validatedHead =
      subject?.form === "pr" ? subject.head.toLowerCase() : undefined;
    if (validatedHead !== headSha) {
      missing.push({
        code: "validation_stale_sha",
        detail: `validation judged ${validatedHead ?? "unknown"}, expected ${headSha}`,
      });
    }
    if (
      implReview &&
      implReview.verdict === "approve" &&
      validation.seq <= implReview.seq
    ) {
      missing.push({
        code: "validation_predates_review",
        detail: `validation seq ${validation.seq} must be greater than approving implementation_review seq ${implReview.seq}`,
      });
    }
  }

  const itemWithOptionalRank = item as WorkItem & {
    readonly rankScore?: number | null | undefined;
  };
  const computedRank =
    itemWithOptionalRank.rankScore != null
      ? itemWithOptionalRank.rankScore
      : (rankScore(item.scores ?? undefined) ?? null);

  const payloadWithoutDigest: Omit<MergeReadinessReceipt, "readinessDigest"> = {
    contractVersion: MERGE_READINESS_CONTRACT_VERSION,
    ok: missing.length === 0,
    nodeId: input.nodeId,
    workItemId: item.id,
    workItemRevision: item.revision,
    status: item.status,
    prUrl,
    headSha,
    workAuthor: input.workAuthor ?? null,
    evaluation: {
      scores: item.scores ? { ...item.scores } : null,
      rankScore: computedRank,
      movesCount,
    },
    artifacts: {
      ...(triage ? { triage: toArtifactRef(triage) } : {}),
      ...(resolvedDesignReviewRef
        ? { design_review: resolvedDesignReviewRef }
        : {}),
      ...(implReview
        ? { implementation_review: toArtifactRef(implReview) }
        : {}),
      ...(validation
        ? { validation: toArtifactRef(validation, { passGrade, allRowsNa }) }
        : {}),
    },
    missing,
  };

  return {
    ...payloadWithoutDigest,
    readinessDigest: computeReadinessDigest(payloadWithoutDigest),
  };
}

function mergeArtifactsById(
  primary: readonly WorkItemArtifact[],
  secondary: readonly WorkItemArtifact[]
): WorkItemArtifact[] {
  const byId = new Map<string, WorkItemArtifact>();
  for (const artifact of primary) byId.set(artifact.id, artifact);
  for (const artifact of secondary) {
    const existing = byId.get(artifact.id);
    if (
      !existing ||
      (existing.rows === undefined && artifact.rows !== undefined)
    ) {
      byId.set(artifact.id, artifact);
    }
  }
  return [...byId.values()];
}

function minSeqOf(artifacts: readonly WorkItemArtifact[]): number | undefined {
  let min: number | undefined;
  for (const artifact of artifacts) {
    if (min === undefined || artifact.seq < min) min = artifact.seq;
  }
  return min;
}

type HistoryEntryWithOptionalMeta = Pick<HistoryEntry, "actor" | "diff"> & {
  readonly actorKind?: string | undefined;
  readonly run?:
    | { readonly id?: string | undefined; readonly kind?: string | undefined }
    | undefined;
};

/**
 * Bounded backward walk over `historyPage()` locating the actor of the latest
 * `needs_implement -> needs_implementation_review` transition.
 */
export async function resolveWorkAuthorFromHistory(
  store: {
    readonly historyPage?: WorkItemsContentPort["historyPage"];
  },
  id: string
): Promise<{
  readonly workAuthor: MergeReadinessWorkAuthor | null;
  readonly degraded: boolean;
}> {
  if (typeof store.historyPage !== "function") {
    return { workAuthor: null, degraded: true };
  }
  const itemId = toWorkItemId(id);
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  try {
    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
      const page = await store.historyPage(
        itemId,
        cursor !== undefined
          ? { cursor, limit: HISTORY_READ_ROWS }
          : { limit: HISTORY_READ_ROWS }
      );
      for (const rawEntry of page.entries) {
        const entry = rawEntry as HistoryEntryWithOptionalMeta;
        const statusDiff = entry.diff.status;
        if (
          statusDiff?.before === "needs_implement" &&
          statusDiff?.after === "needs_implementation_review"
        ) {
          if (!entry.actor) return { workAuthor: null, degraded: false };
          return {
            workAuthor: {
              actor: entry.actor,
              ...(entry.actorKind !== undefined
                ? { actorKind: entry.actorKind }
                : {}),
              ...(entry.run?.id !== undefined ? { runId: entry.run.id } : {}),
              ...(entry.run?.kind !== undefined
                ? { runKind: entry.run.kind }
                : {}),
            },
            degraded: false,
          };
        }
      }
      if (page.nextCursor === null) {
        return { workAuthor: null, degraded: false };
      }
      if (seenCursors.has(page.nextCursor)) {
        return { workAuthor: null, degraded: true };
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return { workAuthor: null, degraded: true };
  } catch {
    return { workAuthor: null, degraded: true };
  }
}

export interface LocalWorkMergeReadinessDeps {
  readonly nodeId: string;
  readonly getItems: () => WorkItemsContentPort | undefined;
  readonly getArtifacts: () => WorkItemArtifactStore | undefined;
  readonly getKnowledge?:
    | (() => { getKnowledge(id: string): Promise<unknown | null> } | undefined)
    | undefined;
}

export function createLocalWorkMergeReadiness(
  deps: LocalWorkMergeReadinessDeps
): WorkMergeReadinessPort {
  return {
    async check(
      input: CheckWorkMergeReadinessInput
    ): Promise<WorkMergeReadinessResult> {
      if (!isSafeWorkItemId(input.workItemId)) {
        return {
          ok: false,
          reason: "invalid_input",
          status: 400,
          errorCode: "invalid_input",
          message: `invalid workItemId '${input.workItemId}'`,
        };
      }
      const parsedQuery = MergeReadinessQuerySchema.safeParse({
        prUrl: input.prUrl,
        headSha: input.headSha,
      });
      if (!parsedQuery.success) {
        return {
          ok: false,
          reason: "invalid_input",
          status: 400,
          errorCode: "invalid_input",
          message:
            parsedQuery.error.issues[0]?.message ?? "invalid prUrl or headSha",
        };
      }

      const items = deps.getItems();
      const artifactStore = deps.getArtifacts();
      if (!items || !artifactStore) {
        return {
          ok: false,
          reason: "unavailable",
          errorCode: "merge_readiness_unavailable",
          message: "operator work-item or artifact store is not configured",
        };
      }

      const prUrl = parsedQuery.data.prUrl;
      const matchesPr = (artifact: WorkItemArtifact): boolean => {
        const subject = parseArtifactSubject(artifact.subject);
        return subject?.form === "pr" && prUrlsMatch(subject.url, prUrl);
      };

      const truncatedResult = (id: string): WorkMergeReadinessResult => ({
        ok: false,
        reason: "unavailable",
        status: 503,
        errorCode: "artifacts_truncated",
        message: `artifacts for ${id} exceeded bounded pagination cap`,
      });

      try {
        const item = await items.get(toWorkItemId(input.workItemId));
        if (!item) {
          return {
            ok: false,
            reason: "not_found",
            status: 404,
            errorCode: "not_found",
            message: `work item ${input.workItemId} not found`,
          };
        }

        const listed = await artifactStore.list(item.id);
        const latestRows =
          typeof artifactStore.latest === "function"
            ? await artifactStore.latest(item.id)
            : [];
        let artifacts = mergeArtifactsById(listed, latestRows);

        if (listed.length >= ARTIFACTS_LIST_MAX) {
          let hasImpl =
            latestArtifactOfKind(
              artifacts,
              "implementation_review",
              item.id,
              matchesPr
            ) !== undefined;
          let hasValidation =
            latestArtifactOfKind(
              artifacts,
              "validation",
              item.id,
              matchesPr
            ) !== undefined;

          if (!hasImpl || !hasValidation) {
            if (
              typeof artifactStore.refs !== "function" ||
              typeof artifactStore.get !== "function"
            ) {
              return truncatedResult(item.id);
            }
            let before = minSeqOf(listed);
            for (
              let pageIndex = 0;
              pageIndex < MAX_ARTIFACT_REF_PAGES;
              pageIndex++
            ) {
              if (before === undefined) return truncatedResult(item.id);
              const page = await artifactStore.refs(item.id, {
                before,
                limit: ARTIFACTS_LIST_MAX,
              });
              for (const ref of page) {
                if (
                  !hasImpl &&
                  ref.kind === "implementation_review" &&
                  ref.itemId === item.id &&
                  matchesPr(ref)
                ) {
                  const full = await artifactStore.get(item.id, ref.id);
                  if (full) {
                    artifacts = mergeArtifactsById(artifacts, [full]);
                    hasImpl = true;
                  }
                }
                if (
                  !hasValidation &&
                  ref.kind === "validation" &&
                  ref.itemId === item.id &&
                  matchesPr(ref)
                ) {
                  const full = await artifactStore.get(item.id, ref.id);
                  if (full) {
                    artifacts = mergeArtifactsById(artifacts, [full]);
                    hasValidation = true;
                  }
                }
                if (hasImpl && hasValidation) break;
              }
              if (hasImpl && hasValidation) break;
              if (page.length < ARTIFACTS_LIST_MAX) break;
              const nextBefore = minSeqOf(page);
              if (nextBefore === undefined || nextBefore >= before) {
                return truncatedResult(item.id);
              }
              if (pageIndex === MAX_ARTIFACT_REF_PAGES - 1) {
                return truncatedResult(item.id);
              }
              before = nextBefore;
            }
          }
        }

        const directDesignReview = latestArtifactOfKind(
          artifacts,
          "design_review",
          item.id
        );
        const triage = latestArtifactOfKind(artifacts, "triage", item.id);
        const triageSubject = triage
          ? parseArtifactSubject(triage.subject)
          : undefined;
        const isLegacyImplement =
          triage !== undefined &&
          triageSubject?.form === "work" &&
          triageSubject.itemId === item.id &&
          triage.verdict === "implement";

        let sharedDesign:
          | {
              readonly specAtomExistsOnMain: boolean;
              readonly parentArtifacts?:
                | readonly WorkItemArtifact[]
                | undefined;
            }
          | undefined;
        const knowledge = deps.getKnowledge?.();
        if (
          !isLegacyImplement &&
          !directDesignReview &&
          item.parentId &&
          knowledge
        ) {
          const atomIds = (item.specRefs ?? [])
            .map((ref) => parseSpecRef(ref))
            .filter((id): id is string => id !== null)
            .slice(0, MAX_SPEC_REF_LOOKUPS);
          let specAtomExistsOnMain = false;
          for (const atomId of atomIds) {
            if ((await knowledge.getKnowledge(atomId)) !== null) {
              specAtomExistsOnMain = true;
              break;
            }
          }
          if (specAtomExistsOnMain) {
            if (typeof artifactStore.latest === "function") {
              const parentArtifacts = await artifactStore.latest(item.parentId);
              sharedDesign = { specAtomExistsOnMain: true, parentArtifacts };
            } else {
              const parentArtifacts = await artifactStore.list(item.parentId);
              if (
                parentArtifacts.length >= ARTIFACTS_LIST_MAX &&
                latestArtifactOfKind(
                  parentArtifacts,
                  "design_review",
                  item.parentId
                ) === undefined
              ) {
                return truncatedResult(item.id);
              }
              sharedDesign = { specAtomExistsOnMain: true, parentArtifacts };
            }
          } else {
            sharedDesign = { specAtomExistsOnMain: false };
          }
        }

        const authorResult = await resolveWorkAuthorFromHistory(items, item.id);

        const receipt = evaluateLocalWorkMergeReadiness({
          nodeId: deps.nodeId,
          item,
          artifacts,
          prUrl,
          headSha: parsedQuery.data.headSha,
          workAuthor: authorResult.workAuthor,
          ...(sharedDesign ? { sharedDesign } : {}),
        });

        return {
          ok: true,
          receipt,
          ...(authorResult.degraded ? { workAuthorDegraded: true } : {}),
        };
      } catch (error) {
        if ((error as Error)?.name === "DoltgresNotConfiguredError") {
          return {
            ok: false,
            reason: "unavailable",
            errorCode: "merge_readiness_unavailable",
            message: "work-item Doltgres backend is not configured",
          };
        }
        return {
          ok: false,
          reason: "unavailable",
          errorCode: "merge_readiness_unavailable",
          message: "failed to evaluate local work-item merge readiness",
        };
      }
    },
  };
}
