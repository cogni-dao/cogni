// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/route`
 * Purpose: POST /api/v1/mcp — operator's stateless Streamable HTTP MCP endpoint (`@cogni-dao/node-mcp`): 10 read tools and 4 write tools gated by the transitional OpenFGA `node.flight` door.
 * Scope: Auth, `via` derivation, `APP_BASE_URL` origin configuration, and transport hand-off. Unauthenticated requests return 401 before MCP runs. `GET` and `DELETE` return 405 automatically.
 * Invariants:
 *   - STATELESS_CONTAINERS: no session id, JSON responses only.
 *   - ORIGIN_CHECK: `allowedOrigins` comes strictly from `serverEnv().APP_BASE_URL` origin, never from request `Host`/`X-Forwarded-Host` headers.
 *   - BEARER_CLAIMS_EXCLUSIVE: `via` matches `knowledge/contributions/_handlers.ts` header detection (fail-closed relative to `extractBearerToken`).
 *   - NO_SECRETS_IN_LOGS: `mcp.request` and `mcp.tool_call` carry ids, names, outcomes, durations, and bounded slug error codes only.
 * Side-effects: IO (HTTP response; delegated reads and writes through existing routes and handlers)
 * Links: https://cognidao.org/knowledge/operator-node-mcp-design, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { createNodeMcpServer } from "@/mcp/server";
import { getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { nodeMcpPorts } from "./_ports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function callerVia(request: Request): "bearer" | "session" {
  const authz = request.headers.get("authorization") ?? "";
  return authz.toLowerCase().startsWith("bearer ") ? "bearer" : "session";
}

function configuredAllowedOrigins(appBaseUrl: string | undefined): string[] {
  if (!appBaseUrl) return [];
  return [new URL(appBaseUrl).origin];
}

export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "mcp",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    const env = serverEnv();
    const handle = createNodeMcpServer({
      serverInfo: {
        name: `${getNodeName()}-mcp`,
        version: env.APP_BUILD_SHA ?? "dev",
      },
      allowedOrigins: configuredAllowedOrigins(env.APP_BASE_URL),
      ports: nodeMcpPorts(sessionUser, ctx),
      log: ctx.log,
    });
    const response = await handle(request, {
      caller: {
        userId: sessionUser.id,
        via: callerVia(request),
      },
      reqId: ctx.reqId,
    });
    return new NextResponse(response.body, {
      status: response.status,
      headers: response.headers,
    });
  }
);
