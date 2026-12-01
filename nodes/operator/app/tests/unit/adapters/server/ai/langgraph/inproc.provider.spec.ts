// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/ai/langgraph/inproc.provider`
 * Purpose: Exercise the real released provider with Operator factories, source readers and FGA policy.
 * Scope: Scripted model and capability IO only; no local runner/guard mocks or external calls.
 * Invariants: OPERATOR_CATALOG_IS_LOCAL; PER_CALL_IDENTITY; REMOTE_FAILURE_IS_TERMINAL; REVIEW_CAPS_RETAINED.
 * Side-effects: none beyond in-memory test receipts.
 * Links: story.0085, inproc.provider.ts
 * @internal
 */
import type {
  AiEvent,
  BoundToolRuntime,
  ToolInvocationContext,
  ToolSourcePort,
} from "@cogni/ai-core";
import { AiExecutionError } from "@cogni/ai-core";
import { FakeAuthorizationAdapter } from "@cogni/authorization-core";
import { InternalGraphRunOutputSchema } from "@cogni/node-contracts";
import {
  createNodeCodeListImplementation,
  createNodeCodeReadImplementation,
  type NodeCodeCapability,
  nodeCodeListContract,
  nodeCodeReadContract,
  toBoundToolRuntime,
} from "@cogni/operator-ai-tools";
import { LANGGRAPH_CATALOG } from "@cogni/operator-graphs";
import type { AgentGrantsStore, GuardDeps } from "@cogni-dao/agent-grants";
import { INPROC_EVENTS } from "@cogni-dao/langgraph-graphs/inproc";
import { describe, expect, it, vi } from "vitest";
import {
  type ExecutionScope,
  getExecutionScope,
  runInScope,
} from "@/adapters/server/ai/execution-scope";
import {
  type CompletionUnitAdapter,
  graphReportDelta,
  graphReportLogFields,
  LangGraphInProcProvider,
  type SubjectGroundingLoader,
  selectArchitectEntryId,
} from "@/adapters/server/ai/langgraph/inproc.provider";
import { operatorToolAuthorization } from "@/adapters/server/ai/langgraph/operator-tool-authorization";
import {
  boundStructuredOutput,
  cachedRunResponse,
} from "@/app/api/internal/graphs/[graphId]/runs/route";
import { OPERATOR_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { createNodeCodeCapability } from "@/bootstrap/capabilities/node-code";
import { assembleAssistantMessage } from "@/features/ai/services/assemble-assistant-message";
import type { CompletionFinalResult, GraphRunRequest } from "@/ports";
import { EVENT_NAMES } from "@/shared/observability";

const codeTransport = vi.hoisted(() => ({
  read: vi.fn<NodeCodeCapability["read"]>(),
  list: vi.fn<NodeCodeCapability["list"]>(),
}));
// The capability, scope and principal/delegation checks are real. Only GitHub IO is replaced.
vi.mock("@/adapters/server", async () => ({
  ...(await import("@/adapters/server/ai/execution-scope")),
  ...(await import("@/adapters/server/ai/run-node-authorization")),
  REVIEW_NODE_CODE_POLICY: {},
  GitHubVcsAdapter: class {
    nodeCodeReader() {
      return codeTransport;
    }
  },
}));

vi.mock("@/shared/config", async (original) => ({
  ...(await original<typeof import("@/shared/config")>()),
  findServiceLinkTarget: (nodeId: string) =>
    nodeId === "reviewed"
      ? { nodeId, origin: "https://reviewed.example", alias: "reviewed" }
      : undefined,
}));

const source = {
  nodeId: "reviewed",
  origin: "https://reviewed.example",
  mission: {
    content: "Selected mission",
    sourceRef: "owner/repo@base:.cogni/repo-spec.yaml#intent.mission",
    buildSha: "operator-build",
  },
  governingIndex: [
    {
      id: "reviewed-architect",
      domain: "build-core",
      entryType: "skill",
      useWhen: "designing",
    },
  ],
  architect: {
    id: "reviewed-architect",
    content: "Selected architect body",
    sourceRef: "hub:reviewed:reviewed-architect",
  },
};
const subject = {
  nodeId: "reviewed",
  owner: "owner",
  repo: "repo",
  baseSha: "base",
  headSha: "head",
};
const success = (
  content: string,
  toolCalls?: Extract<CompletionFinalResult, { ok: true }>["toolCalls"]
): CompletionFinalResult => ({
  ok: true,
  requestId: "completion",
  content,
  finishReason: "stop",
  usage: { promptTokens: 11, completionTokens: 7 },
  ...(toolCalls ? { toolCalls } : {}),
});
const call = (id: string, name: string, args: object) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});
const decision = {
  id: "decision-one",
  domain: "strategy",
  title: "One decision",
  content: "Evidence from goal-one",
  derivesFromHypothesisId: "goal-one",
  sourceType: "agent",
};
const paidUsage: Extract<AiEvent, { type: "usage_report" }> = {
  type: "usage_report",
  fact: {
    runId: "run",
    attempt: 0,
    usageUnitId: "paid-code-call",
    source: "litellm",
    executorType: "inproc",
    graphId: "langgraph:pr-review",
    inputTokens: 11,
    outputTokens: 7,
    costUsd: 0.001,
  },
};

