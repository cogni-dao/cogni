// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/deploy/databases/reset`
 * Purpose: `POST /api/v1/deploy/databases/reset {nodeId, env}` asks the node's OWN migrator to reset its candidate
 *   database (story.5036 slice 2, hub `candidate-data-follows-build` "Standard control"). It records a NEW release
 *   of the SHA the node's `app` is serving, carrying a reset request; the sequencer delivers
 *   `MIGRATION_DIVERGENCE=reset` and `MIGRATION_RESET_REQUEST_ID=<releaseId>`, and the migrator resets once per id.
 * Scope: Authorizes exactly like `POST /api/v1/deploy/workloads` on candidate-a, then delegates to the one release
 *   writer `recordNodeRelease` with `databaseReset`. It never opens a database connection, never calls the
 *   actuator and never touches DNS or a lease: the sequencer executes the intent.
 * Invariants:
 *   - SAME_GATE_AS_V1: the shared `gate` (candidate-a -> `node.flight` OR `node.manage_envs`) runs first, then
 *     `envNotServed` and `nodeNotOnDeployVerb`, in the same order as v1. No new role.
 *   - CANDIDATE_A_ONLY: any other env is 422 `env_not_resettable`, decided before any read or write.
 *   - ONE_WRITER_PER_NODE_LANE (CD4): the request travels through `recordNodeRelease`, the one release writer; this
 *     route writes no row itself.
 *   - NEVER_ACCEPT_A_FIELD_THAT_DOES_NOTHING (CD1): the node's repo-spec at the serving sha must declare
 *     `state.database.reset: supported` (409 `reset_unsupported`, decided by the release writer). The operator node
 *     is always `reset_unsupported` here: its flights are not on the deploy verb, and the migrator's automatic
 *     divergence reset (slice 1) covers it.
 *   - NEW_RELEASE_EVERY_CALL: each call records a new release row (a new id), so a repeat call is a new request and
 *     a restart of one release never resets twice.
 *   - AUDIT: `deploy.database.reset_requested {nodeId, env, actor}` after the release is recorded.
 * Side-effects: IO (authz check, GitHub App contents read, operator Postgres write)
 * Links: contracts/deploy.databases.reset.v1.contract.ts, ../../workloads/route.ts,
 *   _facades/deploy/record-node-release.server.ts, features/node-deploy/node-app-env.ts
 * @public
 */

import { NextResponse } from "next/server";
import { recordNodeRelease } from "@/app/_facades/deploy/record-node-release.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { createNodeDeployStore } from "@/bootstrap/capabilities/node-deploy-store";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
  DATABASE_RESET_ENV,
  DATABASE_RESET_WORKLOAD,
  DeployDatabaseResetInputSchema,
} from "@/contracts/deploy.databases.reset.v1.contract";
import { getNodeId } from "@/shared/config";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

import { gate } from "../../workloads/_lib/gate";
import { envNotServed, nodeNotOnDeployVerb } from "../../workloads/_lib/lane";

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
      const { nodeId, env } = parsed.data;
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
      const wrongEnv = envNotServed(DATABASE_RESET_ENV, node.id, g.catalogRow);
      if (wrongEnv) return wrongEnv;
      // The operator's own flights are not on the deploy verb; its migrator resets itself on divergence.
      if (node.id === getNodeId())
        return NextResponse.json(
          {
            error: "reset_unsupported",
            message:
              "the operator database resets automatically when its ledger diverges from the flighted build; there is no explicit reset for it",
          },
          { status: 409 }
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
