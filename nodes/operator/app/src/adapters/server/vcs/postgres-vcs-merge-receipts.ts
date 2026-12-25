// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/vcs/postgres-vcs-merge-receipts`
 * Purpose: Operator-Postgres adapter for append-only `vcs_merge_receipts` writes
 *   and `candidate-a` served-release lookups across `node_workload_releases` +
 *   `node_workload_attempts`.
 * Scope: Reads and inserts only. Zero merge policy.
 * Invariants:
 *   - APPEND_ONLY_RECEIPTS: `insert` never updates or deletes existing rows.
 *   - SERVED_PHASES_ONLY: `hasServedCandidateRelease` counts only attempts that
 *     actually activated (`activated_at IS NOT NULL`) or are in
 *     `active | proven | retiring | retired` for `env = 'candidate-a'` (excludes
 *     pre-activation `lost` attempts that never served).
 * Side-effects: IO (Postgres)
 * Links: nodes/operator/app/src/shared/db/vcs-merge-receipts.ts,
 *   nodes/operator/app/src/shared/db/node-workloads.ts
 * @internal
 */

import type { Database } from "@cogni/db-client";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type {
  CandidateReleaseServedPort,
  NewVcsMergeReceipt,
  VcsMergeReceiptStore,
} from "@/ports";
import {
  nodeWorkloadAttempts,
  nodeWorkloadReleases,
} from "@/shared/db/node-workloads";
import { vcsMergeReceipts } from "@/shared/db/vcs-merge-receipts";

const CANDIDATE_SERVED_PHASES = [
  "active",
  "proven",
  "retiring",
  "retired",
] as const;

export function createPostgresVcsMergeReceiptStore(
  db: Database
): VcsMergeReceiptStore {
  return {
    async insert(row: NewVcsMergeReceipt): Promise<{ readonly id: string }> {
      const [inserted] = await db
        .insert(vcsMergeReceipts)
        .values({
          nodeId: row.nodeId,
          repoOwner: row.repoOwner,
          repoName: row.repoName,
          prNumber: row.prNumber,
          headSha: row.headSha.toLowerCase(),
          mergeSha: row.mergeSha,
          enqueued: row.enqueued,
          mergeMethod: row.mergeMethod,
          mergeActorPrincipalId: row.mergeActorPrincipalId,
          authzPath: row.authzPath,
          policyMode: row.policyMode,
          gateOutcome: row.gateOutcome,
          workItemIds: [...row.workItemIds],
          workAuthors: [...row.workAuthors],
          readinessDigests: [...row.readinessDigests],
          readinessSnapshots: [...row.readinessSnapshots],
          candidateReleaseChecked: row.candidateReleaseChecked,
          waived: row.waived,
          waiverReason: row.waiverReason,
        })
        .returning({ id: vcsMergeReceipts.id });
      if (!inserted) {
        throw new Error("vcs_merge_receipts insert returned no row");
      }
      return { id: inserted.id };
    },
  };
}

export function createPostgresCandidateReleaseServed(
  db: Database
): CandidateReleaseServedPort {
  return {
    async hasServedCandidateRelease(
      nodeId: string,
      sourceSha: string
    ): Promise<boolean> {
      const rows = await db
        .select({ id: nodeWorkloadAttempts.id })
        .from(nodeWorkloadReleases)
        .innerJoin(
          nodeWorkloadAttempts,
          eq(nodeWorkloadAttempts.releaseId, nodeWorkloadReleases.id)
        )
        .where(
          and(
            eq(nodeWorkloadReleases.nodeId, nodeId),
            eq(nodeWorkloadReleases.env, "candidate-a"),
            sql`lower(${nodeWorkloadReleases.sourceSha}) = ${sourceSha.toLowerCase()}`,
            or(
              isNotNull(nodeWorkloadAttempts.activatedAt),
              inArray(nodeWorkloadAttempts.phase, [...CANDIDATE_SERVED_PHASES])
            )
          )
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}
