// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/_ports`
 * Purpose: Operator MCP ports delegating the 13 read tools to existing GET routes (or `createKnowledgeSearchPort`) and the 7 write tools to existing write handlers.
 * Scope: Delegation only. Preserves auth and forwarded headers cleanly, preserves operator's existing work-item/artifact terminal log events, and never truncates bodies.
 * Invariants:
 *   - BOUNDED_MCP_READS: route-backed reads call each route's own GET handler (`MCP_READ_ROUTES`); `knowledge_search` validates `limit` `1..20` (default `20`), supports cross-domain BM25F search, and omits `content`.
 *   - HEADER_FIDELITY: `innerHeaders` (`stripOuterMcpHeaders`) deletes outer POST/MCP headers, keeps `authorization` iff present (so cookie callers remain `"session"` in `agent/me`, `countAgentRead`, and `handleCreate`), and keeps `cookie`, `host`, `x-forwarded-host`, `x-forwarded-proto` (for `cognition` `NO_INTERNAL_BIND_ADDR`).
 *   - DIRECT_CALLER_ATTRIBUTION: write ports pass `attribution.actorUserId` and `sessionUser`; tool arguments never name the actor.
 *   - PRESERVED_TERMINAL_EVENTS: `workItemsWriteErrorResponse` runs with `work.items.create`/`work.items.patch` routeIds and `respond` runs with `work.items.artifacts.create`.
 * Side-effects: IO (in-process route handlers, Doltgres reads/writes through existing facades)
 * Links: https://cognidao.org/knowledge/operator-node-mcp-design, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @internal
 */

import {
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
  attachDidYouMean,
  createKnowledgeSearchPort,
  isSkillEntry,
  KnowledgeSearchArgsSchema,
  MCP_READ_ROUTES,
  type NodeMcpReadPort,
  type NodeMcpToolResult,
  narrowToSkills,
  normalizeContributionAuthzError,
  normalizeKnowledgeId,
  projectCognitionEnvelope,
  type RouteBackedReadToolName,
  stripOuterMcpHeaders,
} from "@cogni-dao/node-mcp";
import { NextRequest, type NextResponse } from "next/server";
import {
  createWorkItem,
  patchWorkItem,
} from "@/app/_facades/work/items.server";
import { getContainer } from "@/bootstrap/container";
import type { NodeMcpPorts } from "@/mcp/server";
import type { RequestContext } from "@/shared/observability";
import { GET as agentMe } from "../agent/me/route";
import { GET as citationsLinks } from "../citations/[id]/route";
import { GET as cognition } from "../cognition/route";
import { GET as knowledgeGet } from "../knowledge/[id]/route";
import {
  handleAppendCommit as appendContributionCommit,
  handleClose as closeContribution,
  handleCreate as createContribution,
  handleDiff as diffContribution,
  handleGetById as getContributionById,
  handleListCommits as listContributionCommits,
  handleMerge as mergeContribution,
} from "../knowledge/contributions/_handlers";
import { GET as contributionsList } from "../knowledge/contributions/route";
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
    knowledge_citations: citationsLinks as RouteGet,
    skill_list: cognition as RouteGet,
    skill_read: knowledgeGet as RouteGet,
    work_item_list: workSummaries as RouteGet,
    work_item_read: workItemGet as RouteGet,
    goal_list: goals as RouteGet,
    knowledge_contribution_list: contributionsList as RouteGet,
  };

/** Preserve `authorization` iff present plus `cookie`, `host`, `x-forwarded-host`, `x-forwarded-proto`; drop outer POST/MCP headers. */
export const innerHeaders = stripOuterMcpHeaders;

