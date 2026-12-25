// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@mcp/server`
 * Purpose: Bind `@cogni-dao/node-mcp` to the operator node with a transitional fail-closed OpenFGA `node.flight` write door and direct-caller attribution.
 * Scope: Node binding only. Imports only `@cogni-dao/node-mcp` and `@/bootstrap/container` to respect `layers.mcp` boundaries. Read and write ports live in `app/api/v1/mcp/_ports.ts`.
 * Invariants:
 *   - FAIL_CLOSED_WRITE_DOOR: pre-`story.5167`, every write tool calls OpenFGA `node.flight` on `node:<container.nodeId>`. Missing userId, missing adapter, outage, or throw returns `authz_unavailable` (`503`); deny returns `policy_denied` (`403`).
 *   - DIRECT_CALLER_ATTRIBUTION: attribution comes from verified `caller.userId`; never from tool arguments.
 *   - ORIGIN_CHECK: `allowedOrigins` is supplied by `route.ts` strictly from `serverEnv().APP_BASE_URL` origin, never request headers.
 * Side-effects: none at import; returned handler calls container `authorization` and injected ports.
 * Links: https://cognidao.org/knowledge/operator-node-mcp-design, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import {
  createNodeMcpHandler,
  type NodeMcpAuthzDecision,
  type NodeMcpDeps,
  type NodeMcpLogger,
  type NodeMcpRequestContext,
} from "@cogni-dao/node-mcp";
import { getContainer } from "@/bootstrap/container";

export interface OperatorMcpAttribution {
  readonly actorUserId: string;
}

export type NodeMcpPorts = Pick<
  NodeMcpDeps<OperatorMcpAttribution>,
  "reads" | "writes"
>;

/**
 * Transitional write door until `story.5167` + `story.5168` land `@cogni-dao/agent-grants` on operator.
 * Reuses existing OpenFGA `node.flight` (`developer` or `admin` on operator's own node) and fails closed.
 */
export async function authorizeOperatorMcpWrite(input: {
  readonly toolId: string;
  readonly routeId: string;
  readonly userId: string;
  readonly via: "bearer" | "session";
}): Promise<NodeMcpAuthzDecision> {
  if (!input.userId) {
    return {
      decision: "deny",
      code: "authz_unavailable",
      reason: "missing_actor",
    };
  }
  const container = getContainer();
  const authorization = container.authorization;
  if (!authorization) {
    return {
      decision: "deny",
      code: "authz_unavailable",
      reason: "no_authz_adapter",
    };
  }
  const nodeId = container.nodeId;
  let decision: Awaited<ReturnType<typeof authorization.check>>;
  try {
    decision = await authorization.check({
      actorId: `user:${input.userId}`,
      action: "node.flight",
      resource: `node:${nodeId}`,
      context: { tenantId: nodeId, nodeId },
    });
  } catch {
    return {
      decision: "deny",
      code: "authz_unavailable",
      reason: "check_threw",
    };
  }
  if (decision.decision === "allow") return { decision: "allow" };
  return decision.code === "authz_unavailable"
    ? {
        decision: "deny",
        code: "authz_unavailable",
        reason: decision.reason ?? "authz_unavailable",
      }
    : { decision: "deny", code: "policy_denied" };
}

function routeAttribution(callerUserId: string): OperatorMcpAttribution {
  return { actorUserId: callerUserId };
}

/** Build one request's MCP handler over operator ports, keeping `serverInfo` and `allowedOrigins` injected from the route layer. */
export function createNodeMcpServer(input: {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly allowedOrigins: readonly string[];
  readonly ports: NodeMcpPorts;
  readonly log: NodeMcpLogger;
}): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
  return createNodeMcpHandler<OperatorMcpAttribution>({
    serverInfo: input.serverInfo,
    ...input.ports,
    authorizeRoute: authorizeOperatorMcpWrite,
    routeAttribution,
    log: input.log,
    allowedOrigins: input.allowedOrigins,
  });
}
