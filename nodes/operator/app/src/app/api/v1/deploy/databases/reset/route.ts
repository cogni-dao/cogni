// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/deploy/databases/reset`
 * Purpose: `POST /api/v1/deploy/databases/reset {nodeId, env}` asks the node's OWN migrator to reset its candidate
 *   database (story.5036 slice 2, hub `candidate-data-follows-build` "Standard control"). It records a NEW release
 *   of the SHA the node's `app` desired row points at (the build that was refused, never an older serving build),
 *   carrying a reset request; the sequencer delivers `MIGRATION_RESET_REQUEST_ID=<releaseId>`, and the migrator
 *   resets once per id. Design v12 is explicit-only: no binding ever resets on divergence alone.
 * Scope: Authorizes exactly like `POST /api/v1/deploy/workloads` on candidate-a, then delegates to the one release
 *   writer `recordNodeRelease` with `databaseReset`. It never opens a database connection, never calls the
 *   actuator and never touches DNS or a lease: the sequencer executes the intent.
 * Invariants:
 *   - SAME_GATE_AS_V1: the shared `gate` (candidate-a -> `node.flight` OR `node.manage_envs`) runs first. For a
 *     node lane `envNotServed` and `nodeNotOnDeployVerb` follow, in the same order as v1. No new role.
 *   - CANDIDATE_A_ONLY: any other env is 422 `env_not_resettable`, decided before any read or write.
 *   - ONE_WRITER_PER_NODE_LANE (CD4): the request travels through `recordNodeRelease`, the one release writer; this
 *     route writes no row itself.
 *   - NEVER_ACCEPT_A_FIELD_THAT_DOES_NOTHING (CD1): the node's repo-spec at the serving sha must declare
 *     `state.database.reset: supported` (409 `reset_unsupported`, decided by the release writer).
 *   - OWN_DATABASE_ONLY: only the candidate-a operator writes an operator request row; a preview or production
 *     operator answers 409 `reset_wrong_operator` before any write.
 *   - OPERATOR_REQUEST_ROW (cohort 0b): the operator is not on the deploy verb. For it the body must carry
 *     `sourceSha` (the refused build), and the verb writes one `candidate_reset_requests` row; the build's own
 *     `migrate` init reads it on its next retry. `sourceSha` for any other node is a 400 (CD1).
 *   - SHARED_DATABASE_GUARD: the node's candidate database is shared with its open test envs (story.5159). While
 *     any is held, 409 `reset_blocked_test_envs` lists them; the caller closes them first.
 *   - ONE_RESET_PER_10_MIN: when the lane's current release is a reset under 10 minutes old, 429
 *     `reset_rate_limited`. A newer flight in between is a new build, and a reset of it is a new request.
 *   - NEW_RELEASE_EVERY_CALL: each call records a new release row (a new id), so a repeat call is a new request and
 *     a restart of one release never resets twice.
 *   - AUDIT: `deploy.database.reset_requested {nodeId, env, actor}` after the release is recorded.
 * Side-effects: IO (authz check, GitHub App contents read, operator Postgres write)
 * Links: contracts/deploy.databases.reset.v1.contract.ts, ../../workloads/route.ts,
 *   _facades/deploy/record-node-release.server.ts, features/node-deploy/node-app-env.ts
 * @public
 */

import { NextResponse } from "next/server";
import { requestOperatorCandidateReset } from "@/app/_facades/deploy/operator-candidate-reset.server";
import { recordNodeRelease } from "@/app/_facades/deploy/record-node-release.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { createNodeDeployStore } from "@/bootstrap/capabilities/node-deploy-store";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
  DATABASE_RESET_ENV,
  DATABASE_RESET_WORKLOAD,
  DeployDatabaseResetInputSchema,
} from "@/contracts/deploy.databases.reset.v1.contract";
import { testEnvSlots } from "@/features/node-deploy/test-env";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

import { gate } from "../../workloads/_lib/gate";
import { envNotServed, nodeNotOnDeployVerb } from "../../workloads/_lib/lane";

