// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/ai/tool-bindings`
 * Purpose: Map tool IDs to real implementations with injected capabilities.
 * Scope: Creates bindings record for tool source factory. Does NOT execute tools.
 * Invariants:
 *   - CAPABILITY_INJECTION: Implementations receive capabilities at construction
 *   - SHARED_EVALUATION: baseline implementations come from the exact tools release; operator gates stay node-owned.
 *   - NO_NEW_GRANT (story.5108): the triage tools bind to the operator's existing `node.collaborate` gate (see evaluation-baseline.ts).
 *   - NO_STUB_AT_RUNTIME: All tools have real implementations with I/O
 *   - IO_VIA_ADAPTERS: Capabilities wrap adapter ports from container
 * Side-effects: none
 * Links: TOOL_USE_SPEC.md, container.ts
 * @internal
 */

import type {
  EdoCapability,
  KnowledgeCapability,
  KnowledgeContributionReadCapability,
  MetricsCapability,
  NodeCodeCapability,
  RepoCapability,
  ScheduleCapability,
  ToolImplementation,
  VcsCapability,
  WebSearchCapability,
} from "@cogni/ai-tools";
import {
  createEdoHypothesizeImplementation,
  createEdoRecordOutcomeImplementation,
  createKnowledgeContributionReadImplementation,
  createKnowledgeIndexImplementation,
  createKnowledgeReadImplementation,
  createKnowledgeWriteImplementation,
  createMetricsQueryImplementation,
  createNodeCodeListImplementation,
  createNodeCodeReadImplementation,
  createRepoListImplementation,
  createRepoOpenImplementation,
  createRepoSearchImplementation,
  createScheduleListImplementation,
  createScheduleManageImplementation,
  createVcsCreateBranchImplementation,
  createVcsFlightCandidateImplementation,
  createVcsGetCiStatusImplementation,
  createVcsListPrsImplementation,
  createVcsMergePrImplementation,
  createWebSearchImplementation,
  createWorkItemReadImplementation,
  createWorkItemTransitionImplementation,
  EDO_DECIDE_NAME,
  EDO_HYPOTHESIZE_NAME,
  EDO_RECORD_OUTCOME_NAME,
  GET_CURRENT_TIME_NAME,
  GOAL_LIST_NAME,
  KNOWLEDGE_CONTRIBUTION_READ_NAME,
  KNOWLEDGE_INDEX_NAME,
  KNOWLEDGE_READ_NAME,
  KNOWLEDGE_SEARCH_NAME,
  KNOWLEDGE_WRITE_NAME,
  METRICS_QUERY_NAME,
  NODE_CODE_LIST_NAME,
  NODE_CODE_READ_NAME,
  REPO_LIST_NAME,
  REPO_OPEN_NAME,
  REPO_SEARCH_NAME,
  SCHEDULE_LIST_NAME,
  SCHEDULE_MANAGE_NAME,
  VCS_CREATE_BRANCH_NAME,
  VCS_FLIGHT_CANDIDATE_NAME,
  VCS_GET_CI_STATUS_NAME,
  VCS_LIST_PRS_NAME,
  VCS_MERGE_PR_NAME,
  WEB_SEARCH_NAME,
  WORK_ITEM_QUERY_NAME,
  WORK_ITEM_READ_NAME,
  WORK_ITEM_TRANSITION_NAME,
} from "@cogni/ai-tools";

import {
  createEdoDecideImplementation,
  createGoalListImplementation,
  createKnowledgeSearchImplementation,
  createMetricTools,
  createWorkItemArtifactRecordImplementation,
  createWorkItemQueryImplementation,
  createWorkItemUpdateImplementation,
  getCurrentTimeImplementation,
  WORK_ITEM_ARTIFACT_RECORD_NAME,
  WORK_ITEM_UPDATE_NAME,
} from "@cogni/shared-ai-tools";
import type { GoalsProgress, MetricService } from "@cogni-dao/metrics";

import type { WorkItemCapability } from "@/bootstrap/capabilities/work-item";

/**
 * Dependencies required to create tool bindings.
 * These are resolved from the container at bootstrap time.
 */