function fixture(
  options: {
    graph?: string;
    replies?: CompletionFinalResult[];
    reportUsage?: boolean;
    missingPrincipal?: boolean;
    granted?: boolean;
    authorityUnavailable?: boolean;
    principalLookupUnavailable?: boolean;
    nodeOrigin?: string;
    omitPolicyId?: string;
    subjectUserId?: string | null;
    loader?: SubjectGroundingLoader;
    onTool?: (id: string) => void | Promise<void>;
  } = {}
) {
  const pending = [...(options.replies ?? [success("Completed")])];
  const completion = vi.fn<CompletionUnitAdapter["executeCompletionUnit"]>(
    () => {
      const final = pending.shift();
      if (!final) throw new Error("unscripted model call");
      return {
        stream: (async function* () {
          if (options.reportUsage) yield paidUsage;
        })(),
        final: Promise.resolve(final),
      };
    }
  );
  const effects: Array<{
    id: string;
    args: unknown;
    context: ToolInvocationContext;
    scope: ExecutionScope;
  }> = [];
  const runtimes = new Map<string, BoundToolRuntime>(
    OPERATOR_CORE_TOOL_BUNDLE.map((t) => [
      t.contract.name,
      {
        ...toBoundToolRuntime(t),
        validateInput: (v: unknown) => v,
        validateOutput: (v: unknown) => v,
        redact: (v: unknown) => v,
        exec: async (args: unknown, context: ToolInvocationContext) => {
          const id = t.contract.name;
          effects.push({ id, args, context, scope: getExecutionScope() });
          await options.onTool?.(id);
          if (id === "core__goal_list")
            return {
              goals: [{ id: "goal-one", title: "Goal", content: "Outcome" }],
            };
          if (id === "core__edo_decide")
            return { entry: { id: "decision-one" }, committed: true };
          return {
            complete: true,
            content: "Source text",
            nodeId: "reviewed",
            citation: "repo:owner/repo@head:file.ts",
          };
        },
      },
    ])
  );
  const tools: ToolSourcePort = {
    getBoundTool: (id) => runtimes.get(id),
    hasToolId: (id) => runtimes.has(id),
    listToolSpecs: () => [...runtimes.values()].map((t) => t.spec),
  };
  let granted = options.granted ?? true;
  const hasLiveRole = vi.fn(async () => granted);
  const store = {
    findInternalPrincipal: vi.fn(async (slug: string) => {
      if (options.principalLookupUnavailable)
        throw new Error("principal lookup outage");
      return options.missingPrincipal ? null : { userId: `principal-${slug}` };
    }),
    hasLiveRole,
    liveScopes: async (_id: string, scopes: readonly string[]) =>
      granted ? [...scopes] : [],
  } as unknown as AgentGrantsStore;
  const authority: GuardDeps = {
    withStore: async (fn) => {
      if (options.authorityUnavailable)
        throw new Error("authority unavailable");
      return fn(store);
    },
    adminCheck: async () => "allow",
  };
  const authorization = new FakeAuthorizationAdapter();
  const check = vi.spyOn(authorization, "check").mockResolvedValue({
    decision: "allow",
    code: "authz_allowed",
    checks: [],
  });
  const localIndex = vi.fn(async () => [
    {
      id: "operator-architect",
      domain: "build-core",
      entryType: "skill",
      useWhen: "designing",
    },
  ]);
  const localArchitect = vi.fn(async () => "Local architect body");
  const provider = new LangGraphInProcProvider(
    { executeCompletionUnit: completion },
    tools,
    undefined,
    OPERATOR_CORE_TOOL_BUNDLE.filter(
      (t) => t.contract.name !== options.omitPolicyId
    ),
    authorization,
    "operator",
    options.nodeOrigin ?? "https://operator.example",
    {
      content: "Operator mission",
      sourceRef: "operator-spec",
      buildSha: "operator-build",
    },
    localIndex,
    { read: localArchitect },
    options.loader,
    authority
  );
  const graph = options.graph ?? "pr-review";
  async function run(
    overrides: Partial<GraphRunRequest> = {},
    scopeOverride: Omit<Partial<ExecutionScope>, "codeSubject"> & {
      codeSubject?: ExecutionScope["codeSubject"];
    } = {}
  ) {
    const requestedGraph = (overrides.graphId ?? `langgraph:${graph}`).slice(
      "langgraph:".length
    );
    const { codeSubject: overrideSubject, ...scopeFields } = scopeOverride;
    const codeSubject =
      "codeSubject" in scopeOverride ? overrideSubject : subject;
    const scope: ExecutionScope = {
      billing: { billingAccountId: "payer", virtualKeyId: "virtual-key" },
      llmService: {
        completionStream: vi.fn(async () => {
          throw new Error("unexpected model IO");
        }),
      },
      usageSource: "litellm",
      nodeId: "operator",
      principalId: "stale-launcher-principal",
      runId: "run",
      runKind: "user_immediate",
      ...(codeSubject ? { codeSubject } : {}),
      grantId: "grant",
      ...(LANGGRAPH_CATALOG[requestedGraph]?.workItemUpdateFields !== undefined
        ? {
            workItemUpdateFields:
              LANGGRAPH_CATALOG[requestedGraph]?.workItemUpdateFields,
          }
        : {}),
      ...(options.subjectUserId !== null
        ? {
            subjectUserId: options.subjectUserId ?? "requester",
            actorUserId: options.subjectUserId ?? "requester",
          }
        : {}),
      ...scopeFields,
    };
    return runInScope(scope, async () => {
      const req: GraphRunRequest = {
        runId: "run",
        graphId: `langgraph:${graph}`,
        modelRef: { providerKey: "platform", modelId: "model" },
        messages: [{ role: "user", content: "Do the assigned work" }],
        ...(graph === "pr-review"
          ? {
              responseFormat: {
                schema: {
                  type: "object",
                  properties: {
                    metrics: { type: "array", items: { type: "object" } },
                    summary: { type: "string" },
                  },
                },
              },
            }
          : {}),
        ...overrides,
      };
      const result = provider.runGraph(req);
      const events: AiEvent[] = [];
      for await (const event of result.stream) events.push(event);
      return { events, final: await result.final };
    });
  }
  return {
    run,
    provider,
    completion,
    effects,
    authorization,
    check,
    store,
    localIndex,
    localArchitect,
    runtimes,
    revoke: () => {
      granted = false;
    },
    hasLiveRole,
  };
}

