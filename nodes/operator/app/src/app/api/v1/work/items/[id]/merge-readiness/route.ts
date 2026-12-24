// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/items/[id]/merge-readiness`
 * Purpose: Authenticated preflight endpoint returning a `work.merge-readiness.v1`
 *   receipt for an operator work item at a given `(prUrl, headSha)`.
 * Scope: Thin HTTP shell over `container.localWorkMergeReadiness`.
 * Invariants:
 *   - AUTH_REQUIRED: Bearer agent or cookie session via `getSessionUser`.
 *   - CONTRACTS_ARE_TRUTH: query validated by `MergeReadinessQuerySchema`.
 * Side-effects: IO (Doltgres read)
 * Links: nodes/operator/app/src/adapters/server/vcs/local-work-merge-readiness.ts,
 *   packages/node-contracts/src/work.merge-readiness.v1.contract.ts
 * @public
 */

import { MergeReadinessQuerySchema } from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "work.items.merge_readiness",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!context) throw new Error("context required for dynamic routes");
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const startedAt = performance.now();
    const durationMs = () => Math.round(performance.now() - startedAt);
    const { id } = await context.params;
    const emit = (
      level: "info" | "warn" | "error",
      fields: Record<string, unknown>
    ) => {
      ctx.log[level](
        {
          event: EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          workItemId: id,
          durationMs: durationMs(),
          ...fields,
        },
        EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ
      );
    };

    const params = new URL(request.url).searchParams;
    const parsedQuery = MergeReadinessQuerySchema.safeParse({
      prUrl: params.get("prUrl"),
      headSha: params.get("headSha"),
    });
    if (!parsedQuery.success) {
      emit("warn", {
        outcome: "invalid_input",
        status: 400,
        errorCode: "invalid_input",
      });
      return NextResponse.json(
        {
          error: "prUrl and 40-hex headSha query parameters are required",
          errorCode: "invalid_input",
        },
        { status: 400 }
      );
    }

    const container = getContainer();
    const result = await container.localWorkMergeReadiness.check({
      nodeId: container.nodeId,
      workItemId: id,
      prUrl: parsedQuery.data.prUrl,
      headSha: parsedQuery.data.headSha,
    });

    if (!result.ok) {
      if (result.reason === "invalid_input") {
        emit("warn", {
          outcome: "invalid_input",
          status: 400,
          errorCode: "invalid_input",
        });
        return NextResponse.json(
          { error: result.message, errorCode: "invalid_input" },
          { status: 400 }
        );
      }
      if (result.reason === "not_found") {
        emit("info", {
          outcome: "not_found",
          status: 404,
          errorCode: "not_found",
        });
        return NextResponse.json(
          { error: result.message, errorCode: "not_found" },
          { status: 404 }
        );
      }
      const errorCode =
        result.errorCode === "artifacts_truncated"
          ? "artifacts_truncated"
          : "merge_readiness_unavailable";
      emit("error", { outcome: "unavailable", status: 503, errorCode });
      return NextResponse.json(
        { error: result.message, errorCode },
        { status: 503 }
      );
    }

    emit("info", {
      outcome: "ok",
      status: 200,
      ready: result.receipt.ok,
      missingCount: result.receipt.missing.length,
    });
    return NextResponse.json(result.receipt, { status: 200 });
  }
);
