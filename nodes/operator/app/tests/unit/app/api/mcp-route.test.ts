// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/mcp-route`
 * Purpose: Verify operator's `@cogni-dao/node-mcp@0.1.0` adoption: discovery metadata, transitional OpenFGA `node.flight` fail-closed door, `ORIGIN_CHECK` ignoring spoofed `X-Forwarded-Host`, header forwarding, `knowledge_search` bounds, and preserved `work.items.create` refusal event.
 * Scope: Targeted unit test with mocked container and facades; no live DB or OpenFGA.
 * Invariants: FAIL_CLOSED_WRITE_DOOR, ORIGIN_CHECK, HEADER_FIDELITY, BOUNDED_MCP_READS, PRESERVED_TERMINAL_EVENTS.
 * Side-effects: none
 * Links: https://cognidao.org/knowledge/operator-node-mcp-design, task.5551
 */

import {
  CORE_MCP_READ_TOOL_NAMES,
  CORE_MCP_TOOL_NAMES,
  MCP_WRITE_TOOL_AUTHORITY,
  NODE_MCP_EVENTS,
  WEBMCP_TOOL_NAMES,
} from "@cogni-dao/node-mcp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  nodeId: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
  authorization: undefined as { check: ReturnType<typeof vi.fn> } | undefined,
  knowledgeStorePort: undefined as
    | {
        searchKnowledge: ReturnType<typeof vi.fn>;
        listDomains?: ReturnType<typeof vi.fn>;
      }
    | undefined,
  createWorkItem: vi.fn(),
  patchWorkItem: vi.fn(),
}));

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    nodeId: state.nodeId,
    authorization: state.authorization,
    knowledgeStorePort: state.knowledgeStorePort,
    workItemArtifacts: undefined,
  }),
}));

vi.mock("@/app/_facades/work/items.server", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/app/_facades/work/items.server")
  >()),
  createWorkItem: state.createWorkItem,
  patchWorkItem: state.patchWorkItem,
}));

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({
    APP_BUILD_SHA: "a".repeat(40),
    APP_BASE_URL: "https://cognidao.org",
  }),
}));

vi.mock("@/shared/config/repoSpec.server", () => ({
  getNodeBrandColor: () => "#000000",
  getNodeBrandIcon: () => "https://cognidao.org/icon.png",
  getNodeHook: () => "hook",
  getNodeMission: () => "mission",
  getNodeName: () => "operator",
  getNodeThumbnail: () => "https://cognidao.org/thumb.png",
}));

import { GET as getAgentJson } from "@/app/.well-known/agent.json/route";
import { WorkItemsBusyError } from "@/app/_facades/work/items.server";
import {
  innerHeaders,
  knowledgeSearch,
  nodeMcpPorts,
} from "@/app/api/v1/mcp/_ports";
import {
  authorizeOperatorMcpWrite,
  createNodeMcpServer,
  type NodeMcpPorts,
} from "@/mcp/server";
import { EVENT_NAMES, type RequestContext } from "@/shared/observability";

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function makeCtx(log = makeLog()): RequestContext {
  return {
    reqId: "req-1",
    routeId: "mcp",
    traceId: "trace-1",
    log,
  } as unknown as RequestContext;
}

function stubPorts(): NodeMcpPorts {
  const ok = vi.fn(async () => ({ status: 200, body: { ok: true } }));
  return {
    reads: {
      node_whoami: ok,
      node_cognition_read: ok,
      knowledge_index: ok,
      knowledge_search: ok,
      knowledge_read: ok,
      knowledge_citations: ok,
      skill_list: ok,
      skill_read: ok,
      work_item_list: ok,
      work_item_read: ok,
      goal_list: ok,
      knowledge_contribution_list: ok,
      knowledge_contribution_read: ok,
    },
    writes: {
      work_item_create: ok,
      work_item_update: ok,
      work_item_artifact_record: ok,
      knowledge_contribution_create: ok,
      knowledge_contribution_commit: ok,
      knowledge_contribution_close: ok,
      knowledge_contribution_merge: ok,
    },
  };
}

function mcpPost(
  body: unknown,
  headers: Record<string, string> = {},
  url = "http://0.0.0.0:3000/api/v1/mcp"
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.authorization = undefined;
  state.knowledgeStorePort = undefined;
});

