// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/node-contracts/work.merge-readiness.v1`
 * Purpose: Wire contract for work-item and artifact merge-readiness receipts.
 * Scope: Pure Zod schemas and inferred TypeScript types. Does not perform IO or evaluate readiness rules.
 * Invariants:
 *   - CONTRACTS_ARE_TRUTH: producer (node or operator in-process evaluator) and consumer
 *     (POST /api/v1/vcs/merge) validate receipts against one schema.
 *   - EXACT_SHA_AND_PR_BINDING: receipts bind `workItemId`, `prUrl`, and 40-hex `headSha`,
 *     summarized by a 64-hex SHA-256 `readinessDigest`.
 * Side-effects: none
 * Links: nodes/operator/app/src/app/api/v1/vcs/merge/route.ts,
 *   nodes/operator/app/src/adapters/server/vcs/http-work-merge-readiness.ts
 * @public
 */

// CD10 SEAM (2026-12-24): once `node-template` publishes the next `@cogni-dao/work-items`
// release exporting `./merge-readiness`, swap these definitions to re-export/import directly
// from `@cogni-dao/work-items/merge-readiness`.

import { z } from "zod";

export const MERGE_READINESS_CONTRACT_VERSION =
  "work.merge-readiness.v1" as const;

const hexSha40Schema = z.string().regex(/^[0-9a-fA-F]{40}$/);
const hexDigest64Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const MergeReadinessArtifactRefSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  kind: z.string().min(1),
  outcome: z.string().min(1).optional(),
  grade: z.string().min(1).optional(),
  prUrl: z.string().url().optional(),
  headSha: hexSha40Schema.optional(),
  allRowsNa: z.boolean().optional(),
  author: z.string().min(1).optional(),
  createdAt: z.string().min(1).optional(),
});

export const MergeReadinessMissingSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  artifactKind: z.string().min(1).optional(),
});

export const MergeReadinessWorkAuthorSchema = z.object({
  author: z.string().min(1),
  source: z.enum(["history", "artifact", "item", "unknown"]).optional(),
});

export const MergeReadinessReceiptSchema = z.object({
  contract: z
    .literal(MERGE_READINESS_CONTRACT_VERSION)
    .default(MERGE_READINESS_CONTRACT_VERSION),
  ok: z.boolean(),
  nodeId: z.string().min(1),
  workItemId: z.string().min(1),
  workItemStatus: z.string().min(1).optional(),
  workItemType: z.string().min(1).optional(),
  workItemRevision: z.number().int().nonnegative().optional(),
  prUrl: z.string().url(),
  prRole: z.enum(["primary", "secondary"]).optional(),
  headSha: hexSha40Schema,
  readinessDigest: hexDigest64Schema,
  missing: z.array(MergeReadinessMissingSchema),
  artifacts: z.object({
    triage: MergeReadinessArtifactRefSchema.nullable().optional(),
    designReview: MergeReadinessArtifactRefSchema.nullable().optional(),
    implementationReview: MergeReadinessArtifactRefSchema.nullable().optional(),
    validation: MergeReadinessArtifactRefSchema.nullable().optional(),
  }),
  workAuthors: z.array(MergeReadinessWorkAuthorSchema).default([]),
  evaluatedAt: z.string().min(1).optional(),
});

export const MergeReadinessQuerySchema = z.object({
  prUrl: z.string().url(),
  headSha: hexSha40Schema,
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
