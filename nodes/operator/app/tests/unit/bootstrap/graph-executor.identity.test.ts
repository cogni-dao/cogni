// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/graph-executor.identity`
 * Purpose: Exercise canonical launch admission against durable run facts and catalog identity.
 * Scope: Real launcher, ALS and principal resolver; fake ledger/store I/O only.
 * Invariants: Missing/mismatched ledger facts never invoke an executor; requester never becomes actor.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/activity-attribution, story.0085
 * @internal
 */
import { readFileSync } from "node:fs";
import type { ToolSourcePort } from "@cogni/ai-core";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared";
import { CORE_TOOL_BUNDLE } from "@cogni/operator-ai-tools";
import { LANGGRAPH_CATALOG } from "@cogni/operator-graphs";
import { GRAPH_RUN_KINDS, type GraphRun } from "@cogni/scheduler-core";
import {
  edoDecideContract,
  CORE_TOOL_BUNDLE as RELEASED_TOOLS,
  toBoundToolRuntime,
} from "@cogni/shared-ai-tools";
import { runAttribution } from "@cogni/work-items";
import {
  type AgentGrantsStore,
  resolveInternalPrincipal,
} from "@cogni-dao/agent-grants";
import { createLangGraphInProcProvider } from "@cogni-dao/langgraph-graphs/inproc";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getExecutionScope,
  runInScope,
} from "@/adapters/server/ai/execution-scope";
import { runGraphWithScope } from "@/bootstrap/graph-executor.factory";
import type { GraphExecutorPort, GraphRunRequest, LlmService } from "@/ports";

const host = vi.hoisted(() => ({
  getRun: vi.fn(),
  principal: vi.fn(),
  log: { error: vi.fn() },
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    graphRunRepository: { getRunByRunId: host.getRun },
    log: host.log,
  }),
  resolveServiceDb: () => ({ $client: {} }),
}));
vi.mock("@/adapters/server", () => ({}));