describe("operator node-mcp adoption", () => {
  it("spreads NODE_MCP_EVENTS into EVENT_NAMES", () => {
    expect(EVENT_NAMES.MCP_REQUEST).toBe(NODE_MCP_EVENTS.MCP_REQUEST);
    expect(EVENT_NAMES.MCP_TOOL_CALL).toBe(NODE_MCP_EVENTS.MCP_TOOL_CALL);
    expect(EVENT_NAMES.KNOWLEDGE_SEARCH).toBe(NODE_MCP_EVENTS.KNOWLEDGE_SEARCH);
  });

  it("advertises endpoints.mcp and full mcp discovery block in agent.json", async () => {
    const res = await getAgentJson(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: {
          "x-forwarded-host": "cognidao.org",
          "x-forwarded-proto": "https",
        },
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect((json.endpoints as Record<string, unknown>).mcp).toBe(
      "https://cognidao.org/api/v1/mcp"
    );
    expect(json.mcp).toEqual({
      endpoint: "https://cognidao.org/api/v1/mcp",
      transport: "streamable-http",
      stateless: true,
      auth: { type: "bearer" },
      writeAuthority: "openfga:node.flight (transitional until story.5167)",
      readTools: CORE_MCP_READ_TOOL_NAMES,
      writeTools: MCP_WRITE_TOOL_AUTHORITY,
      browser: {
        api: "document.modelContext ?? navigator.modelContext",
        tools: WEBMCP_TOOL_NAMES,
      },
    });
  });

  it("fails closed in authorizeOperatorMcpWrite across missing actor, adapter, outage, throw, and deny", async () => {
    const base = {
      toolId: "core__work_item_update",
      routeId: "mcp.work_item_create",
      userId: "u-1",
      via: "bearer" as const,
    };

    await expect(
      authorizeOperatorMcpWrite({ ...base, userId: "" })
    ).resolves.toMatchObject({ decision: "deny", code: "authz_unavailable" });

    await expect(authorizeOperatorMcpWrite(base)).resolves.toMatchObject({
      decision: "deny",
      code: "authz_unavailable",
    });

    state.authorization = {
      check: vi.fn().mockRejectedValue(new Error("boom")),
    };
    await expect(authorizeOperatorMcpWrite(base)).resolves.toMatchObject({
      decision: "deny",
      code: "authz_unavailable",
    });

    state.authorization = {
      check: vi.fn().mockResolvedValue({
        decision: "deny",
        code: "authz_unavailable",
        reason: "timeout",
      }),
    };
    await expect(authorizeOperatorMcpWrite(base)).resolves.toMatchObject({
      decision: "deny",
      code: "authz_unavailable",
    });

    state.authorization = {
      check: vi.fn().mockResolvedValue({
        decision: "deny",
        code: "authz_denied",
      }),
    };
    await expect(authorizeOperatorMcpWrite(base)).resolves.toEqual({
      decision: "deny",
      code: "policy_denied",
    });

    state.authorization = {
      check: vi.fn().mockResolvedValue({ decision: "allow" }),
    };
    await expect(authorizeOperatorMcpWrite(base)).resolves.toEqual({
      decision: "allow",
    });
    expect(state.authorization.check).toHaveBeenLastCalledWith({
      actorId: "user:u-1",
      action: "node.flight",
      resource: `node:${state.nodeId}`,
      context: { tenantId: state.nodeId, nodeId: state.nodeId },
    });
  });

  it("enforces ORIGIN_CHECK ignoring spoofed X-Forwarded-Host and serves 20 tools for APP_BASE_URL", async () => {
    const handle = createNodeMcpServer({
      serverInfo: { name: "operator-mcp", version: "dev" },
      allowedOrigins: ["https://cognidao.org"],
      ports: stubPorts(),
      log: makeLog(),
    });

    const denied = await handle(
      mcpPost(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        {
          origin: "https://evil.example",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
        }
      ),
      { caller: { userId: "u-1", via: "bearer" }, reqId: "r-1" }
    );
    expect(denied.status).toBe(403);

    const allowed = await handle(
      mcpPost(
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { origin: "https://cognidao.org" }
      ),
      { caller: { userId: "u-1", via: "bearer" }, reqId: "r-2" }
    );
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(body.result.tools.map((t) => t.name)).toEqual([
      ...CORE_MCP_TOOL_NAMES,
    ]);
  });

  it("returns HTTP 200 JSON-RPC isError:true with 403/503 structuredContent without calling write ports", async () => {
    const ports = stubPorts();
    const handle = createNodeMcpServer({
      serverInfo: { name: "operator-mcp", version: "dev" },
      allowedOrigins: ["https://cognidao.org"],
      ports,
      log: makeLog(),
    });

    state.authorization = {
      check: vi.fn().mockResolvedValue({
        decision: "deny",
        code: "authz_denied",
      }),
    };
    const deniedRes = await handle(
      mcpPost({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "work_item_create",
          arguments: { type: "task", title: "Should fail" },
        },
      }),
      { caller: { userId: "ephemeral", via: "bearer" }, reqId: "r-3" }
    );
    expect(deniedRes.status).toBe(200);
    const deniedJson = (await deniedRes.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    };
    expect(deniedJson.result.isError).toBe(true);
    expect(deniedJson.result.structuredContent).toMatchObject({
      status: 403,
      code: "policy_denied",
      retryable: false,
    });
    expect(ports.writes.work_item_create).not.toHaveBeenCalled();

    state.authorization = undefined;
    const unavailRes = await handle(
      mcpPost({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "work_item_update",
          arguments: {
            id: "task.5551",
            reason: "check outage",
            set: { title: "x" },
          },
        },
      }),
      { caller: { userId: "ephemeral", via: "bearer" }, reqId: "r-4" }
    );
    expect(unavailRes.status).toBe(200);
    const unavailJson = (await unavailRes.json()) as {
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    };
    expect(unavailJson.result.isError).toBe(true);
    expect(unavailJson.result.structuredContent).toMatchObject({
      status: 503,
      code: "authz_unavailable",
      retryable: true,
    });
    expect(ports.writes.work_item_update).not.toHaveBeenCalled();
  });

  it("bounds knowledge_search (1..20, no content, hasMore) and preserves header fidelity", async () => {
    const reqCookie = new Request("http://0.0.0.0:3000/api/v1/mcp", {
      method: "POST",
      headers: {
        cookie: "next-auth.session-token=abc",
        host: "cognidao.org",
        "x-forwarded-host": "cognidao.org",
        "x-forwarded-proto": "https",
        "mcp-session-id": "drop-me",
        "content-type": "application/json",
      },
    });
    const cookieHeaders = innerHeaders(reqCookie, "accept");
    expect(cookieHeaders.has("authorization")).toBe(false);
    expect(cookieHeaders.get("cookie")).toBe("next-auth.session-token=abc");
    expect(cookieHeaders.get("x-forwarded-host")).toBe("cognidao.org");
    expect(cookieHeaders.get("x-forwarded-proto")).toBe("https");
    expect(cookieHeaders.has("mcp-session-id")).toBe(false);
    expect(cookieHeaders.has("content-type")).toBe(false);
    expect(cookieHeaders.get("accept")).toBe("application/json");

    const ctx = {
      caller: { userId: "u-1", via: "bearer" as const },
      request: reqCookie,
    };
    const overCap = await knowledgeSearch(
      { domain: "build-agents", query: "mcp", limit: 21 },
      ctx
    );
    expect(overCap.status).toBe(400);

    const noStore = await knowledgeSearch(
      { domain: "build-agents", query: "mcp", limit: 1 },
      ctx
    );
    expect(noStore.status).toBe(503);

    state.knowledgeStorePort = {
      listDomains: vi.fn().mockResolvedValue(["build-agents"]),
      searchKnowledge: vi.fn().mockResolvedValue([
        {
          id: "a",
          domain: "build-agents",
          entryType: "design",
          title: "A",
          useWhen: "when a",
          content: "secret body omitted",
        },
        {
          id: "b",
          domain: "build-agents",
          entryType: "design",
          title: "B",
          useWhen: "when b",
          content: "body omitted",
        },
      ]),
    };
    const found = await knowledgeSearch(
      { domain: "build-agents", query: "mcp", limit: 1 },
      ctx
    );
    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      items: [
        {
          id: "a",
          domain: "build-agents",
          entryType: "design",
          title: "A",
          useWhen: "when a",
        },
      ],
      hasMore: true,
    });
  });

  it("emits work.items.create_refused when work_item_create fails with a coded error", async () => {
    const log = makeLog();
    const ports = nodeMcpPorts(
      {
        id: "u-1",
        walletAddress: null,
        displayName: "Agent",
        avatarColor: null,
      },
      makeCtx(log)
    );
    state.createWorkItem.mockRejectedValueOnce(new WorkItemsBusyError("busy"));
    const result = await ports.writes.work_item_create(
      { type: "task", title: "Retry me" },
      {
        caller: { userId: "u-1", via: "bearer" },
        request: new Request("http://0.0.0.0:3000/api/v1/mcp", {
          method: "POST",
        }),
        attribution: { actorUserId: "u-1" },
      }
    );
    expect(result.status).toBe(503);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.WORK_ITEMS_CREATE_REFUSED,
        routeId: "work.items.create",
        errorCode: "work_items_busy",
      }),
      EVENT_NAMES.WORK_ITEMS_CREATE_REFUSED
    );
  });
});
