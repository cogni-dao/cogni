// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/deploy/workloads/selection`
 * Purpose: The edge-selection read (task.5539, hub `edge-selection-read`). An opted-in allocation presents its workload
 *   identity token and learns which attempt of its workload the sequencer designated as selected. The operator never
 *   calls the allocation; the node decides what the answer means.
 * Scope: Token check, attempt binding, one selection row read. Read-only: the sequencer is the only writer of the row.
 *   Any node opts in by declaration (`cogni.dev/selection`); no node is named here.
 * Invariants:
 *   - TOKEN_NAMES_THE_CALLER: node, env, workload and attempt come from the verified token. The request has no query.
 *   - SHAPE_BEFORE_ROOT_BEFORE_STORE: a malformed token is 401 with no root and no store read; a well-formed token with
 *     no `WORKLOAD_IDENTITY_ROOT` is 503 (fail closed, never a fallback root); a bad MAC is 401 with no store read.
 *   - BOUND_TO_THE_ATTEMPT: after the MAC, the attempt must belong to the token's node, env and workload and be in
 *     `proving | proven | active | retiring`. `planned`, `created`, `closing`, `retired`, `failed` and `lost` are 401.
 *   - ONE_REFUSAL_SHAPE: every refusal of a token is `401 {"error":"workload_unauthorized"}`, whatever the reason,
 *     so a caller learns nothing about which check failed. The reason is a bounded code in the log only.
 *   - DEADLINE: the store reads share an 8 s deadline; a stall or a store error is `503 selection_unavailable` and
 *     the node keeps its last state.
 *   - NO_TOKEN_MATERIAL: nothing logs the token, the header, or a claim of a token that did not verify.
 * Side-effects: IO (operator Postgres reads)
 * Links: contracts/deploy.workloads.selection.v1.contract.ts, features/node-deploy/workload-identity.ts, ../lanes/route.ts
 * @public
 */

import { NextResponse } from "next/server";

import { createNodeDeployStore } from "@/bootstrap/capabilities/node-deploy-store";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import type {
  DeploySelectionError,
  DeploySelectionRead,
} from "@/contracts/deploy.workloads.selection.v1.contract";
import {
  isWellFormedWorkloadToken,
  verifyWorkloadToken,
  WORKLOAD_TOKEN_LIVE_PHASES,
} from "@/features/node-deploy/workload-identity";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const READ_DEADLINE_MS = 8000;
const BEARER_PREFIX = "bearer ";
const MAX_HEADER_CHARS = 512;

/** Bounded reason a token was refused. Logged, never returned. */
type RefusalReason =
  | "no_bearer"
  | "malformed"
  | "bad_mac"
  | "attempt_unknown"
  | "attempt_not_live";

const noStore = { "Cache-Control": "no-store" };

function bearerToken(header: string | null): string | null {
  if (!header || header.length > MAX_HEADER_CHARS) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith(BEARER_PREFIX)) return null;
  return trimmed.slice(BEARER_PREFIX.length).trim();
}

function errorBody(
  error: DeploySelectionError["error"],
  status: number
): NextResponse {
  return NextResponse.json({ error }, { status, headers: noStore });
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("deadline")), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const GET = wrapRouteHandlerWithLogging(
  // auth none: the workload bearer is the credential. The perimeter admits it for this exact path only.
  { routeId: "deploy.workloads.selection", auth: { mode: "none" } },
  async (ctx, request) => {
    const startedAt = performance.now();
    const refuse = (reason: RefusalReason): NextResponse => {
      ctx.log.warn(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          reason,
          status: 401,
        },
        EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED
      );
      return errorBody("workload_unauthorized", 401);
    };

    const token = bearerToken(request.headers.get("authorization"));
    if (!token) return refuse("no_bearer");
    if (!isWellFormedWorkloadToken(token)) return refuse("malformed");

    const root = serverEnv().WORKLOAD_IDENTITY_ROOT?.trim();
    if (!root) {
      ctx.log.error(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          reason: "root_missing",
          status: 503,
        },
        EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED
      );
      return errorBody("selection_not_configured", 503);
    }

    const verdict = verifyWorkloadToken(root, token);
    if (!verdict.ok) return refuse("bad_mac");
    const { nodeId, env, workload, attemptId } = verdict.claims;
    const key = { nodeId, env, workload };

    try {
      const store = createNodeDeployStore();
      const { attempt, row } = await withDeadline(
        (async () => {
          // One primary-key read scoped to node, env and workload: an attempt of another workload is never found,
          // and a long run of newer attempts cannot push the live one out of a window.
          const found = await store.attemptFor(key, attemptId);
          if (!found || !WORKLOAD_TOKEN_LIVE_PHASES.has(found.phase))
            return { attempt: found, row: undefined };
          return { attempt: found, row: await store.getSelection(key) };
        })(),
        READ_DEADLINE_MS
      );
      if (!attempt) return refuse("attempt_unknown");
      if (!WORKLOAD_TOKEN_LIVE_PHASES.has(attempt.phase))
        return refuse("attempt_not_live");

      const selectedAttemptId = row?.selectedAttemptId ?? null;
      const seq = row?.seq ?? 0;
      const body: DeploySelectionRead = {
        nodeId,
        env,
        workload,
        attemptId,
        seq,
        selectedAttemptId,
        selected: selectedAttemptId === attemptId,
      };
      ctx.log.info(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SELECTION_READ,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          env,
          workload,
          attemptId,
          seq,
          selected: body.selected,
          status: 200,
          outcome: "success",
          durationMs: Math.round(performance.now() - startedAt),
        },
        EVENT_NAMES.NODE_DEPLOY_SELECTION_READ
      );
      return NextResponse.json(body, { status: 200, headers: noStore });
    } catch (error) {
      // A stall or a store error is not a refusal of the token: the node keeps its last state and backs off.
      ctx.log.error(
        {
          event: EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          env,
          workload,
          attemptId,
          reason:
            error instanceof Error && error.message === "deadline"
              ? "deadline"
              : "store_error",
          status: 503,
          durationMs: Math.round(performance.now() - startedAt),
        },
        EVENT_NAMES.NODE_DEPLOY_SELECTION_REFUSED
      );
      return errorBody("selection_unavailable", 503);
    }
  }
);