async function readThroughRoute(
  name: RouteBackedReadToolName,
  args: Record<string, unknown>,
  request: Request
): Promise<NodeMcpToolResult> {
  const isKnowledgeRead =
    name === "knowledge_read" ||
    name === "skill_read" ||
    name === "knowledge_citations";
  const id =
    typeof args.id === "string"
      ? isKnowledgeRead
        ? normalizeKnowledgeId(args.id)
        : args.id
      : undefined;
  const routePath =
    name === "knowledge_read"
      ? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}?include=links`
      : name === "skill_read"
        ? `/api/v1/knowledge/${encodeURIComponent(id ?? "")}`
        : MCP_READ_ROUTES[name](args);
  const url = new URL(routePath, request.url);
  const headers = innerHeaders(request, "accept");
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

export { KnowledgeSearchArgsSchema };

const getKnowledgeStore = () => getContainer().knowledgeStorePort;

export const knowledgeSearch: NodeMcpReadPort = createKnowledgeSearchPort({
  getStore: getKnowledgeStore,
});

function contributionPostRequest(
  request: Request,
  path: string,
  body: unknown
): Request {
  return new Request(new URL(path, request.url), {
    method: "POST",
    headers: innerHeaders(request, "content-type"),
    body: JSON.stringify(body),
    signal: request.signal,
  });
}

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
      knowledge_search: createKnowledgeSearchPort({
        getStore: getKnowledgeStore,
        log: ctx.log,
        reqId: ctx.reqId,
      }),
      knowledge_read: async (args, { request }) => {
        const result = await readThroughRoute("knowledge_read", args, request);
        return result.status === 404
          ? attachDidYouMean(result, args.id, getKnowledgeStore)
          : result;
      },
      knowledge_citations: viaRoute("knowledge_citations"),
      skill_list: async (args, { request }) => {
        const result = await readThroughRoute("skill_list", args, request);
        return result.status === 200
          ? { status: 200, body: narrowToSkills(result.body) }
          : result;
      },
      skill_read: async (args, { request }) => {
        const normalizedId =
          typeof args.id === "string" ? normalizeKnowledgeId(args.id) : args.id;
        const result = await readThroughRoute("skill_read", args, request);
        if (result.status === 200 && !isSkillEntry(result.body)) {
          return {
            status: 404,
            body: {
              error: "not_a_skill",
              id: normalizedId,
              action: "List skills with skill_list.",
            },
          };
        }
        return result.status === 404
          ? attachDidYouMean(result, args.id, getKnowledgeStore)
          : result;
      },
      work_item_list: viaRoute("work_item_list"),
      work_item_read: viaRoute("work_item_read"),
      goal_list: viaRoute("goal_list"),
      knowledge_contribution_list: viaRoute("knowledge_contribution_list"),
      knowledge_contribution_read: async (args) => {
        const contributionId = String(args.id ?? "");
        const include = Array.isArray(args.include) ? args.include : [];
        const baseRes = await getContributionById(contributionId, sessionUser);
        const baseBody = await baseRes.json().catch(() => null);
        if (baseRes.status !== 200) {
          return { status: baseRes.status, body: baseBody };
        }
        const out: Record<string, unknown> =
          baseBody && typeof baseBody === "object" && !Array.isArray(baseBody)
            ? { ...(baseBody as Record<string, unknown>) }
            : { contribution: baseBody };
        if (include.includes("diff")) {
          const diffRes = await diffContribution(contributionId, sessionUser);
          const diffBody = await diffRes.json().catch(() => null);
          if (diffRes.status !== 200) {
            return { status: diffRes.status, body: diffBody };
          }
          out.diff = diffBody;
        }
        if (include.includes("commits")) {
          const commitsRes = await listContributionCommits(
            contributionId,
            sessionUser
          );
          const commitsBody = await commitsRes.json().catch(() => null);
          if (commitsRes.status !== 200) {
            return { status: commitsRes.status, body: commitsBody };
          }
          out.commits = commitsBody;
        }
        return { status: 200, body: out };
      },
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
        return responseToResult(
          await createContribution(
            contributionPostRequest(
              request,
              "/api/v1/knowledge/contributions",
              args
            ),
            sessionUser
          )
        );
      },
      knowledge_contribution_commit: async ({ id, ...body }, { request }) => {
        const contributionId = String(id ?? "");
        return responseToResult(
          await appendContributionCommit(
            contributionPostRequest(
              request,
              `/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/commits`,
              body
            ),
            contributionId,
            sessionUser
          )
        );
      },
      knowledge_contribution_close: async ({ id, ...body }, { request }) => {
        const contributionId = String(id ?? "");
        const response = await closeContribution(
          contributionPostRequest(
            request,
            `/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/close`,
            body
          ),
          contributionId,
          sessionUser
        );
        return normalizeContributionAuthzError(
          response.status,
          await response.json().catch(() => null),
          "knowledge.contributions.close"
        );
      },
      knowledge_contribution_merge: async ({ id, ...body }, { request }) => {
        const contributionId = String(id ?? "");
        const response = await mergeContribution(
          contributionPostRequest(
            request,
            `/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/merge`,
            body
          ),
          contributionId,
          sessionUser
        );
        return normalizeContributionAuthzError(
          response.status,
          await response.json().catch(() => null),
          "knowledge.contributions.merge"
        );
      },
    },
  };
}
