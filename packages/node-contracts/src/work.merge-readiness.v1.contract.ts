// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/node-contracts/work.merge-readiness.v1`
 * Purpose: Wire contract for work-item and artifact merge-readiness receipts matching `node-template` PR #559.
 * Scope: Pure Zod schemas and inferred TypeScript types. Does not perform IO or evaluate readiness rules.
 * Invariants:
 *   - CONTRACTS_ARE_TRUTH: producer (`node-template` or operator in-process evaluator) and consumer
 *     (`POST /api/v1/vcs/merge`) validate receipts against one exact wire schema.
 *   - EXACT_SHA_AND_PR_BINDING: receipts bind `workItemId`, `prUrl`, and 40-hex `headSha`,
 *     summarized by a 64-hex SHA-256 `readinessDigest` over canonical sorted-key JSON.
 * Side-effects: none
 * Links: nodes/operator/app/src/app/api/v1/vcs/merge/route.ts,
 *   nodes/operator/app/src/adapters/server/vcs/http-work-merge-readiness.ts
 * @public
 */

/**
 * CD10 SEAM (bounded, 2026-12-24):
 *   Owner: operator platform / merge-gate lane (`task.5549`).
 *   Expiry: 2027-01-31.
 *   Closing proof: `nodes/operator/app` bumps `@cogni/work-items` to the published release
 *     exporting `./merge-readiness`, and these schemas are replaced with re-exports from
 *     `@cogni/work-items/merge-readiness`.
 */

import { parsePullRequestUrl } from "@cogni/work-items";
import { z } from "zod";

export const MERGE_READINESS_CONTRACT_VERSION =
  "work.merge-readiness.v1" as const;

const GIT_SHA_40 = /^[0-9a-f]{40}$/i;

export const MergeReadinessArtifactRefSchema = z.object({
  id: z.string(),
  seq: z.number().int(),
  verdict: z.string(),
  subject: z.string().optional(),
  passGrade: z.boolean().optional(),
  allRowsNa: z.boolean().optional(),
  author: z.string(),
  runId: z.string().optional(),
  runKind: z.string().optional(),
  createdAt: z.string(),
  inheritedFromItemId: z.string().optional(),
});

export const MergeReadinessMissingSchema = z.object({
  code: z.string(),
  detail: z.string(),
});

export const MergeReadinessWorkAuthorSchema = z.object({
  actor: z.string(),
  actorKind: z.string().optional(),
  runId: z.string().optional(),
  runKind: z.string().optional(),
});

export const MergeReadinessReceiptSchema = z.object({
  contractVersion: z.literal(MERGE_READINESS_CONTRACT_VERSION),
  ok: z.boolean(),
  nodeId: z.string(),
  workItemId: z.string(),
  workItemRevision: z.number().int(),
  status: z.string(),
  prUrl: z.string(),
  headSha: z.string(),
  workAuthor: MergeReadinessWorkAuthorSchema.nullable(),
  evaluation: z.object({
    scores: z.record(z.string(), z.unknown()).nullable(),
    rankScore: z.number().nullable(),
    movesCount: z.number().int().nonnegative(),
  }),
  artifacts: z.object({
    triage: MergeReadinessArtifactRefSchema.optional(),
    design_review: MergeReadinessArtifactRefSchema.optional(),
    implementation_review: MergeReadinessArtifactRefSchema.optional(),
    validation: MergeReadinessArtifactRefSchema.optional(),
  }),
  missing: z.array(MergeReadinessMissingSchema),
  readinessDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

export const MergeReadinessQuerySchema = z.object({
  prUrl: z
    .string()
    .trim()
    .transform((value) => value.replace(/\/+$/, ""))
    .refine((value) => parsePullRequestUrl(value) !== undefined, {
      message:
        "prUrl must be a valid https://github.com/<owner>/<repo>/pull/<number> URL",
    }),
  headSha: z
    .string()
    .trim()
    .regex(GIT_SHA_40, "headSha must be a 40-hex commit SHA")
    .transform((value) => value.toLowerCase()),
});

export type MergeReadinessArtifactRef = z.infer<
  typeof MergeReadinessArtifactRefSchema
>;
export type MergeReadinessMissing = z.infer<typeof MergeReadinessMissingSchema>;
export type MergeReadinessWorkAuthor = z.infer<
  typeof MergeReadinessWorkAuthorSchema
>;
export type MergeReadinessReceipt = z.infer<typeof MergeReadinessReceiptSchema>;
export type MergeReadinessQuery = z.infer<typeof MergeReadinessQuerySchema>;
