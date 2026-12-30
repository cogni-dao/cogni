// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/knowledge.contributions.v1.contract`
 * Purpose: HTTP request/response contract for the external-agent knowledge contribution flow.
 *   Mounted per-node at /api/v1/knowledge/contributions on every knowledge-capable node.
 * Scope: Zod schemas and types for the wire format. Does not contain business logic.
 * Invariants:
 *   - Contract remains stable; breaking changes require new version
 *   - All consumers use z.infer types
 *   - Server stamps branch edits with source_ref='contribution:<id>:<seq>'
 *   - confidencePct is optional (1-95) on insert/update edits; an agent's new row is capped at 30;
 *     an update that omits it keeps the stored value (see knowledge-confidence-policy)
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-confidence-guide, https://node-template.cognidao.org/knowledge/expertise-hosted-once, https://node-template.cognidao.org/knowledge/knowledge-branch-design, https://node-template.cognidao.org/knowledge/knowledge-data-plane
 * @internal
 */

import { TocCitationParityReportSchema } from "@cogni-dao/knowledge-store/contracts";
import {
  ContributionCitationDiffEntrySchema,
  ContributionCommitRecordSchema,
  ContributionDiffEntrySchema,
  ContributionMergePreviewSchema,
  ContributionMessageSchema,
  ContributionRecordSchema,
  KnowledgeContributionEditSchema,
  WrittenRowConfidenceSchema,
} from "@cogni-dao/knowledge-store/contribution-schemas";
import { z } from "zod";

export { ContributionMessageSchema };

export const ContributionsCreateRequestSchema = z.object({
  message: ContributionMessageSchema,
  edits: z.array(KnowledgeContributionEditSchema).min(1).max(50).optional(),
  idempotencyKey: z.string().min(8).max(64).optional(),
});
export type ContributionsCreateRequest = z.infer<
  typeof ContributionsCreateRequestSchema
>;

export const ContributionAppendCommitRequestSchema = z.object({
  message: ContributionMessageSchema,
  edits: z.array(KnowledgeContributionEditSchema).min(1).max(50),
});
export type ContributionAppendCommitRequest = z.infer<
  typeof ContributionAppendCommitRequestSchema
>;

/** The hub guide that says how to choose confidencePct. */
export const CONFIDENCE_GUIDE_ID = "knowledge-confidence-guide";

/**
 * The one hosted copy of the guide. Nodes link to it and never serve their own
 * (expertise-hosted-once), so the hint is the same URL on every node.
 */
export const CONFIDENCE_GUIDE_URL = `https://node-template.cognidao.org/knowledge/${CONFIDENCE_GUIDE_ID}`;

/**
 * Carried by the 2xx response of a contribution create or commit: the guide to
 * follow and the confidence each written row actually stored, so the writer can
 * check the value against the guide.
 */
export const ConfidenceGuideHintSchema = z.object({
  id: z.literal(CONFIDENCE_GUIDE_ID),
  url: z.string(),
  rows: z.array(WrittenRowConfidenceSchema),
});
export type ConfidenceGuideHint = z.infer<typeof ConfidenceGuideHintSchema>;

export function confidenceGuideHint(
  rows: ConfidenceGuideHint["rows"] | undefined
): ConfidenceGuideHint {
  return {
    id: CONFIDENCE_GUIDE_ID,
    url: CONFIDENCE_GUIDE_URL,
    rows: rows ?? [],
  };
}

export const ContributionCreateResponseSchema = ContributionRecordSchema.extend(
  { confidenceGuide: ConfidenceGuideHintSchema }
);
export type ContributionCreateResponse = z.infer<
  typeof ContributionCreateResponseSchema
>;

export const ContributionAppendCommitResponseSchema =
  ContributionCommitRecordSchema.extend({
    confidenceGuide: ConfidenceGuideHintSchema,
  });
export type ContributionAppendCommitResponse = z.infer<
  typeof ContributionAppendCommitResponseSchema
>;

export const ContributionsListQuerySchema = z.object({
  state: z.enum(["open", "merged", "closed", "all"]).optional().default("open"),
  principalId: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional().default(20),
});
export type ContributionsListQuery = z.infer<
  typeof ContributionsListQuerySchema
>;

export const ContributionMergeRequestSchema = z.object({});
export type ContributionMergeRequest = z.infer<
  typeof ContributionMergeRequestSchema
>;

export const ContributionCloseRequestSchema = z.object({
  reason: z.string().min(1).max(512),
});
export type ContributionCloseRequest = z.infer<
  typeof ContributionCloseRequestSchema
>;

export type ContributionRecord = z.infer<typeof ContributionRecordSchema>;

export type ContributionCommitRecord = z.infer<
  typeof ContributionCommitRecordSchema
>;

export type ContributionDiffEntry = z.infer<typeof ContributionDiffEntrySchema>;
export type ContributionCitationDiffEntry = z.infer<
  typeof ContributionCitationDiffEntrySchema
>;

export const ContributionsListResponseSchema = z.object({
  contributions: z.array(ContributionRecordSchema),
});
export type ContributionsListResponse = z.infer<
  typeof ContributionsListResponseSchema
>;

export const ContributionDiffResponseSchema = z.object({
  contributionId: z.string(),
  branch: z.string(),
  entries: z.array(ContributionDiffEntrySchema),
  /** Each changed citation edge with its citing side's label and tone (bug.0011). */
  citations: z.array(ContributionCitationDiffEntrySchema),
  /** Bounded same-hub Markdown ToC-to-citations parity report for the diff. */
  parity: TocCitationParityReportSchema.optional(),
});
export type ContributionDiffResponse = z.infer<
  typeof ContributionDiffResponseSchema
>;

export const ContributionCommitsResponseSchema = z.object({
  contributionId: z.string(),
  commits: z.array(ContributionCommitRecordSchema),
});
export type ContributionCommitsResponse = z.infer<
  typeof ContributionCommitsResponseSchema
>;

export const ContributionMergeResponseSchema = z.object({
  contributionId: z.string(),
  commitHash: z.string(),
});
export type ContributionMergeResponse = z.infer<
  typeof ContributionMergeResponseSchema
>;

export const ContributionMergeCheckRequestSchema = z.strictObject({});
export const ContributionMergeCheckResponseSchema =
  ContributionMergePreviewSchema;
export type ContributionMergeCheckResponse = z.infer<
  typeof ContributionMergeCheckResponseSchema
>;
