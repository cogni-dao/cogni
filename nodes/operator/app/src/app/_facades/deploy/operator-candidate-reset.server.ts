// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/deploy/operator-candidate-reset.server`
 * Purpose: Records an explicit reset request for the OPERATOR's own candidate-a database (story.5036 cohort 0b,
 *   hub `candidate-data-follows-build` v12, "Operator reset request"). The operator is not on the deploy verb, and
 *   its previous build keeps serving while a refused new pod retries its `migrate` init container. So the request is
 *   one row in the operator database; that retry reads it and resets for the matching build only.
 * Scope: One insert (plus one read for the rate limit). Never opens a migration session, never wipes, never touches
 *   Kubernetes: the target build's own migrator does the reset.
 * Invariants:
 *   - TABLE_ABSENT_IS_UNSUPPORTED: a serving build older than the table answers `reset_unsupported`, never a 500.
 *   - ONE_RESET_PER_10_MIN: a request for the same target SHA under 10 minutes old is `reset_rate_limited`.
 * Side-effects: IO (operator Postgres via the service client)
 * Links: shared/db/candidate-reset-requests.ts, scripts/db/migrate.mjs, app/api/v1/deploy/databases/reset/route.ts
 * @internal
 */

import { and, desc, eq, gt } from "drizzle-orm";
import { resolveServiceDb } from "@/bootstrap/container";
import { candidateResetRequests } from "@/shared/db/schema";

/** ONE_RESET_PER_10_MIN (design v12 "Standard control"). */
export const OPERATOR_RESET_INTERVAL_MS = 10 * 60 * 1000;

export type OperatorResetResult =
  | { readonly ok: true; readonly requestId: string }
  | { readonly ok: false; readonly error: "reset_unsupported" }
  | {
      readonly ok: false;
      readonly error: "reset_rate_limited";
      readonly retryAfterSeconds: number;
    };

const UNDEFINED_TABLE = "42P01";
const pgCode = (error: unknown): string | undefined => {
  let cause: unknown = error;
  for (let depth = 0; depth < 4 && cause; depth++) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cause = (cause as { cause?: unknown }).cause;
  }
  return undefined;
};

export async function requestOperatorCandidateReset(input: {
  readonly actor: string;
  readonly targetSha: string;
  readonly now?: () => number;
}): Promise<OperatorResetResult> {
  const now = input.now ?? Date.now;
  const db = resolveServiceDb();
  try {
    const [recent] = await db
      .select({ requestedAt: candidateResetRequests.requestedAt })
      .from(candidateResetRequests)
      .where(
        and(
          eq(candidateResetRequests.targetSha, input.targetSha),
          gt(
            candidateResetRequests.requestedAt,
            new Date(now() - OPERATOR_RESET_INTERVAL_MS)
          )
        )
      )
      .orderBy(desc(candidateResetRequests.requestedAt))
      .limit(1);
    if (recent)
      return {
        ok: false,
        error: "reset_rate_limited",
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(
            (OPERATOR_RESET_INTERVAL_MS -
              (now() - recent.requestedAt.getTime())) /
              1000
          )
        ),
      };
    const [row] = await db
      .insert(candidateResetRequests)
      .values({ actor: input.actor, targetSha: input.targetSha })
      .returning({ id: candidateResetRequests.id });
    if (!row) throw new Error("candidate reset request insert returned no row");
    return { ok: true, requestId: row.id };
  } catch (error) {
    if (pgCode(error) === UNDEFINED_TABLE)
      return { ok: false, error: "reset_unsupported" };
    throw error;
  }
}
