// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/vcs/local-work-merge-readiness`
 * Purpose: In-process `work.merge-readiness.v1` evaluator for the operator's own
 *   work items (and `GET /api/v1/work/items/[id]/merge-readiness`).
 * Scope: Reads operator's Doltgres work items, insert-only artifact store, optional
 *   history, and optional knowledge store (for shared parent `specRefs` merged check).
 * Invariants:
 *   - DETERMINISTIC_DIGEST: SHA-256 over canonical receipt contents (excludes volatile
 *     `evaluatedAt`) so repeated reads at identical item/artifact state match exactly.
 *   - LATEST_BY_SEQ: selects the highest `seq` artifact per kind (never timestamp order).
 *   - STRICT_HEAD_AND_PR_BINDING: review and validation subjects must match normalized
 *     `prUrl` and lowercased 40-hex `headSha`; validation must have `seq > review.seq`.
 * Side-effects: IO (Doltgres reads via injected ports)
 * Links: packages/node-contracts/src/work.merge-readiness.v1.contract.ts,
 *   nodes/operator/app/src/ports/work-merge-readiness.port.ts
 * @internal
 */

// CD10 SEAM (2026-12-24): once `node-template` publishes the next `@cogni-dao/work-items`
// release exporting `./merge-readiness`, replace `evaluateLocalWorkMergeReadiness` with
// the shared package evaluator.