export interface ToolBindingDeps {
  readonly nodeCodeCapability?: NodeCodeCapability;
  readonly knowledgeContributionReadCapability?: KnowledgeContributionReadCapability;
  readonly nodePublicOrigin?: string | undefined;
  readonly knowledgeCapability: KnowledgeCapability;
  /**
   * Run-scoped knowledge capability for the review reader tools (task.5448): local Doltgres for no subject or the
   * operator's own subject, the signed remote reader of a listed node otherwise. Defaults to `knowledgeCapability`.
   */
  readonly scopedKnowledgeCapability?: KnowledgeCapability;
  /**
   * The public origin the reader tools cite as the source of what they read: the reviewed node's origin when the
   * run's subject is another node, undefined otherwise (the operator's `nodePublicOrigin` applies).
   */
  readonly readerNodePublicOrigin?: () => string | undefined;
  readonly edoCapability: EdoCapability;
  readonly metricsCapability: MetricsCapability;
  readonly webSearchCapability: WebSearchCapability;
  readonly repoCapability: RepoCapability;
  readonly scheduleCapability: ScheduleCapability;
  readonly vcsCapability: VcsCapability;
  readonly workItemCapability: WorkItemCapability;
  /** The goal-metric service, read at call time (undefined when DOLTGRES_URL is unset): `core__metric_*` answer unavailable then. */
  readonly goalMetrics: () => MetricService | undefined;
  /** The node's one goal-progress reader, the same one `GET /api/v1/metrics/goals` serves. */
  readonly goalProgress: () => Promise<GoalsProgress>;
}

/**
 * Tool bindings map: tool ID → implementation.
 * Used by tool source factory to create BoundToolRuntime with real implementations.
 */
export type ToolBindings = Readonly<
  Record<string, ToolImplementation<unknown, unknown>>
>;

// Internal type for widening typed implementations
type AnyToolImplementation = ToolImplementation<unknown, unknown>;

/**
 * Create tool bindings with injected capabilities.
 *
 * Per CAPABILITY_INJECTION: implementations receive capabilities at construction,
 * not at exec() time. This ensures I/O dependencies are properly wired.
 *
 * @param deps - Dependencies from container
 * @returns Map of tool ID → implementation
 */
