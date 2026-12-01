// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/langgraph/inproc.provider`
 * Purpose: Compose the released in-process provider with Operator-owned graphs and host ports.
 * Scope: Identity, source provenance, tools, billing and wiring only; execution and guards belong to the release.
 * Invariants: OPERATOR_CATALOG_IS_LOCAL; PER_CALL_ACTING_IDENTITY; NO_REMOTE_TO_LOCAL_FALLBACK.
 * Side-effects: IO through injected host ports and the shared provider.
 * Links: hub inproc-provider-package-design, agent-run-authority, story.0085
 * @internal
 */
import type {
  AiEvent,
  ToolAuthzRequirement,
  ToolSourcePort,
} from "@cogni/ai-core";
import type { AuthorizationPort } from "@cogni/authorization-core";
import {
  type CatalogBoundTool,
  EDO_DECIDE_NAME,
  WORK_ITEM_READ_NAME,
} from "@cogni/operator-ai-tools";
import { LANGGRAPH_CATALOG } from "@cogni/operator-graphs";
import {
  CORE_TOOL_BUNDLE as RELEASED_TOOLS,
  type CatalogBoundTool as SharedBoundTool,
} from "@cogni/shared-ai-tools";
import {
  type GuardDeps,
  resolveInternalPrincipal,
} from "@cogni-dao/agent-grants";
import {
  type CatalogEntry,
  graphReportDelta,
  graphReportLogFields,
  type LangGraphCatalog,
} from "@cogni-dao/langgraph-graphs";
import {
  type CreateGraphOptions,
  createLangGraphInProcProvider,
  type RemoteSourceDeps,
  requiresInProcess,
  type SourceContext,
} from "@cogni-dao/langgraph-graphs/inproc";
import { trace } from "@opentelemetry/api";
import type {
  CompletionFinalResult,
  ExecutionContext,
  GraphExecutorPort,
  GraphRunRequest,
  GraphRunResult,
  LlmToolDefinition,
} from "@/ports";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { getExecutionScope, runInScope } from "../execution-scope";
import type { CompletionUnitParams } from "../inproc-completion-unit.adapter";
import {
  type ArchitectBodyReader,
  operatorSourceContext,
  type SubjectGrounding,
  type SubjectGroundingLoader,
} from "./operator-source-context";
import { operatorToolAuthorization } from "./operator-tool-authorization";

export { graphReportDelta, graphReportLogFields };
export {
  type ArchitectBodyReader,
  type SubjectGrounding,
  type SubjectGroundingLoader,
  selectArchitectEntryId,
} from "./operator-source-context";
export const LANGGRAPH_PROVIDER_ID = "langgraph" as const;

/** Existing constructor seam for the billed Operator completion adapter. */
export interface CompletionUnitAdapter {
  executeCompletionUnit(params: CompletionUnitParams): {
    stream: AsyncIterable<AiEvent>;
    final: Promise<CompletionFinalResult>;
  };
}

type OwnedEntry = (typeof LANGGRAPH_CATALOG)[string];
type OwnedOptions = Parameters<OwnedEntry["graphFactory"]>[0];

/** Project only the older Operator factory's supported program/source fields. No catalog substitution. */
function operatorGraphOptions(
  options: CreateGraphOptions,
  trustedSource: SourceContext | undefined,
  requiresMission: boolean,
  isPrReview: boolean
): OwnedOptions {
  const { program, sourceContext: source } = options;
  if (program !== undefined && program !== "cogni" && program !== "work-review")
    throw new Error("operator_program_invalid");
  let sourceContext: OwnedOptions["sourceContext"];
  if (source) {
    if (
      !trustedSource ||
      !source.nodeId.trim() ||
      source.nodeId !== trustedSource.nodeId ||
      !source.origin ||
      source.origin !== trustedSource.origin
    )
      throw new Error("operator_source_invalid");
    if (
      source.architect &&
      (source.architect.id !== trustedSource.architect?.id ||
        source.architect.content !== trustedSource.architect.content ||
        source.architect.sourceRef !== trustedSource.architect.sourceRef)
    )
      throw new Error("operator_architect_invalid");
    sourceContext = {
      nodeId: source.nodeId,
      origin: source.origin,
      ...(source.mission
        ? {
            mission: {
              content: source.mission.content,
              sourceRef: source.mission.sourceRef,
              buildSha: source.mission.buildSha,
            },
          }
        : {}),
      ...(source.governingIndex
        ? {
            governingIndex: source.governingIndex.map((row) => ({
              id: row.id,
              domain: row.domain,
              entryType: row.entryType,
              useWhen: row.useWhen,
            })),
          }
        : {}),
      ...(source.architect
        ? {
            architect: {
              id: source.architect.id,
              content: source.architect.content,
              sourceRef: source.architect.sourceRef,
            },
          }
        : {}),
    };
  }
  if (requiresMission && !sourceContext?.mission?.content.trim())
    throw new Error("operator_mission_unavailable");
  if (isPrReview && !sourceContext?.governingIndex?.length)
    throw new Error("operator_index_unavailable");
  return {
    llm: options.llm,
    tools: options.tools,
    ...(program !== undefined ? { program } : {}),
    ...(sourceContext !== undefined ? { sourceContext } : {}),
    ...(options.systemPrompt !== undefined
      ? { systemPrompt: options.systemPrompt }
      : {}),
    ...(options.responseFormat !== undefined
      ? { responseFormat: options.responseFormat }
      : {}),
  };
}

