// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/db/vcs-merge-receipts`
 * Purpose: Append-only operator-Postgres audit ledger for every PR merge executed via
 *   `POST /api/v1/vcs/merge`, recording the work-item readiness receipts, authors,
 *   policy mode, candidate-a release check, and any owner waiver.
 * Scope: Table definition only. Holds no queries or gate policy.
 * Invariants:
 *   - APPEND_ONLY_HISTORY: rows are inserted once after GitHub accepts a merge or enqueue.
 *   - NO_FK_TO_USERS_OR_NODES: `node_id` and `merge_actor_principal_id` carry no FK so
 *     audit history survives node purge or user deletion (and avoids RLS coupling).
 *   - OPERATOR_LOCAL_NOT_SHARED: lives in operator operational Postgres, never Doltgres.
 * Side-effects: none
 * Links: nodes/operator/app/src/adapters/server/vcs/postgres-vcs-merge-receipts.ts,
 *   nodes/operator/app/src/app/api/v1/vcs/merge/route.ts
 * @public
 */

import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const vcsMergeReceipts = pgTable(
  "vcs_merge_receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** Immutable repo-spec node UUID. Deliberately not a FK so history survives registry purge. */
    nodeId: uuid("node_id").notNull(),
    repoOwner: text("repo_owner").notNull(),
    repoName: text("repo_name").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    /** Nullable when the PR was enqueued into the merge queue instead of merged synchronously. */
    mergeSha: text("merge_sha"),
    enqueued: boolean("enqueued").notNull(),
    mergeMethod: text("merge_method").notNull(),
    /** Authenticated caller principal id. Deliberately NO FK to `users` (RLS-free, survives deletion). */
    mergeActorPrincipalId: text("merge_actor_principal_id").notNull(),
    authzPath: text("authz_path").notNull(),
    policyMode: text("policy_mode").notNull(),
    gateOutcome: text("gate_outcome").notNull(),
    workItemIds: jsonb("work_item_ids").$type<readonly string[]>().notNull(),
    workAuthors: jsonb("work_authors")
      .$type<readonly Record<string, unknown>[]>()
      .notNull(),
    readinessDigests: jsonb("readiness_digests")
      .$type<readonly string[]>()
      .notNull(),
    readinessSnapshots: jsonb("readiness_snapshots")
      .$type<readonly Record<string, unknown>[]>()
      .notNull(),
    candidateReleaseChecked: text("candidate_release_checked").notNull(),
    waived: boolean("waived").notNull().default(false),
    waiverReason: text("waiver_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("vcs_merge_receipts_node_created_idx").on(
      table.nodeId,
      table.createdAt
    ),
    index("vcs_merge_receipts_repo_pr_idx").on(
      table.repoOwner,
      table.repoName,
      table.prNumber
    ),
  ]
);