export function createToolBindings(deps: ToolBindingDeps): ToolBindings {
  // Type widening: implementations are contravariant in input type, so we
  // cast to the base type. This is safe because contractToRuntime validates
  // at runtime via Zod schemas.
  // The reader tools (index, search, read) follow the run's code subject; everything else stays local.
  const readerKnowledgeCapability =
    deps.scopedKnowledgeCapability ?? deps.knowledgeCapability;
  const nodeCodeCapability = deps.nodeCodeCapability ?? {
    read: async () => {
      throw new Error("node_code_source_unavailable");
    },
    list: async () => {
      throw new Error("node_code_source_unavailable");
    },
  };
  return {
    [NODE_CODE_READ_NAME]: createNodeCodeReadImplementation({
      nodeCodeCapability,
    }) as AnyToolImplementation,
    [NODE_CODE_LIST_NAME]: createNodeCodeListImplementation({
      nodeCodeCapability,
    }) as AnyToolImplementation,
    [KNOWLEDGE_CONTRIBUTION_READ_NAME]:
      createKnowledgeContributionReadImplementation(
        deps.knowledgeContributionReadCapability ?? {
          read: async () => {
            throw new Error("knowledge_inbox_source_unavailable");
          },
        }
      ) as AnyToolImplementation,
    [WORK_ITEM_READ_NAME]: createWorkItemReadImplementation({
      workItemCapability: deps.workItemCapability,
    }) as AnyToolImplementation,
    // Pure tools (no I/O dependencies)
    [GET_CURRENT_TIME_NAME]:
      getCurrentTimeImplementation as AnyToolImplementation,

    // Knowledge tools (Doltgres-backed knowledge store)
    [GOAL_LIST_NAME]: createGoalListImplementation({
      nodePublicOrigin: deps.nodePublicOrigin,
      knowledgeCapability: deps.knowledgeCapability,
    }) as AnyToolImplementation,
    [KNOWLEDGE_INDEX_NAME]: createKnowledgeIndexImplementation({
      knowledgeCapability: readerKnowledgeCapability,
    }) as AnyToolImplementation,
    [KNOWLEDGE_SEARCH_NAME]: createKnowledgeSearchImplementation({
      // Read at call time by the tool: a review of another node cites THAT node's origin.
      get nodePublicOrigin() {
        return deps.readerNodePublicOrigin?.() ?? deps.nodePublicOrigin;
      },
      knowledgeCapability: readerKnowledgeCapability,
    }) as AnyToolImplementation,
    [KNOWLEDGE_READ_NAME]: createKnowledgeReadImplementation({
      knowledgeCapability: readerKnowledgeCapability,
    }) as AnyToolImplementation,
    [KNOWLEDGE_WRITE_NAME]: createKnowledgeWriteImplementation({
      knowledgeCapability: deps.knowledgeCapability,
    }) as AnyToolImplementation,

    // EDO hypothesis-loop tools (https://node-template.cognidao.org/knowledge/knowledge-recall-path § The Hypothesis Loop)
    // Wired to runtime EdoCapability from the container (createEdoCapability
    // over DoltgresKnowledgeStoreAdapter + DoltgresEdoResolverAdapter).
    [EDO_HYPOTHESIZE_NAME]: createEdoHypothesizeImplementation({
      edoCapability: deps.edoCapability,
    }) as AnyToolImplementation,
    [EDO_DECIDE_NAME]: createEdoDecideImplementation({
      edoCapability: deps.edoCapability,
    }) as AnyToolImplementation,
    [EDO_RECORD_OUTCOME_NAME]: createEdoRecordOutcomeImplementation({
      edoCapability: deps.edoCapability,
    }) as AnyToolImplementation,

    [METRICS_QUERY_NAME]: createMetricsQueryImplementation({
      metricsCapability: deps.metricsCapability,
    }) as AnyToolImplementation,

    [WEB_SEARCH_NAME]: createWebSearchImplementation({
      webSearchCapability: deps.webSearchCapability,
    }) as AnyToolImplementation,

    [REPO_LIST_NAME]: createRepoListImplementation({
      repoCapability: deps.repoCapability,
    }) as AnyToolImplementation,

    [REPO_OPEN_NAME]: createRepoOpenImplementation({
      repoCapability: deps.repoCapability,
    }) as AnyToolImplementation,

    [REPO_SEARCH_NAME]: createRepoSearchImplementation({
      repoCapability: deps.repoCapability,
    }) as AnyToolImplementation,

    [SCHEDULE_LIST_NAME]: createScheduleListImplementation({
      scheduleCapability: deps.scheduleCapability,
    }) as AnyToolImplementation,

    [SCHEDULE_MANAGE_NAME]: createScheduleManageImplementation({
      scheduleCapability: deps.scheduleCapability,
    }) as AnyToolImplementation,

    [VCS_CREATE_BRANCH_NAME]: createVcsCreateBranchImplementation({
      vcsCapability: deps.vcsCapability,
    }) as AnyToolImplementation,

    [VCS_FLIGHT_CANDIDATE_NAME]: createVcsFlightCandidateImplementation({
      vcsCapability: deps.vcsCapability,
    }) as AnyToolImplementation,

    [VCS_GET_CI_STATUS_NAME]: createVcsGetCiStatusImplementation({
      vcsCapability: deps.vcsCapability,
    }) as AnyToolImplementation,

    [VCS_LIST_PRS_NAME]: createVcsListPrsImplementation({
      vcsCapability: deps.vcsCapability,
    }) as AnyToolImplementation,

    [VCS_MERGE_PR_NAME]: createVcsMergePrImplementation({
      vcsCapability: deps.vcsCapability,
    }) as AnyToolImplementation,

    [WORK_ITEM_QUERY_NAME]: createWorkItemQueryImplementation({
      nodePublicOrigin: deps.nodePublicOrigin,
      workItemCapability: deps.workItemCapability,
    }) as AnyToolImplementation,

    [WORK_ITEM_TRANSITION_NAME]: createWorkItemTransitionImplementation({
      workItemCapability: deps.workItemCapability,
    }) as AnyToolImplementation,

    // Shared triage program (story.5108): the twin of PATCH /api/v1/work/items/{id} and of POST .../artifacts.
    [WORK_ITEM_UPDATE_NAME]: createWorkItemUpdateImplementation({
      workItemCapability: deps.workItemCapability,
    }) as AnyToolImplementation,
    [WORK_ITEM_ARTIFACT_RECORD_NAME]:
      createWorkItemArtifactRecordImplementation({
        workItemCapability: deps.workItemCapability,
      }) as AnyToolImplementation,

    // Measured goal reads: core__goal_progress, core__metric_list, core__metric_read, core__metric_history (and the
    // refresh tool, which no operator graph offers and the operator tool bundle does not list).
    ...createMetricTools(deps.goalMetrics, { goalProgress: deps.goalProgress })
      .bindings,
  };
}