export class LangGraphInProcProvider implements GraphExecutorPort {
  readonly providerId = LANGGRAPH_PROVIDER_ID;
  private readonly log;
  private readonly hostPolicyById: ReadonlyMap<
    string,
    ToolAuthzRequirement | undefined
  >;
  private readonly policyBundle: readonly SharedBoundTool[];

  constructor(
    private readonly adapter: CompletionUnitAdapter,
    private readonly toolSource: ToolSourcePort,
    private readonly getMcpToolSource: () => Promise<ToolSourcePort | null> = () =>
      Promise.resolve(null),
    private readonly nodeBundle: readonly CatalogBoundTool[] = [],
    private readonly authorization?: AuthorizationPort,
    private readonly nodeId?: string,
    private readonly nodeOrigin?: string,
    private readonly nodeMission?: SubjectGrounding["mission"],
    private readonly governingIndexReader?: () => Promise<
      SubjectGrounding["governingIndex"]
    >,
    private readonly architectReader?: ArchitectBodyReader,
    private readonly subjectGroundingLoader?: SubjectGroundingLoader,
    private readonly writerAuthority?: GuardDeps
  ) {
    this.log = makeLogger({
      component: "LangGraphInProcProvider",
      ...(nodeId ? { nodeId } : {}),
    });
    this.hostPolicyById = new Map(
      nodeBundle.map((t) => [t.contract.name, t.contract.requires])
    );
    const sharedById = new Map(RELEASED_TOOLS.map((t) => [t.contract.name, t]));
    this.policyBundle = nodeBundle.map((tool) => {
      const shared = sharedById.get(tool.contract.name);
      if (shared) return shared;
      // Operator actions are checked by authorizeTool, independently of the shared scope locks.
      const { requires: _hostAction, ...contract } = tool.contract;
      return { contract, implementation: tool.implementation };
    });
  }

  /** The predicate reads name, effect and requires; retain both host and shared policy. */
  requiresInProcess(entry: OwnedEntry): boolean {
    return (
      requiresInProcess(entry, this.policyBundle) ||
      requiresInProcess(
        entry,
        this.nodeBundle as unknown as readonly SharedBoundTool[]
      )
    );
  }