/** ONE_RESET_PER_10_MIN (design v12 "Standard control"). */
const RESET_INTERVAL_MS = 10 * 60 * 1000;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "deploy.databases.reset",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    const startedAt = performance.now();
    let response: NextResponse | undefined;
    let targetNodeId: string | undefined;
    const run = async (): Promise<NextResponse> => {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json({ error: "Invalid request" }, { status: 400 });
      }
      const parsed = DeployDatabaseResetInputSchema.safeParse(body);
      if (!parsed.success)
        return NextResponse.json({ error: "Invalid request" }, { status: 400 });
      const { nodeId, env, sourceSha } = parsed.data;
      // CANDIDATE_A_ONLY: refused before any authz read, node lookup or write.
      if (env !== DATABASE_RESET_ENV)
        return NextResponse.json(
          {
            error: "env_not_resettable",
            message: `a database reset exists on ${DATABASE_RESET_ENV} only`,
          },
          { status: 422 }
        );

      const g = await gate(sessionUser.id, nodeId, DATABASE_RESET_ENV);
      targetNodeId = g.ok ? g.node.id : undefined;
      if (!g.ok) return g.response;
      const node = g.node;
      // OPERATOR_REQUEST_ROW: the operator's flights are not on the deploy verb; one row asks its own migrator.
      if (node.id === getNodeId()) {
        // OWN_DATABASE_ONLY: the row lands in THIS operator's database, so only the candidate-a operator may take
        // it. A preview or production operator refuses before any write (its database is never reset).
        if (serverEnv().DEPLOY_ENVIRONMENT?.trim() !== DATABASE_RESET_ENV)
          return NextResponse.json(
            {
              error: "reset_wrong_operator",
              message:
                "the operator's candidate database is reset through the candidate-a operator (https://test.cognidao.org)",
            },
            { status: 409 }
          );
        if (!sourceSha)
          return NextResponse.json(
            {
              error: "Invalid request",
              message:
                "the operator reset needs sourceSha: the 40-hex build that was refused",
            },
            { status: 400 }
          );
        // The reset targets the REFUSED build. A request for the serving build would sit armed and wipe the
        // database on that pod's next restart, so it is refused.
        if (sourceSha === serverEnv().APP_BUILD_SHA?.trim())
          return NextResponse.json(
            {
              error: "reset_target_serving",
              message:
                "sourceSha is the build already serving; name the refused build you are flighting",
            },
            { status: 409 }
          );
        const result = await requestOperatorCandidateReset({
          actor: `user:${sessionUser.id}`,
          targetSha: sourceSha,
        });
        if (!result.ok)
          return result.error === "reset_rate_limited"
            ? NextResponse.json(
                {
                  error: result.error,
                  retryAfterSeconds: result.retryAfterSeconds,
                },
                { status: 429 }
              )
            : NextResponse.json(
                {
                  error: result.error,
                  message:
                    "the serving operator build predates the reset request table",
                },
                { status: 409 }
              );
        ctx.log.info(
          {
            event: EVENT_NAMES.DEPLOY_DATABASE_RESET_REQUESTED,
            reqId: ctx.reqId,
            routeId: ctx.routeId,
            nodeId: node.id,
            env: DATABASE_RESET_ENV,
            actor: `user:${sessionUser.id}`,
            targetSha: sourceSha,
            requestId: result.requestId,
          },
          EVENT_NAMES.DEPLOY_DATABASE_RESET_REQUESTED
        );
        return NextResponse.json(
          {
            requestId: result.requestId,
            nodeId: node.id,
            env: DATABASE_RESET_ENV,
            sourceSha,
          },
          { status: 200 }
        );
      }
      // Node lanes only: the operator branch above never reads a deploy-verb lane.
      const wrongEnv = envNotServed(DATABASE_RESET_ENV, node.id, g.catalogRow);
      if (wrongEnv) return wrongEnv;
      // CD1: only the operator takes a sourceSha; a deploy-verb node resets its desired build.
      if (sourceSha)
        return NextResponse.json(
          {
            error: "Invalid request",
            message: "sourceSha is for the operator node only",
          },
          { status: 400 }
        );
      // ONE_WRITER_PER_NODE_LANE (CD4): only a lane the catalog hands to this verb is recorded.
      const notOnVerb = nodeNotOnDeployVerb(
        DATABASE_RESET_ENV,
        node.id,
        g.catalogRow
      );
      if (notOnVerb) return notOnVerb;

      // The SHA the node's app is serving: the release its desired row points at.
      const store = createNodeDeployStore();
      const desired = await store.getDesired({
        nodeId: node.id,
        env: DATABASE_RESET_ENV,
        workload: DATABASE_RESET_WORKLOAD,
      });
      const serving = desired
        ? await store.getRelease(desired.releaseId)
        : undefined;
      if (!desired || !serving)
        return NextResponse.json(
          { error: "workload_not_deployed" },
          { status: 404 }
        );
      // A stopped app has no migrator to run; a reset must not silently restart it.
      if (desired.state !== "running")
        return NextResponse.json(
          { error: "workload_not_running" },
          { status: 409 }
        );
      // ONE_RESET_PER_10_MIN: the lane's current release is a reset recorded too recently.
      if (
        serving.spec.resetRequested &&
        Date.now() - serving.createdAt.getTime() < RESET_INTERVAL_MS
      )
        return NextResponse.json(
          {
            error: "reset_rate_limited",
            retryAfterSeconds: Math.ceil(
              (RESET_INTERVAL_MS - (Date.now() - serving.createdAt.getTime())) /
                1000
            ),
          },
          { status: 429 }
        );
      // SHARED_DATABASE_GUARD: open test envs share this database; a reset would wipe it under them.
      const held = await testEnvSlots(store, node.id, DATABASE_RESET_ENV);
      if (held.length > 0) {
        const testEnvs = await Promise.all(
          held.map(async (row) => ({
            testEnvId: row.workload,
            owner: (await store.getRelease(row.releaseId))?.createdBy ?? null,
          }))
        );
        return NextResponse.json(
          {
            error: "reset_blocked_test_envs",
            message:
              "close these test envs (DELETE /api/v2/test-envs/{id}) or ask their owners, then retry",
            testEnvs,
          },
          { status: 409 }
        );
      }

      const result = await recordNodeRelease({
        node,
        env: DATABASE_RESET_ENV,
        workload: DATABASE_RESET_WORKLOAD,
        sourceSha: serving.sourceSha,
        createdBy: `user:${sessionUser.id}`,
        mayGenerateSecrets: g.mayGenerateSecrets,
        log: ctx.log,
        reqId: ctx.reqId,
        databaseReset: true,
      });
      if (!result.ok)
        return NextResponse.json(result.body, { status: result.status });
      // Operator-local event name: logged by hand (`logEvent` accepts only the shared registry). Ids only.
      ctx.log.info(
        {
          event: EVENT_NAMES.DEPLOY_DATABASE_RESET_REQUESTED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId: node.id,
          env: DATABASE_RESET_ENV,
          actor: `user:${sessionUser.id}`,
          releaseId: result.releaseId,
        },
        EVENT_NAMES.DEPLOY_DATABASE_RESET_REQUESTED
      );
      return NextResponse.json(
        {
          releaseId: result.releaseId,
          resetRequestId: result.releaseId,
          nodeId: node.id,
          env: DATABASE_RESET_ENV,
          workload: DATABASE_RESET_WORKLOAD,
          sourceSha: serving.sourceSha,
          desiredState: result.desiredState,
        },
        { status: 200 }
      );
    };
    try {
      response = await run();
      return response;
    } catch {
      response = NextResponse.json({ error: "record_failed" }, { status: 500 });
      return response;
    } finally {
      const status = response?.status ?? 500;
      logEvent(ctx.log, EVENT_NAMES.NODE_WORKLOAD_DEPLOY_COMPLETE, {
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        targetNodeId,
        status,
        outcome: status < 400 ? "success" : "error",
        durationMs: Math.round(performance.now() - startedAt),
      });
    }
  }
);
