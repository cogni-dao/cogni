// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: Operator MCP ports delegating the 10 read tools to existing GET routes (or `knowledgeStorePort.searchKnowledge`) and the 4 write tools to existing write handlers.
 * Scope: Delegation only. Preserves auth and forwarded headers cleanly, preserves operator's existing work-item/artifact terminal log events, and never truncates bodies.
 * Invariants:
 *   - BOUNDED_MCP_READS: route-backed reads call each route's own GET handler (`MCP_READ_ROUTES`); `knowledge_search` validates `limit` `1..20` (default `20`), probes `limit + 1` for `hasMore`, and omits `content`.
 *   - HEADER_FIDELITY: `innerHeaders` deletes outer POST/MCP headers, keeps `authorization` iff present (so cookie callers remain `"session"` in `agent/me`, `countAgentRead`, and `handleCreate`), and keeps `cookie`, `host`, `x-forwarded-host`, `x-forwarded-proto` (for `cognition` `NO_INTERNAL_BIND_ADDR`).
 *   - DIRECT_CALLER_ATTRIBUTION: write ports pass `attribution.actorUserId` and `sessionUser`; tool arguments never name the actor.
 *   - PRESERVED_TERMINAL_EVENTS: `workItemsWriteErrorResponse` runs with `work.items.create`/`work.items.patch` routeIds and `respond` runs with `work.items.artifacts.create`.
 * Side-effects: IO (in-process route handlers, Doltgres reads/writes through existing facades)
 * Links: https://cognidao.org/knowledge/operator-node-mcp-design, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @internal
 */

import {
  KnowledgeIndexQuerySchema,
  workItemsCreateOperation,
  workItemsPatchOperation,
} from "@cogni/node-contracts";
import type { SessionUser } from "@cogni/node-shared";
import {
  artifactsNotConfigured,
  recordWorkItemArtifact,
  routeAttribution,
} from "@cogni/work-items";
import {
  isSkillEntry,
  MCP_READ_ROUTES,
  type NodeMcpReadPort,
  type NodeMcpToolResult,
  narrowToSkills,
  projectCognitionEnvelope,
  type RouteBackedReadToolName,
} from "@cogni-dao/node-mcp";
import { NextRequest, type NextResponse } from "next/server";
import { z } from "zod";
import {
  createWorkItem,
  patchWorkItem,
} from "@/app/_facades/work/items.server";
import { getContainer } from "@/bootstrap/container";
import type { NodeMcpPorts } from "@/mcp/server";
import type { RequestContext } from "@/shared/observability";
import { GET as agentMe } from "../agent/me/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import { handleCreate as createContribution } from "../knowledge/contributions/_handlers";
import { GET as knowledgeIndex } from "../knowledge/index/route";
import { GET as goals } from "../metrics/goals/route";
import { workItemsWriteErrorResponse } from "../work/items/_errors";
import { respond as respondArtifact } from "../work/items/[id]/artifacts/_respond";
import { GET as workItemGet } from "../work/items/[id]/route";
import { GET as workSummaries } from "../work/summaries/route";

type RouteGet = (
  request: NextRequest,
  context?: { params: Promise<{ id: string }> }
) => Promise<NextResponse>;

const READ_ROUTE_HANDLERS: Readonly<Record<RouteBackedReadToolName, RouteGet>> =
  {
    node_whoami: agentMe as RouteGet,
    node_cognition_read: cognition as RouteGet,
    knowledge_index: knowledgeIndex as RouteGet,
    knowledge_read: knowledgeGet as RouteGet,
    skill_list: cognition as RouteGet,
    skill_read: knowledgeGet as RouteGet,
    work_item_list: workSummaries as RouteGet,
    work_item_read: workItemGet as RouteGet,
    goal_list: goals as RouteGet,
  };

const OUTER_ONLY_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "if-none-match",
  "if-modified-since",
  "mcp-protocol-version",
  "mcp-session-id",
] as const;

/** Preserve `authorization` iff present plus `cookie`, `host`, `x-forwarded-host`, `x-forwarded-proto`; drop outer POST/MCP headers. */
export function innerHeaders(
  request: Request,
  json: "accept" | "content-type"
): Headers {
  const headers = new Headers(request.headers);
  for (const header of OUTER_ONLY_HEADERS) headers.delete(header);
  if (!request.headers.has("authorization")) headers.delete("authorization");
  headers.set(json, "application/json");
  return headers;
}

async function readThroughRoute(
  name: RouteBackedReadToolName,
  args: Record<string, unknown>,
  request: Request
): Promise<NodeMcpToolResult> {
  const url = new URL(MCP_READ_ROUTES[name](args), request.url);
  const headers = innerHeaders(request, "accept");
  const id = typeof args.id === "string" ? args.id : undefined;
  const response = await READ_ROUTE_HANDLERS[name](
    new NextRequest(url, { method: "GET", headers, signal: request.signal }),
    id === undefined ? undefined : { params: Promise.resolve({ id }) }
  );
  const body: unknown =
    response.status === 204 ? null : await response.json().catch(() => null);
  return { status: response.status, body };
}

const viaRoute =
  (name: RouteBackedReadToolName): NodeMcpReadPort =>
  (args, { request }) =>
    readThroughRoute(name, args, request);