import { createHash } from "node:crypto";
import {
  MERGE_READINESS_CONTRACT_VERSION,
  type MergeReadinessArtifactRef,
  type MergeReadinessMissing,
  type MergeReadinessReceipt,
  type MergeReadinessWorkAuthor,
} from "@cogni/node-contracts";
import {
  isPassGrade,
  parseArtifactSubject,
  parsePullRequestUrl,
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

const SECONDARY_ALLOWED_STATUSES = new Set([
  "needs_implement",
  "needs_implementation_review",
  "needs_validation",
  "needs_merge",
  "needs_closeout",
]);

/** Canonical lowercase GitHub PR URL (`https://github.com/owner/repo/pull/N`), or trimmed lowercased fallback. */
export function normalizePrUrlForReadiness(url: string): string {
  const parsed = parsePullRequestUrl(url.trim());
  if (parsed) {
    return `https://github.com/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}/pull/${parsed.number}`;
  }
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function highestSeq(
  artifacts: readonly WorkItemArtifact[]
): WorkItemArtifact | undefined {
  let best: WorkItemArtifact | undefined;
  for (const a of artifacts) {
    if (!best || a.seq > best.seq) best = a;
  }
  return best;
}

function extractSpecRefId(specRef: string): string {
  const trimmed = specRef.trim();
  const match = trimmed.match(/\/knowledge\/([^/?#]+)/i);
  if (match?.[1]) return match[1];
  return trimmed;
}

function toArtifactRef(
  artifact: WorkItemArtifact | undefined
): MergeReadinessArtifactRef | null {
  if (!artifact) return null;
  const parsedSubject = parseArtifactSubject(artifact.subject);
  const allRowsNa =
    artifact.kind === "validation" &&
    Array.isArray(artifact.rows) &&
    artifact.rows.length > 0
      ? artifact.rows.every((row) => row.overall === "⚪ N/A")
      : undefined;
  const grade =
    artifact.kind === "validation"
      ? isPassGrade(artifact.rows, artifact.verdict)
        ? "pass"
        : "fail"
      : undefined;
  return {
    id: artifact.id,
    seq: artifact.seq,
    kind: artifact.kind,
    outcome: artifact.verdict,
    ...(grade !== undefined ? { grade } : {}),
    ...(parsedSubject?.form === "pr"
      ? {
          prUrl: normalizePrUrlForReadiness(parsedSubject.url),
          headSha: parsedSubject.head.toLowerCase(),
        }
      : {}),
    ...(allRowsNa !== undefined ? { allRowsNa } : {}),
    author: artifact.author,
    createdAt: artifact.createdAt,
  };
}

export interface EvaluateLocalReadinessInput {
  readonly nodeId: string;
  readonly item: WorkItem;
  readonly artifacts: readonly WorkItemArtifact[];
  readonly prUrl: string;
  readonly headSha: string;
  readonly parentDesignApproved?: boolean | undefined;
  readonly mergedSpecRefFound?: boolean | undefined;
  readonly workAuthors?: readonly MergeReadinessWorkAuthor[] | undefined;
  readonly evaluatedAt?: string | undefined;
}

/**
 * Pure local merge-readiness evaluator matching `work.merge-readiness.v1`.
 */
export function evaluateLocalWorkMergeReadiness(
  input: EvaluateLocalReadinessInput
): MergeReadinessReceipt {
  const normalizedPrUrl = normalizePrUrlForReadiness(input.prUrl);
  const normalizedHeadSha = input.headSha.trim().toLowerCase();
  const missing: MergeReadinessMissing[] = [];

  // 1. PR role & status check.
  const primaryMatches =
    typeof input.item.pr === "string" &&
    normalizePrUrlForReadiness(input.item.pr) === normalizedPrUrl;
  const secondaryMatches =
    !primaryMatches &&
    input.item.externalRefs.some(
      (ref) =>
        typeof ref.url === "string" &&
        normalizePrUrlForReadiness(ref.url) === normalizedPrUrl
    );
  const prRole: "primary" | "secondary" | undefined = primaryMatches
    ? "primary"
    : secondaryMatches
      ? "secondary"
      : undefined;

  if (!prRole) {
    missing.push({
      code: "pr_not_linked_to_item",
      message: `PR ${normalizedPrUrl} is neither item.pr nor in item.externalRefs`,
    });
  } else if (prRole === "primary" && input.item.status !== "needs_merge") {
    missing.push({
      code: "status_not_needs_merge",
      message: `primary PR requires status 'needs_merge', got '${input.item.status}'`,
    });
  } else if (
    prRole === "secondary" &&
    !SECONDARY_ALLOWED_STATUSES.has(input.item.status)
  ) {
    missing.push({
      code: "status_invalid_for_secondary_pr",
      message: `secondary PR requires non-terminal status at or after 'needs_implement', got '${input.item.status}'`,
    });
  }

  // 2. Triage, scores, goal label, and moves/note.
  const triage = highestSeq(input.artifacts.filter((a) => a.kind === "triage"));
  if (!triage) {
    missing.push({
      code: "triage_missing",
      message: "missing triage artifact",
      artifactKind: "triage",
    });
  }
  const hasAllSixScores = TRIAGE_SCORE_AXES.every((axis) => {
    const score = input.item.scores?.[axis];
    return typeof score?.v === "number" && score.v > 0;
  });
  if (!hasAllSixScores) {
    missing.push({
      code: "scores_incomplete",
      message: "all 6 triage score axes must be present and nonzero",
    });
  }
  const hasGoalLabel = input.item.labels.some((label) =>
    label.startsWith("goal:")
  );
  if (!hasGoalLabel) {
    missing.push({
      code: "goal_label_missing",
      message: "item must carry a 'goal:' label",
    });
  }
  const hasMovesOrNote =
    (input.item.moves?.length ?? 0) > 0 ||
    Boolean(triage?.note && triage.note.trim().length > 0);
  if (!hasMovesOrNote) {
    missing.push({
      code: "moves_or_note_missing",
      message: "item must declare moves or carry a non-empty triage note",
    });
  }

  // 3. Design review (or parent shared-design + merged specRef, or legacy `implement` triage).
  const designReview = highestSeq(
    input.artifacts.filter((a) => a.kind === "design_review")
  );
  const hasOwnDesignApproval = designReview?.verdict === "approve";
  const hasLegacyImplementTriage = triage?.verdict === "implement";
  const hasSharedParentDesign =
    Boolean(input.item.parentId) &&
    input.parentDesignApproved === true &&
    input.mergedSpecRefFound === true;
  if (
    !hasOwnDesignApproval &&
    !hasLegacyImplementTriage &&
    !hasSharedParentDesign
  ) {
    missing.push({
      code: "design_review_missing",
      message:
        "missing approved design_review (or approved parent shared design with merged specRef, or legacy implement triage)",
      artifactKind: "design_review",
    });
  }

  // 4. Implementation review on this PR URL at exact headSha.
  const prReviews = input.artifacts.filter((a) => {
    if (a.kind !== "implementation_review") return false;
    const subject = parseArtifactSubject(a.subject);
    return (
      subject?.form === "pr" &&
      normalizePrUrlForReadiness(subject.url) === normalizedPrUrl
    );
  });
  const implReview = highestSeq(prReviews);
  const implReviewSubject = implReview
    ? parseArtifactSubject(implReview.subject)
    : undefined;
  if (!implReview) {
    missing.push({
      code: "implementation_review_missing",
      message: `missing implementation_review for ${normalizedPrUrl}`,
      artifactKind: "implementation_review",
    });
  } else {
    if (implReview.verdict !== "approve") {
      missing.push({
        code: "implementation_review_not_approved",
        message: `latest implementation_review verdict is '${implReview.verdict}', expected 'approve'`,
        artifactKind: "implementation_review",
      });
    }
    if (
      implReviewSubject?.form !== "pr" ||
      implReviewSubject.head.toLowerCase() !== normalizedHeadSha
    ) {
      missing.push({
        code: "implementation_review_sha_mismatch",
        message: `latest implementation_review head does not match ${normalizedHeadSha}`,
        artifactKind: "implementation_review",
      });
    }
  }

  // 5. Validation on this PR URL, PASS-grade, at exact headSha, with seq > review.seq.
  const prValidations = input.artifacts.filter((a) => {
    if (a.kind !== "validation") return false;
    const subject = parseArtifactSubject(a.subject);
    return (
      subject?.form === "pr" &&
      normalizePrUrlForReadiness(subject.url) === normalizedPrUrl
    );
  });
  const validation = highestSeq(prValidations);
  const validationSubject = validation
    ? parseArtifactSubject(validation.subject)
    : undefined;
  if (!validation) {
    missing.push({
      code: "validation_missing",
      message: `missing validation artifact for ${normalizedPrUrl}`,
      artifactKind: "validation",
    });
  } else {
    if (!isPassGrade(validation.rows, validation.verdict)) {
      missing.push({
        code: "validation_not_pass_grade",
        message: "latest validation artifact is not PASS-grade",
        artifactKind: "validation",
      });
    }
    if (
      validationSubject?.form !== "pr" ||
      validationSubject.head.toLowerCase() !== normalizedHeadSha
    ) {
      missing.push({
        code: "validation_sha_mismatch",
        message: `latest validation head does not match ${normalizedHeadSha}`,
        artifactKind: "validation",
      });
    }
    if (implReview && validation.seq <= implReview.seq) {
      missing.push({
        code: "validation_precedes_review",
        message:
          "latest validation must be recorded after implementation_review",
        artifactKind: "validation",
      });
    }
  }

  const ok = missing.length === 0;
  const artifactsPayload = {
    triage: toArtifactRef(triage),
    designReview: toArtifactRef(designReview),
    implementationReview: toArtifactRef(implReview),
    validation: toArtifactRef(validation),
  };

  const digestInput = JSON.stringify({
    contract: MERGE_READINESS_CONTRACT_VERSION,
    ok,
    nodeId: input.nodeId,
    workItemId: input.item.id,
    workItemStatus: input.item.status,
    workItemType: input.item.type,
    workItemRevision: input.item.revision,
    prUrl: normalizedPrUrl,
    prRole: prRole ?? null,
    headSha: normalizedHeadSha,
    missing,
    artifacts: artifactsPayload,
  });
  const readinessDigest = createHash("sha256")
    .update(digestInput)
    .digest("hex");

  return {
    contract: MERGE_READINESS_CONTRACT_VERSION,
    ok,
    nodeId: input.nodeId,
    workItemId: input.item.id,
    workItemStatus: input.item.status,
    workItemType: input.item.type,
    workItemRevision: input.item.revision,
    prUrl: normalizedPrUrl,
    ...(prRole ? { prRole } : {}),
    headSha: normalizedHeadSha,
    readinessDigest,
    missing,
    artifacts: artifactsPayload,
    workAuthors: [...(input.workAuthors ?? [])],
    ...(input.evaluatedAt ? { evaluatedAt: input.evaluatedAt } : {}),
  };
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
      const items = deps.getItems();
      const artifactStore = deps.getArtifacts();
      if (!items || !artifactStore) {
        return {
          ok: false,
          reason: "unavailable",
          message: "operator work-item or artifact store is not configured",
        };
      }

      try {
        const item = await items.get(toWorkItemId(input.workItemId));
        if (!item) {
          return {
            ok: false,
            reason: "not_found",
            status: 404,
            message: `work item ${input.workItemId} not found`,
          };
        }

        const artifacts = await artifactStore.list(item.id);

        let parentDesignApproved: boolean | undefined;
        let mergedSpecRefFound: boolean | undefined;
        if (item.parentId) {
          const ownDesign = highestSeq(
            artifacts.filter((a) => a.kind === "design_review")
          );
          if (ownDesign?.verdict !== "approve") {
            const parentArtifacts = await artifactStore.list(item.parentId);
            const parentDesign = highestSeq(
              parentArtifacts.filter((a) => a.kind === "design_review")
            );
            parentDesignApproved = parentDesign?.verdict === "approve";
            const knowledge = deps.getKnowledge?.();
            if (parentDesignApproved && knowledge && item.specRefs.length > 0) {
              for (const ref of item.specRefs) {
                const entry = await knowledge.getKnowledge(
                  extractSpecRefId(ref)
                );
                if (entry) {
                  mergedSpecRefFound = true;
                  break;
                }
              }
            }
          }
        }

        const workAuthors: MergeReadinessWorkAuthor[] = [];
        const seenAuthors = new Set<string>();
        if (typeof items.history === "function") {
          try {
            const entries = await items.history(item.id);
            for (const entry of entries) {
              if (entry.actor && !seenAuthors.has(entry.actor)) {
                seenAuthors.add(entry.actor);
                workAuthors.push({ author: entry.actor, source: "history" });
              }
            }
          } catch {
            // Best-effort provenance only; never block readiness on history read failure.
          }
        }
        if (workAuthors.length === 0) {
          for (const artifact of artifacts) {
            if (artifact.author && !seenAuthors.has(artifact.author)) {
              seenAuthors.add(artifact.author);
              workAuthors.push({ author: artifact.author, source: "artifact" });
            }
          }
        }

        const receipt = evaluateLocalWorkMergeReadiness({
          nodeId: deps.nodeId,
          item,
          artifacts,
          prUrl: input.prUrl,
          headSha: input.headSha,
          parentDesignApproved,
          mergedSpecRefFound,
          workAuthors,
          evaluatedAt: new Date().toISOString(),
        });

        return { ok: true, receipt };
      } catch (error) {
        if ((error as Error)?.name === "DoltgresNotConfiguredError") {
          return {
            ok: false,
            reason: "unavailable",
            message: "work-item Doltgres backend is not configured",
          };
        }
        return {
          ok: false,
          reason: "unavailable",
          message: "failed to evaluate local work-item merge readiness",
        };
      }
    },
  };
}