const req: GraphRunRequest = {
  runId: "durable-run",
  graphId: "langgraph:cogni",
  modelRef: { providerKey: "platform", modelId: "fixture" },
  messages: [],
};
const log = { warn: vi.fn() };
const ledger = (patch: Partial<GraphRun> = {}) => ({
  runId: req.runId,
  graphId: req.graphId,
  runKind: "system_scheduled",
  ...patch,
});
function launch(requester?: string, graphId = req.graphId) {
  const mutate = vi.fn();
  const slug = LANGGRAPH_CATALOG[graphId.slice("langgraph:".length)]?.principal;
  const released = RELEASED_TOOLS.find(
    (t) => t.contract.name === edoDecideContract.name
  );
  if (!released) throw new Error("Released EDO contract required");
  const runtime = {
    ...toBoundToolRuntime(released),
    validateInput: (input: unknown) => input,
    validateOutput: (output: unknown) => output,
    redact: (output: unknown) => output,
    exec: async () => {
      mutate(runAttribution(getExecutionScope(), log));
      return {};
    },
  };
  const tools: ToolSourcePort = {
    getBoundTool: (id) => (id === edoDecideContract.name ? runtime : undefined),
    hasToolId: (id) => id === edoDecideContract.name,
    listToolSpecs: () => [runtime.spec],
  };
  // The released provider, not the launcher or this fixture, owns admission and guard.runAs.
  const provider = createLangGraphInProcProvider({
    catalog: {
      [graphId.slice("langgraph:".length)]: {
        displayName: "Identity fixture",
        description: "Exercise the actual provider identity owner",
        toolIds: [edoDecideContract.name],
        requiredToolIds: [edoDecideContract.name],
        ...(slug ? { principal: slug } : {}),
        graphFactory: ({ tools }) => ({
          invoke: async (input, config) => {
            const receipt = await tools[0]?.invoke(
              {
                id: "decision",
                domain: "strategy",
                title: "Decide",
                content: "Evidence",
                sourceType: "agent",
                derivesFromHypothesisId: "goal",
              },
              config
            );
            expect(JSON.parse(receipt as string)).not.toHaveProperty("error");
            return input;
          },
        }),
      },
    },
    toolBundle: [released],
    tools,
    completion: {
      executeCompletionUnit: () => {
        throw new Error("No model call expected");
      },
    },
    authority: {
      resolvePrincipal: (slug) =>
        resolveInternalPrincipal(
          {
            findInternalPrincipal: host.principal,
          } as unknown as AgentGrantsStore,
          slug
        ),
      guardDeps: {
        withStore: async (run) =>
          run({
            hasLiveRole: async () => true,
            liveScopes: async (_id: string, scopes: readonly string[]) =>
              scopes,
          } as unknown as AgentGrantsStore),
        adminCheck: async () => "allow",
      },
    },
    scope: {
      current: () => {
        const scope = getExecutionScope();
        return {
          accountId: scope.billing.billingAccountId,
          subjectUserId: scope.subjectUserId,
          runAs: (identity, fn) =>
            runInScope({ ...getExecutionScope(), ...identity }, fn),
        };
      },
    },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const execute = vi.fn((request: GraphRunRequest) => {
    expect(getExecutionScope().principalId).toBeUndefined();
    return provider.runGraph(request);
  });
  const executor: GraphExecutorPort = { runGraph: execute };
  const result = runGraphWithScope({
    executor,
    req: { ...req, graphId, ...{ runKind: "user_immediate" } },
    ...(requester
      ? { ctx: { actorUserId: requester, requestId: "request" } }
      : {}),
    billing: { billingAccountId: "payer", virtualKeyId: "key" },
    llmService: {} as LlmService,
    usageSource: "litellm",
    nodeId: "operator",
  });
  const events: import("@cogni/ai-core").AiEvent[] = [];
  const final = (async () => {
    for await (const event of result.stream) events.push(event);
    return result.final;
  })();
  return {
    execute,
    mutate,
    result: {
      ...result,
      stream: (async function* () {
        await final;
        yield* events;
      })(),
      final,
    },
  };
}

describe("durable run identity admission (story.0085)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.getRun.mockResolvedValue(ledger());
    host.principal.mockImplementation(async (slug) => ({
      userId: `seeded-${slug}`,
    }));
  });

  it.each([
    ["missing ledger", null],
    ["different graph", ledger({ graphId: "langgraph:brain" })],
    ["different run", ledger({ runId: "other" })],
    ["missing kind", ledger({ runKind: null })],
    ["invalid kind", { ...ledger(), runKind: "caller_invented" }],
  ])("%s refuses before mutation and completes its stream", async (_name, record) => {
    host.getRun.mockResolvedValue(record);
    const { execute, mutate, result } = launch("human");
    expect(await result.final).toMatchObject({ ok: false, error: "internal" });
    const events = [];
    for await (const event of result.stream) events.push(event);
    expect(events).toEqual([
      { type: "error", error: "internal" },
      { type: "done" },
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(host.principal).not.toHaveBeenCalled();
  });

  it.each(
    GRAPH_RUN_KINDS
  )("uses actual %s ledger attribution and a separate requester", async (kind) => {
    host.getRun.mockResolvedValue(ledger({ runKind: kind }));
    const { mutate, result } = launch("human");
    expect(await result.final).toMatchObject({ ok: true });
    expect(mutate).toHaveBeenCalledWith({
      actor: "seeded-node-ai",
      requestedBy: "human",
      run: { id: req.runId, kind },
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    COGNI_SYSTEM_PRINCIPAL_USER_ID,
  ])("subjectless/system-owned launches omit requester: %s", async (requester) => {
    const { mutate, result } = launch(requester);
    expect(await result.final).toMatchObject({ ok: true });
    expect(mutate).toHaveBeenCalledWith({
      actor: "seeded-node-ai",
      run: { id: req.runId, kind: "system_scheduled" },
    });
  });

  it("a missing seed never substitutes the requester for the actor", async () => {
    host.principal.mockResolvedValue(null);
    const { mutate, result } = launch("human");
    expect(await result.final).toMatchObject({
      ok: true,
      structuredOutput: { receipt: { code: "policy_denied" } },
    });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("leaves principal-store outages to the shared admission receipt", async () => {
    host.principal.mockRejectedValue(new Error("store unavailable"));
    const { execute, mutate, result } = launch("human");
    const events = [];
    for await (const event of result.stream) events.push(event);
    expect(await result.final).toMatchObject({
      ok: true,
      structuredOutput: { receipt: { code: "authz_unavailable" } },
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === "assistant_final")).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("binds Operating Review to its own seeded identity", async () => {
    host.getRun.mockResolvedValue(
      ledger({ graphId: "langgraph:operating-review" })
    );
    const { mutate, result } = launch("human", "langgraph:operating-review");
    expect(await result.final).toMatchObject({ ok: true });
    expect(host.principal).toHaveBeenCalledWith("operating-review");
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: "seeded-operating-review",
        requestedBy: "human",
      })
    );
  });

  it("every catalog writer has a node-owned seed and grants stay separate", () => {
    const sql = readFileSync(
      new URL(
        "../../../src/adapters/server/db/migrations/0073_operator_internal_principals.sql",
        import.meta.url
      ),
      "utf8"
    );
    const slugs = [
      ...(
        sql.match(/FOREACH principal_slug IN ARRAY ARRAY\[([^\]]+)\]/)?.[1] ??
        ""
      ).matchAll(/'([^']+)'/g),
    ].map((m) => m[1]);
    const mutatingIds = new Set(
      CORE_TOOL_BUNDLE.filter(
        (tool) => tool.contract.effect !== "read_only"
      ).map((tool) => tool.contract.name)
    );
    const writers = Object.entries(LANGGRAPH_CATALOG).filter(([, entry]) =>
      entry.toolIds.some((id) => mutatingIds.has(id))
    );
    expect(writers.map(([id]) => id).sort()).toEqual([
      "autoresearch-registry-swarm",
      "autoresearch-single-lane",
      "autoresearch-syntropy-loop",
      "brain",
      "cogni",
      "operating-review",
      "work-prioritizer",
    ]);
    for (const [, entry] of writers) expect(slugs).toContain(entry.principal);
    expect(sql).toMatch(/INSERT INTO "users"/);
    expect(sql).toMatch(/INSERT INTO "agent_principals"/);
    expect(sql).not.toMatch(/INSERT INTO "agent_roles"|\bGRANT\b|ON CONFLICT/i);
  });
});