/** Validate `knowledge_search` args to match `core__knowledge_search` `HARD_BOUNDS` (`1..20`, default `20`). */
export const KnowledgeSearchArgsSchema = z.object({
  domain: KnowledgeIndexQuerySchema.shape.domain.unwrap(),
  query: z.string().min(1).max(320),
  limit: z.number().int().min(1).max(20).optional().default(20),
});

export const knowledgeSearch: NodeMcpReadPort = async (args) => {
  const parsed = KnowledgeSearchArgsSchema.safeParse({
    domain: args.domain,
    query: args.query,
    limit: args.limit,
  });
  if (!parsed.success) {
    return {
      status: 400,
      body: { error: "invalid query", issues: parsed.error.issues },
    };
  }
  const port = getContainer().knowledgeStorePort;
  if (!port) {
    return {
      status: 503,
      body: { error: "knowledge store not configured", retryable: true },
    };
  }
  const { domain, query, limit } = parsed.data;
  const rows = await port.searchKnowledge(domain, query, { limit: limit + 1 });
  const items = rows.slice(0, limit).map((r) => ({
    id: r.id,
    domain: r.domain,
    entryType: r.entryType ?? "finding",
    title: r.title,
    useWhen: r.useWhen ?? null,
  }));
  return { status: 200, body: { items, hasMore: rows.length > limit } };
};

async function responseToResult(
  response: NextResponse
): Promise<NodeMcpToolResult> {
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
}

/** Build per-request MCP ports bound to the verified caller and request logging context. */
export function nodeMcpPorts(
  sessionUser: SessionUser,
  ctx: RequestContext
): NodeMcpPorts {
  return {
    reads: {
      node_whoami: viaRoute("node_whoami"),
      node_cognition_read: async (args, { request }) => {
        const result = await readThroughRoute(
          "node_cognition_read",
          args,
          request
        );
        return result.status === 200
          ? { status: 200, body: projectCognitionEnvelope(result.body) }
          : result;
      },
      knowledge_index: viaRoute("knowledge_index"),
      knowledge_search: knowledgeSearch,
      knowledge_read: viaRoute("knowledge_read"),
      skill_list: async (args, { request }) => {
        const result = await readThroughRoute("skill_list", args, request);
        return result.status === 200
          ? { status: 200, body: narrowToSkills(result.body) }
          : result;
      },
      skill_read: async (args, { request }) => {
        const result = await readThroughRoute("skill_read", args, request);
        return result.status === 200 && !isSkillEntry(result.body)
          ? {
              status: 404,
              body: {
                error: "not_a_skill",
                id: args.id,
                action: "List skills with skill_list.",
              },
            }
          : result;
      },
      work_item_list: viaRoute("work_item_list"),
      work_item_read: viaRoute("work_item_read"),
      goal_list: viaRoute("goal_list"),
    },
    writes: {
      work_item_create: async (args, { attribution }) => {
        const parsed = workItemsCreateOperation.input.safeParse(args);
        if (!parsed.success) {
          return {
            status: 400,
            body: { error: "invalid input", issues: parsed.error.issues },
          };
        }
        try {
          const created = await createWorkItem(parsed.data, {
            id: attribution.actorUserId,
            displayName: sessionUser.displayName,
          });
          ctx.log.info(
            { workItemId: created.id, node: created.node },
            "work.items.create_success"
          );
          return {
            status: 201,
            body: workItemsCreateOperation.output.parse(created),
          };
        } catch (e) {
          const coded = workItemsWriteErrorResponse(
            { ...ctx, routeId: "work.items.create" },
            e,
            ["moves"]
          );
          if (coded) return responseToResult(coded);
          throw e;
        }
      },
      work_item_update: async ({ id, ...patch }, { attribution }) => {
        const itemId = String(id ?? "");
        const parsed = workItemsPatchOperation.input.safeParse({
          id: itemId,
          ...patch,
        });
        if (!parsed.success) {
          return {
            status: 400,
            body: { error: "invalid input", issues: parsed.error.issues },
          };
        }
        try {
          const patched = await patchWorkItem(parsed.data, {
            id: attribution.actorUserId,
            displayName: sessionUser.displayName,
          });
          ctx.log.info(
            { workItemId: itemId, citeCount: parsed.data.cites?.length ?? 0 },
            "work.items.patch_success"
          );
          return {
            status: 200,
            body: workItemsPatchOperation.output.parse(patched),
          };
        } catch (e) {
          const coded = workItemsWriteErrorResponse(
            { ...ctx, routeId: "work.items.patch" },
            e
          );
          if (coded) return responseToResult(coded);
          throw e;
        }
      },
      work_item_artifact_record: async ({ id, ...body }, { attribution }) => {
        const itemId = String(id ?? "");
        const deps = getContainer().workItemArtifacts;
        const startedAt = Date.now();
        const result = deps
          ? await recordWorkItemArtifact(
              deps,
              itemId,
              routeAttribution(attribution.actorUserId),
              body
            )
          : artifactsNotConfigured(itemId, "write");
        return responseToResult(
          respondArtifact(
            { ...ctx, routeId: "work.items.artifacts.create" },
            startedAt,
            result
          )
        );
      },
      knowledge_contribution_create: async (args, { request }) => {
        const headers = innerHeaders(request, "content-type");
        const inner = new Request(
          new URL("/api/v1/knowledge/contributions", request.url),
          {
            method: "POST",
            headers,
            body: JSON.stringify(args),
            signal: request.signal,
          }
        );
        return responseToResult(await createContribution(inner, sessionUser));
      },
    },
  };
}