  runGraph(req: GraphRunRequest, ctx?: ExecutionContext): GraphRunResult {
    const scope = getExecutionScope();
    const otherSubject =
      scope.codeSubject &&
      (this.nodeId === undefined || scope.codeSubject.nodeId !== this.nodeId)
        ? scope.codeSubject
        : undefined;
    const forSubject = (ids: readonly string[]) =>
      otherSubject ? ids.filter((id) => id !== WORK_ITEM_READ_NAME) : ids;
    const graphName = req.graphId.slice(`${this.providerId}:`.length);
    const owned = LANGGRAPH_CATALOG[graphName];
    let trustedSource: SourceContext | undefined;
    const catalog: LangGraphCatalog = Object.fromEntries(
      Object.entries(LANGGRAPH_CATALOG).map(([id, entry]) => {
        const binding: CatalogEntry = {
          ...entry,
          graphFactory: (options) =>
            entry.graphFactory(
              operatorGraphOptions(
                options,
                trustedSource,
                !!entry.program || id === "pr-review",
                id === "pr-review"
              )
            ),
          toolIds: forSubject(entry.toolIds),
          ...(id === "cogni" || id === "work-prioritizer"
            ? { requiredToolIds: [EDO_DECIDE_NAME] }
            : {}),
          ...(otherSubject || (this.nodeId && this.nodeOrigin)
            ? { sourceContextRequired: true }
            : {}),
        };
        return [id, binding];
      })
    );
    // Close over this request's graph; obtain acting identity anew inside each call.
    const tools: RemoteSourceDeps["tools"] = {
      getBoundTool: (id) => {
        if (otherSubject && id === WORK_ITEM_READ_NAME) return undefined;
        const runtime = this.toolSource.getBoundTool(id);
        if (!runtime) return undefined;
        const { requires: _hostAction, ...bound } = runtime;
        return {
          ...bound,
          exec: (args, call, caps) => {
            const current = getExecutionScope();
            if (!current.principalId) throw new Error("run_principal_required");
            return runtime.exec(
              args,
              {
                ...call,
                actorId: `agent:${current.principalId}`,
                ...(current.subjectUserId
                  ? { subjectId: `user:${current.subjectUserId}` }
                  : {}),
                tenantId: current.billing.billingAccountId,
                graphId: req.graphId,
                ...((current.codeSubject?.nodeId ?? current.nodeId)
                  ? { nodeId: current.codeSubject?.nodeId ?? current.nodeId }
                  : {}),
                ...(current.grantId ? { grantId: current.grantId } : {}),
              },
              caps
            );
          },
        };
      },
      hasToolId: (id) =>
        !(otherSubject && id === WORK_ITEM_READ_NAME) &&
        this.toolSource.hasToolId(id),
      listToolSpecs: () =>
        this.toolSource
          .listToolSpecs()
          .filter((t) => !(otherSubject && t.name === WORK_ITEM_READ_NAME)),
    };
    const deps: RemoteSourceDeps<LlmToolDefinition> = {
      catalog,
      completion: this.adapter,
      tools,
      toolBundle: this.policyBundle,
      mcpTools: this.getMcpToolSource,
      log: this.log,
      traceId: () => trace.getActiveSpan()?.spanContext().traceId,
      scope: {
        current: () => ({
          accountId: scope.billing.billingAccountId,
          subjectUserId: scope.subjectUserId,
          abortSignal: scope.abortSignal,
          runAs: (identity, fn) =>
            runInScope({ ...getExecutionScope(), ...identity }, fn),
        }),
      },
      ...(this.writerAuthority
        ? {
            authority: {
              resolvePrincipal: (slug: string) =>
                this.writerAuthority
                  ? this.writerAuthority.withStore((store) =>
                      resolveInternalPrincipal(store, slug)
                    )
                  : Promise.resolve(null),
              guardDeps: this.writerAuthority,
            },
          }
        : {}),
      authorizeTool: operatorToolAuthorization(
        this.hostPolicyById,
        this.authorization,
        req.graphId,
        (record) => {
          const current = getExecutionScope();
          const fields = {
            ...record,
            event: EVENT_NAMES.AI_TOOL_AUTHZ_DECISION,
            runId: req.runId,
            graphName,
            tool: record.toolName,
            principalId: current.principalId,
            subjectUserId: current.subjectUserId,
            tenantId: current.billing.billingAccountId,
            ...(record.reason ? { reason: record.reason.slice(0, 200) } : {}),
          };
          if (record.decision === "allow")
            this.log.info(fields, "tool authz decision");
          else this.log.warn(fields, "tool authz decision");
        }
      ),
      sourceContext: async () => {
        const result = await operatorSourceContext(
          {
            nodeId: this.nodeId,
            nodeOrigin: this.nodeOrigin,
            nodeMission: this.nodeMission,
            governingIndexReader: this.governingIndexReader,
            architectReader: this.architectReader,
            subjectGroundingLoader: this.subjectGroundingLoader,
            log: this.log,
          },
          owned?.hostArchitect === true,
          req.runId,
          graphName,
          otherSubject
        );
        if (!("kind" in result)) trustedSource = result;
        return result;
      },
    };
    return createLangGraphInProcProvider(deps).runGraph(
      {
        ...req,
        ...(req.toolIds !== undefined
          ? { toolIds: forSubject(req.toolIds) }
          : {}),
      },
      ctx
    );
  }
}