function expectReceipt(
  result: Awaited<ReturnType<ReturnType<typeof fixture>["run"]>>,
  code: string
) {
  expect(result.final.ok).toBe(true);
  expect(result.final.structuredOutput).toMatchObject({
    receipt: { code, retryable: false },
  });
  expect(result.events.filter((e) => e.type === "error")).toEqual([]);
  expect(
    result.events.filter((e) => e.type === "assistant_final")
  ).toHaveLength(1);
  expect(result.events.filter((e) => e.type === "done")).toHaveLength(1);
  const message = assembleAssistantMessage("run", result.events);
  expect(message).not.toBeNull();
  const text = message?.parts.find((p) => p.type === "text");
  expect(text && "text" in text && JSON.parse(text.text)).toEqual(
    result.final.structuredOutput
  );
  expect(JSON.parse(JSON.stringify(result.final)).structuredOutput).toEqual(
    result.final.structuredOutput
  );
}

function bindRealNodeCode(f: ReturnType<typeof fixture>) {
  const metadata = {
    nodeId: "reviewed",
    origin: "https://reviewed.example",
    repo: "owner/repo",
    commitSha: "a".repeat(40),
    path: "file.ts",
    citation: `repo:owner/repo@${"a".repeat(40)}:file.ts`,
    complete: true,
    exists: true,
  };
  codeTransport.read.mockReset().mockResolvedValue({
    ...metadata,
    content: "export const value = 1;",
    sha256: "b".repeat(64),
    lineStart: 1,
    lineEnd: 1,
    totalLines: 1,
    fileComplete: true,
  });
  codeTransport.list.mockReset().mockResolvedValue({
    ...metadata,
    entries: [{ path: "file.ts", type: "file", sha: "a".repeat(40) }],
  });
  const capability = createNodeCodeCapability({
    getAuthorization: () => f.authorization,
    nodeId: "operator",
    origin: "https://operator.example",
    owner: "cogni-dao",
    repo: "cogni",
    commitSha: "c".repeat(40),
    appId: "123",
    privateKeyBase64: "a2V5",
    log: { info: vi.fn(), warn: vi.fn() },
  });
  for (const runtime of [
    toBoundToolRuntime({
      contract: nodeCodeReadContract,
      implementation: createNodeCodeReadImplementation({
        nodeCodeCapability: capability,
      }),
    }),
    toBoundToolRuntime({
      contract: nodeCodeListContract,
      implementation: createNodeCodeListImplementation({
        nodeCodeCapability: capability,
      }),
    }),
  ])
    f.runtimes.set(runtime.id, runtime);
}

describe("Operator host over released inproc provider", () => {
  describe.each([
    "core__node_code_read",
    "core__node_code_list",
  ] as const)("real %s capability authority boundary", (tool) => {
    it.each([
      ["principal", "deny"],
      ["delegation", "deny"],
      ["principal", "unavailable"],
      ["delegation", "unavailable"],
      ["principal", "throw"],
      ["delegation", "throw"],
    ] as const)("stops after outer allow and inner %s %s", async (lock, mode) => {
      const f = fixture({
        loader: async () => source,
        reportUsage: true,
        replies: [
          success("", [call("inner-refusal", tool, { path: "file.ts" })]),
          success("Must not reach another paid completion"),
          success(JSON.stringify({ metrics: [], summary: "Must not decide" })),
        ],
      });
      bindRealNodeCode(f);
      const scopes: ExecutionScope[] = [];
      f.check.mockImplementation(async () => {
        scopes.push(getExecutionScope());
        // Outer principal + delegation allow; only the real capability recheck refuses.
        if (scopes.length !== (lock === "principal" ? 3 : 4))
          return { decision: "allow", code: "authz_allowed", checks: [] };
        if (mode === "throw") throw new Error("private FGA outage detail");
        return {
          decision: "deny",
          code: mode === "deny" ? "authz_denied" : "authz_unavailable",
          checks: [],
        };
      });
      const result = await f.run();
      const code = mode === "deny" ? "policy_denied" : "authz_unavailable";
      expectReceipt(result, code);
      const receipt = { code, retryable: false, lookup: { tool, scope: null } };
      expect(result.final.structuredOutput?.receipt).toEqual(receipt);
      expect(result.events).toContainEqual({
        type: "tool_call_result",
        toolCallId: "inner-refusal",
        isError: true,
        result: {
          error:
            mode === "deny"
              ? "node_code_authz_denied"
              : "node_code_authz_unavailable",
          errorCode: code,
          retryable: false,
          lookup: receipt.lookup,
        },
      });
      expect(JSON.stringify(result)).not.toContain("private FGA");
      expect(codeTransport.read).not.toHaveBeenCalled();
      expect(codeTransport.list).not.toHaveBeenCalled();
      expect(f.completion).toHaveBeenCalledOnce();
      expect(result.final.usage).toMatchObject({
        promptTokens: 11,
        completionTokens: 7,
      });
      expect(result.events.filter((e) => e.type === "usage_report")).toEqual([
        paidUsage,
      ]);
      expect(f.effects).toEqual([]);
      expect(scopes).toHaveLength(lock === "principal" ? 3 : 4);
      for (const scope of scopes)
        expect(scope).toMatchObject({
          principalId: "principal-node-ai",
          subjectUserId: "requester",
          actorUserId: "requester",
          nodeId: "operator",
          codeSubject: subject,
          billing: { billingAccountId: "payer" },
          runId: "run",
          runKind: "user_immediate",
          grantId: "grant",
        });
      for (const [index, [params]] of f.check.mock.calls.entries()) {
        expect(params).toMatchObject({
          actorId:
            index % 2 === 0
              ? "user:principal-node-ai"
              : "agent:principal-node-ai",
          ...(index % 2 === 1 ? { subjectId: "user:requester" } : {}),
          action: "node.flight",
          resource: "node:reviewed",
          context: { nodeId: "reviewed", tenantId: "payer", grantId: "grant" },
        });
        if (index < 2)
          expect(params.context).toMatchObject({
            runId: "run",
            toolCallId: "inner-refusal",
            graphId: "langgraph:pr-review",
          });
      }
      // The actual route's bounded persistence/replay helpers consume the provider output.
      const persisted = JSON.parse(
        JSON.stringify({
          runId: "run",
          traceId: null,
          ok: result.final.ok,
          errorCode: null,
          structuredOutput: boundStructuredOutput(
            result.final.structuredOutput
          ),
          assistant: assembleAssistantMessage("run", result.events),
        })
      );
      expect(
        InternalGraphRunOutputSchema.parse(cachedRunResponse(persisted))
          .structuredOutput
      ).toEqual(result.final.structuredOutput);
      expect(
        JSON.parse(
          persisted.assistant.parts.find(
            (p: { type: string }) => p.type === "text"
          ).text
        ).receipt
      ).toEqual(receipt);
    });

    it("retains admitted source output and completes the useful review", async () => {
      const f = fixture({
        loader: async () => source,
        replies: [
          success("", [call("admitted-code", tool, { path: "file.ts" })]),
          success("Gathered real code"),
          success(JSON.stringify({ metrics: [], summary: "Review complete" })),
        ],
      });
      bindRealNodeCode(f);
      const result = await f.run();
      expect(result.final).toMatchObject({
        ok: true,
        structuredOutput: { summary: "Review complete" },
      });
      expect(result.final.structuredOutput).not.toHaveProperty("receipt");
      expect(f.check).toHaveBeenCalledTimes(4);
      expect(
        codeTransport[tool === "core__node_code_read" ? "read" : "list"]
      ).toHaveBeenCalledOnce();
      const output = result.events.find(
        (e) => e.type === "tool_call_result" && e.toolCallId === "admitted-code"
      );
      expect(output).toMatchObject({
        result: {
          complete: true,
          ...(tool === "core__node_code_read"
            ? { content: "export const value = 1;" }
            : { entries: [{ path: "file.ts" }] }),
        },
      });
      expect(output).not.toHaveProperty("isError", true);
      expect(f.completion).toHaveBeenCalledTimes(3);
    });

    it.each([
      "source transport failed",
      "node_code_authz_denied",
      "node_code_authz_unavailable",
    ])("does not infer authority from source exception text: %s", async (message) => {
      const f = fixture({
        loader: async () => source,
        replies: [
          success("", [call("source-error", tool, { path: "file.ts" })]),
          success("Gathered available evidence"),
          success(
            JSON.stringify({ metrics: [], summary: "Source unavailable" })
          ),
        ],
      });
      bindRealNodeCode(f);
      codeTransport[
        tool === "core__node_code_read" ? "read" : "list"
      ].mockRejectedValue(new Error(message));
      const result = await f.run();
      expect(result.final).toMatchObject({
        ok: true,
        structuredOutput: { summary: "Source unavailable" },
      });
      expect(result.final.structuredOutput).not.toHaveProperty("receipt");
      expect(result.events).toContainEqual({
        type: "tool_call_result",
        toolCallId: "source-error",
        isError: true,
        result: { error: message },
      });
      expect(f.completion).toHaveBeenCalledTimes(3);
    });
  });

  it("keeps principal and unknown-tool graphs in process", () => {
    const { provider } = fixture({ replies: [] });
    const brain = LANGGRAPH_CATALOG.brain;
    if (!brain) throw new Error("missing brain");
    const { principal: _principal, ...entry } = brain;
    expect(
      provider.requiresInProcess({
        ...entry,
        toolIds: [],
      })
    ).toBe(false);
    expect(
      provider.requiresInProcess({
        ...entry,
        principal: "node-ai",
        toolIds: [],
      })
    ).toBe(true);
    expect(
      provider.requiresInProcess({
        ...entry,
        toolIds: ["unknown-tool"],
      })
    ).toBe(true);
  });

  it("uses the selected reviewed-node sources and retains both review caps", async () => {
    const loader = vi.fn(async () => source);
    const f = fixture({
      loader,
      replies: [
        success("Gathered"),
        success(JSON.stringify({ metrics: [], summary: "Review complete" })),
      ],
    });
    const result = await f.run();
    expect(result.final.ok).toBe(true);
    expect(loader).toHaveBeenCalledWith(subject);
    expect(f.localIndex).not.toHaveBeenCalled();
    expect(f.localArchitect).not.toHaveBeenCalled();
    expect(f.completion.mock.calls.map(([p]) => p.maxTokens)).toEqual([
      16384, 8192,
    ]);
    const prompt = JSON.stringify(f.completion.mock.calls[0]?.[0].messages);
    expect(prompt).toContain(source.architect.content);
    expect(prompt).toContain(source.mission.sourceRef);
    expect(prompt).not.toContain("Operator mission");
    expect(JSON.stringify(f.completion.mock.calls[0]?.[0].tools)).not.toContain(
      "core__work_item_read"
    );
  });

  it.each([
    "remote_access_requested",
    "remote_policy_denied",
    "remote_unavailable",
  ] as const)("preserves typed %s without local fallback", async (code) => {
    const f = fixture({
      loader: async () => {
        throw new AiExecutionError(code);
      },
    });
    const result = await f.run();
    expect(result.final).toMatchObject({ ok: false, error: code });
    expect(result.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", error: code },
    ]);
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it.each([
    "remote_access_requested",
    "remote_policy_denied",
    "remote_unavailable",
  ] as const)("projects cross-copy %s errors without payloads", async (code) => {
    const f = fixture({
      loader: async () => {
        throw Object.assign(new Error("secret headers target credential"), {
          name: "AiExecutionError",
          code,
          response: "secret",
        });
      },
    });
    const result = await f.run();
    expect(result.final).toMatchObject({ ok: false, error: code });
    expect(result.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", error: code },
    ]);
    expect(result.events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it.each([
    { name: "AiExecutionError", code: "remote_unavailable" },
    Object.assign(new Error("secret"), {
      name: "AiExecutionError",
      code: "remote_unknown",
    }),
    Object.assign(new Error("secret"), { code: "remote_unavailable" }),
  ])("rejects unqualified remote exceptions: %s", async (error) => {
    const f = fixture({
      loader: async () => {
        throw error;
      },
    });
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it.each([
    { nodeId: "operator" },
    { origin: "https://elsewhere.example" },
    {
      mission: {
        ...source.mission,
        sourceRef: "owner/repo@head:.cogni/repo-spec.yaml#intent.mission",
      },
    },
    { mission: { ...source.mission, buildSha: "subject-current-build" } },
    { mission: { ...source.mission, content: " " } },
    { governingIndex: [] },
    { architect: { ...source.architect, id: "operator-architect" } },
    {
      architect: {
        ...source.architect,
        sourceRef: "hub:operator:reviewed-architect",
      },
    },
  ])("refuses unqualified reviewed source before inference: %s", async (patch) => {
    const f = fixture({ loader: async () => ({ ...source, ...patch }) });
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it.each([
    "https://operator.example/path",
    "https://operator.example/",
    "https://user:password@operator.example",
    "https://operator.example?q=1",
    "https://operator.example#fragment",
  ])("refuses non-origin host configuration: %s", async (nodeOrigin) => {
    const f = fixture({ nodeOrigin });
    expect((await f.run({}, { codeSubject: undefined })).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.completion).not.toHaveBeenCalled();
  });

  it.each([
    "absent",
    "empty",
    "failed",
  ])("retains best-effort local architect policy: %s", async (mode) => {
    const f = fixture({
      replies: [
        success("Gathered"),
        success(JSON.stringify({ metrics: [], summary: "Review" })),
      ],
    });
    if (mode === "absent")
      f.localIndex.mockResolvedValue([
        {
          id: "other-entry",
          domain: "build-core",
          entryType: "skill",
          useWhen: "designing",
        },
      ]);
    if (mode === "empty") f.localArchitect.mockResolvedValue(" ");
    if (mode === "failed")
      f.localArchitect.mockRejectedValue(new Error("failed local read"));
    expect((await f.run({}, { codeSubject: undefined })).final.ok).toBe(true);
    expect(
      JSON.stringify(f.completion.mock.calls[0]?.[0].messages)
    ).not.toContain("Local architect body");
  });

  it("accepts an absent remote architect while preserving mission grounding", async () => {
    const { architect: _architect, ...withoutArchitect } = source;
    const f = fixture({
      loader: async () => withoutArchitect,
      replies: [
        success("Gathered"),
        success(JSON.stringify({ metrics: [], summary: "Review" })),
      ],
    });
    expect((await f.run()).final.ok).toBe(true);
    expect(JSON.stringify(f.completion.mock.calls[0]?.[0].messages)).toContain(
      source.mission.sourceRef
    );
  });

  it.each([
    undefined,
    null,
  ])("refuses an empty remote-loader result without any local reads: %s", async (result) => {
    const f = fixture({
      loader: async () =>
        result as unknown as Awaited<ReturnType<SubjectGroundingLoader>>,
    });
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.localIndex).not.toHaveBeenCalled();
    expect(f.localArchitect).not.toHaveBeenCalled();
    expect(f.completion).not.toHaveBeenCalled();
  });

  it("rejects missing remote mission without substituting the Operator mission", async () => {
    const f = fixture({
      loader: async () =>
        ({ ...source, mission: undefined }) as unknown as Awaited<
          ReturnType<SubjectGroundingLoader>
        >,
    });
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it("preserves invalid_request for an unlisted reviewed node without fallback", async () => {
    const f = fixture({ loader: async () => source });
    expect(
      (await f.run({}, { codeSubject: { ...subject, nodeId: "unlisted" } }))
        .final
    ).toMatchObject({ ok: false, error: "invalid_request" });
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it("fails closed without a remote loader", async () => {
    const f = fixture();
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.localIndex).not.toHaveBeenCalled();
  });

  it("retains the Operator local source path for its own subject", async () => {
    const loader = vi.fn(async () => source);
    const f = fixture({
      loader,
      replies: [
        success("Gathered"),
        success(JSON.stringify({ metrics: [], summary: "Review complete" })),
      ],
    });
    expect(
      (await f.run({}, { codeSubject: { ...subject, nodeId: "operator" } }))
        .final.ok
    ).toBe(true);
    expect(loader).not.toHaveBeenCalled();
    expect(f.localIndex).toHaveBeenCalledOnce();
    expect(f.localArchitect).toHaveBeenCalledOnce();
    const prompt = JSON.stringify(f.completion.mock.calls[0]?.[0].messages);
    expect(prompt).toContain("Operator mission");
    expect(prompt).toContain("Local architect body");
    expect(JSON.stringify(f.completion.mock.calls[0]?.[0].tools)).toContain(
      "core__work_item_read"
    );
  });

  it.each([
    "cogni",
    "work-prioritizer",
  ])("runs the owned %s program with the scoped principal and subject", async (graph) => {
    const f = fixture({
      graph,
      loader: async () => source,
      replies: [
        success("", [call("goals", "core__goal_list", {})]),
        success("Gathered goals"),
        success("", [call("decision", "core__edo_decide", decision)]),
      ],
    });
    const result = await f.run();
    expect(result.final.ok).toBe(true);
    expect(result.final.structuredOutput?.telemetry).toMatchObject({
      decisionFiled: true,
      edoDecisionId: "decision-one",
    });
    const write = f.effects.find((e) => e.id === "core__edo_decide");
    const principalId = `principal-${LANGGRAPH_CATALOG[graph]?.principal}`;
    expect(write?.scope).toMatchObject({
      principalId,
      subjectUserId: "requester",
      actorUserId: "requester",
      runId: "run",
      nodeId: "operator",
      ...(LANGGRAPH_CATALOG[graph]?.workItemUpdateFields !== undefined
        ? {
            workItemUpdateFields:
              LANGGRAPH_CATALOG[graph]?.workItemUpdateFields,
          }
        : {}),
    });
    expect(write?.context).toMatchObject({
      actorId: `agent:${principalId}`,
      subjectId: "user:requester",
      tenantId: "payer",
      graphId: `langgraph:${graph}`,
      runId: "run",
      toolCallId: "decision",
      nodeId: "reviewed",
      grantId: "grant",
    });
    expect(f.check).not.toHaveBeenCalled(); // node.collaborate remains code-only
    expect(f.hasLiveRole).toHaveBeenCalledWith(principalId, "edo:write");
  });

  it.each([
    "missing",
    "denied",
    "unavailable",
    "lookup_outage",
    "runtime",
    "omitted",
  ])("refuses a required writer before construction/model: %s", async (mode) => {
    const f = fixture({
      graph: "cogni",
      loader: async () => source,
      missingPrincipal: mode === "missing",
      granted: mode !== "denied",
      authorityUnavailable: mode === "unavailable",
      principalLookupUnavailable: mode === "lookup_outage",
    });
    if (mode === "runtime") f.runtimes.delete("core__edo_decide");
    const result = await f.run(
      mode === "omitted" ? { toolIds: ["core__goal_list"] } : {}
    );
    expectReceipt(
      result,
      mode === "unavailable" || mode === "lookup_outage" || mode === "runtime"
        ? "authz_unavailable"
        : "policy_denied"
    );
    expect(f.completion).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(0);
  });

  it("checks reviewed-node FGA for the principal and subject with actual call IDs", async () => {
    const f = fixture({
      loader: async () => source,
      replies: [
        success("", [
          call("code-call", "core__node_code_read", { path: "file.ts" }),
        ]),
        success("Gathered"),
        success(JSON.stringify({ metrics: [], summary: "Review" })),
      ],
    });
    const audit = vi.spyOn(f.provider["log"], "info");
    expect(
      (
        await f.run(
          {},
          {
            billing: {
              billingAccountId: "audit-payer",
              virtualKeyId: "virtual-key",
            },
          }
        )
      ).final.ok
    ).toBe(true);
    expect(f.check.mock.calls.map(([p]) => [p.actorId, p.subjectId])).toEqual([
      ["user:principal-node-ai", undefined],
      ["agent:principal-node-ai", "user:requester"],
    ]);
    for (const [p] of f.check.mock.calls)
      expect(p).toMatchObject({
        action: "node.flight",
        resource: "node:reviewed",
        context: {
          runId: "run",
          toolCallId: "code-call",
          graphId: "langgraph:pr-review",
          nodeId: "reviewed",
          tenantId: "audit-payer",
          grantId: "grant",
        },
      });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.AI_TOOL_AUTHZ_DECISION,
        decision: "allow",
        tenantId: "audit-payer",
        runId: "run",
        toolCallId: "code-call",
        graphId: "langgraph:pr-review",
        grantId: "grant",
        principalId: "principal-node-ai",
        subjectUserId: "requester",
        nodeId: "reviewed",
      }),
      "tool authz decision"
    );
    expect(f.effects[0]?.context).toMatchObject({
      actorId: "agent:principal-node-ai",
      toolCallId: "code-call",
      graphId: "langgraph:pr-review",
    });
  });

  it.each([
    "deny",
    "unavailable",
    "throw",
  ])("keeps the first outer FGA refusal receipt: %s", async (mode) => {
    const f = fixture({
      loader: async () => source,
      replies: [
        success("", [
          call("denied-code", "core__node_code_read", { path: "file.ts" }),
        ]),
      ],
    });
    f.check.mockImplementation(async () => {
      if (mode === "throw") throw new Error("private outage detail");
      return {
        decision: "deny",
        code: mode === "deny" ? "authz_denied" : "authz_unavailable",
        checks: [],
      };
    });
    const audit = vi.spyOn(f.provider["log"], "warn");
    expectReceipt(
      await f.run(
        {},
        {
          billing: {
            billingAccountId: "refused-payer",
            virtualKeyId: "virtual-key",
          },
        }
      ),
      mode === "deny" ? "policy_denied" : "authz_unavailable"
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        event: EVENT_NAMES.AI_TOOL_AUTHZ_DECISION,
        decision: mode === "deny" ? "deny" : "unavailable",
        tenantId: "refused-payer",
        runId: "run",
        toolCallId: "denied-code",
        graphId: "langgraph:pr-review",
        grantId: "grant",
        principalId: "principal-node-ai",
        subjectUserId: "requester",
        nodeId: "reviewed",
      }),
      "tool authz decision"
    );
    expect(f.effects).toHaveLength(0);
    expect(f.completion).toHaveBeenCalledOnce();
  });

  it("keeps legacy tool.execute on EDO hypotheses", async () => {
    const f = fixture({
      graph: "brain",
      subjectUserId: null,
      loader: async () => source,
      replies: [success("", [call("hypothesis", "core__edo_hypothesize", {})])],
    });
    f.check.mockResolvedValue({
      decision: "deny",
      code: "authz_denied",
      checks: [],
    });
    expectReceipt(await f.run(), "policy_denied");
    expect(f.check).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "agent:principal-node-ai",
        action: "tool.execute",
        resource: "tool:core__edo_hypothesize",
        context: expect.objectContaining({
          toolCallId: "hypothesis",
          graphId: "langgraph:brain",
        }),
      })
    );
    expect(f.effects).toHaveLength(0);
  });

  it("refuses missing contract-policy coverage even when the runtime declares a policy", async () => {
    const f = fixture({
      loader: async () => source,
      omitPolicyId: "core__node_code_read",
      replies: [
        success("", [
          call("uncovered", "core__node_code_read", { path: "file.ts" }),
        ]),
      ],
    });
    expect(f.runtimes.get("core__node_code_read")?.requires).toBe(
      "node.flight"
    );
    // The shared factory refuses the missing contract before host authorization can run.
    expect((await f.run()).final).toMatchObject({
      ok: false,
      error: "internal",
    });
    expect(f.check).not.toHaveBeenCalled();
    expect(f.effects).toHaveLength(0);
  });

  it("distinguishes explicit undeclared policy from missing coverage without FGA", async () => {
    const f = fixture();
    const audit = vi.fn();
    await runInScope(
      {
        billing: { billingAccountId: "payer", virtualKeyId: "key" },
        llmService: {} as ExecutionScope["llmService"],
        usageSource: "litellm",
        principalId: "principal",
      },
      async () => {
        const authorize = operatorToolAuthorization(
          new Map([["declared-legacy", undefined]]),
          undefined,
          "langgraph:brain",
          audit
        );
        const context = {
          effect: "read_only",
          runId: "run",
          toolCallId: "call",
        };
        expect(
          await authorize({ ...context, toolId: "declared-legacy" })
        ).toEqual({ decision: "allow" });
        expect(await authorize({ ...context, toolId: "missing" })).toEqual({
          decision: "unavailable",
          code: "authz_unavailable",
        });
      }
    );
    expect(audit).toHaveBeenCalledOnce();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "missing_policy_coverage",
        toolName: "missing",
      })
    );
    expect(f.effects).toHaveLength(0);
  });

  it("registers every published provider event with equal names", () => {
    for (const [key, value] of Object.entries(INPROC_EVENTS))
      expect(EVENT_NAMES).toHaveProperty(key, value);
  });

  it("rechecks shared grants after offering a writer", async () => {
    const f = fixture({
      graph: "cogni",
      loader: async () => source,
      onTool: (id) => {
        if (id === "core__goal_list") f.revoke();
      },
      replies: [
        success("", [call("goals", "core__goal_list", {})]),
        success("Gathered"),
        success("", [call("revoked", "core__edo_decide", decision)]),
      ],
    });
    expectReceipt(await f.run(), "policy_denied");
    expect(f.effects.map((e) => e.id)).toEqual(["core__goal_list"]);
  });

  it.each([
    "provider_unfunded",
    "rate_limit",
  ] as const)("retains host completion failure %s", async (error) => {
    const f = fixture({
      loader: async () => source,
      replies: [{ ok: false, requestId: "completion", error }],
    });
    const result = await f.run();
    expect(result.final).toMatchObject({ ok: false, error });
    expect(result.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", error },
    ]);
    expect(assembleAssistantMessage("run", result.events)).toBeNull();
  });

  it.each([
    "langgraph:missing",
    "malformed",
  ] as const)("refuses invalid graph %s", async (graphId) => {
    const f = fixture();
    expect(
      (await f.run({ graphId: graphId as GraphRunRequest["graphId"] })).final
    ).toMatchObject({
      ok: false,
      error: graphId.includes(":") ? "not_found" : "invalid_request",
    });
    expect(f.completion).not.toHaveBeenCalled();
  });

  it("retains Operating Review's triage writer and field policy", async () => {
    const patch = {
      id: "task.1",
      expectedRevision: 4,
      reason: "Triage",
      set: { priority: 2, status: "needs_design" },
    };
    const f = fixture({
      graph: "operating-review",
      loader: async () => source,
      replies: [
        success("", [call("triage", "core__work_item_update", patch)]),
        success("Triaged"),
      ],
    });
    expect((await f.run()).final.ok).toBe(true);
    expect(f.effects[0]?.scope).toMatchObject({
      principalId: "principal-operating-review",
      subjectUserId: "requester",
      workItemUpdateFields: ["priority", "status", "labels", "summary"],
    });
    expect(f.effects[0]?.args).toEqual(patch);
    expect(f.check).not.toHaveBeenCalled();
    expect(JSON.stringify(f.completion.mock.calls[0]?.[0].messages)).toContain(
      "set:{priority, status}"
    );
  });

  it("keeps the first denial when a batch has a later authority outage", async () => {
    const f = fixture({
      loader: async () => source,
      replies: [
        success("", [
          call("first-denial", "core__node_code_read", { path: "file.ts" }),
          call("later-outage", "core__node_code_list", {}),
        ]),
      ],
    });
    f.check.mockImplementation(async (p) => ({
      decision: "deny",
      code:
        p.context.toolCallId === "first-denial"
          ? "authz_denied"
          : "authz_unavailable",
      checks: [],
    }));
    expectReceipt(await f.run(), "policy_denied");
    expect(f.effects).toHaveLength(0);
    expect(f.completion).toHaveBeenCalledOnce();
  });

  it("isolates IDs and identities across concurrent graphs on one host", async () => {
    const graphs = ["cogni", "work-prioritizer", "pr-review"];
    let arrivals = 0;
    let release: (() => void) | undefined;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture({
      loader: async () => source,
      onTool: async (id) => {
        if (id !== "core__node_code_read") return;
        if (++arrivals === graphs.length) release?.();
        await barrier;
      },
    });
    const queues = new Map(
      graphs.map((graph) => [
        graph,
        graph === "pr-review"
          ? [
              success("", [
                call(`code-${graph}`, "core__node_code_read", {
                  path: "review.ts",
                }),
              ]),
              success("Gathered"),
              success(JSON.stringify({ metrics: [], summary: "Review" })),
            ]
          : [
              success("", [
                call(`code-${graph}`, "core__node_code_read", {
                  path: "mission.ts",
                }),
              ]),
              success("", [call(`goals-${graph}`, "core__goal_list", {})]),
              success("Gathered"),
              success("", [
                call(`decision-${graph}`, "core__edo_decide", decision),
              ]),
            ],
      ])
    );
    f.completion.mockImplementation((p) => {
      const next = queues.get(p.runContext.runId)?.shift();
      if (!next) throw new Error("unscripted concurrent completion");
      return {
        stream: (async function* () {})(),
        final: Promise.resolve(next),
      };
    });
    const results = await Promise.all(
      graphs.map((graph) =>
        f.run({ runId: graph, graphId: `langgraph:${graph}` })
      )
    );
    expect(arrivals).toBe(3);
    for (const [index, graph] of graphs.entries()) {
      expect(results[index]?.final.ok).toBe(true);
      const principalId = `principal-${LANGGRAPH_CATALOG[graph]?.principal}`;
      const effect = f.effects.find(
        (e) => e.context.toolCallId === `code-${graph}`
      );
      expect(effect?.context).toMatchObject({
        runId: graph,
        graphId: `langgraph:${graph}`,
        toolCallId: `code-${graph}`,
        actorId: `agent:${principalId}`,
        nodeId: "reviewed",
        subjectId: "user:requester",
      });
      expect(effect?.scope.principalId).toBe(principalId);
      expect(effect?.scope.workItemUpdateFields).toEqual(
        LANGGRAPH_CATALOG[graph]?.workItemUpdateFields
      );
      const checks = f.check.mock.calls.filter(
        ([p]) => p.context.runId === graph
      );
      expect(checks).toHaveLength(2);
      for (const [p] of checks)
        expect(p.context).toMatchObject({
          graphId: `langgraph:${graph}`,
          toolCallId: `code-${graph}`,
        });
    }
  });

  it("retains catalog report projections and host architect selection", () => {
    expect(selectArchitectEntryId([{ id: "operator-architect" }])).toBe(
      "operator-architect"
    );
    expect(
      selectArchitectEntryId([
        { id: "operator-architect" },
        { id: "other-architect" },
      ])
    ).toBeNull();
    expect(
      selectArchitectEntryId(
        [{ id: "operator-architect" }, { id: "other-architect" }],
        "operator"
      )
    ).toBe("operator-architect");
    expect(LANGGRAPH_CATALOG["work-prioritizer"]?.report).toEqual({
      event: "ai.work_prioritizer.cycle",
    });
    expect(
      graphReportLogFields({ event: "ai.work_prioritizer.cycle" }, "run", {
        telemetry: { decisionFiled: true },
      })
    ).toEqual([
      { event: "ai.work_prioritizer.cycle", runId: "run", decisionFiled: true },
    ]);
    expect(graphReportDelta({ telemetry: { decisionFiled: true } })).toBe(
      '\n<graph_report>{"decisionFiled":true}</graph_report>\n'
    );
  });
});
