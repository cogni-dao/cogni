// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store`
 * Purpose: Knowledge data plane capability — port, domain types, contribution service, and Zod schemas.
 * Scope: Root barrel exports port interfaces, domain types, and the framework-agnostic contribution service factory. Does not export adapters — those live behind subpath imports.
 * Invariants: PACKAGES_NO_ENV, PACKAGES_NO_LIFECYCLE, PACKAGES_NO_SRC_IMPORTS.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-data-plane, https://node-template.cognidao.org/knowledge/knowledge-branch-design
 * @public
 */

// Goals section (task.0226): the shared store Release owns the goals read and
// its text, so the private copy re-exports them instead of keeping a second
// renderer. The shared session-bundle composer's `@cogni/operator-knowledge-store` peer
// resolves to this barrel and calls `renderGoalsLines` from here. Retires with
// the private-store swap for the Release.
export {
  type GoalsSection,
  renderGoalsLines,
  resolveGoals,
} from "@cogni/shared-knowledge-store";
// Capability factories (shared across all nodes)
export { createKnowledgeCapability } from "./capability.js";
// Domain types & schemas
export {
  assertWritableConfidence,
  BASELINE_CONFIDENCE_BY_SOURCE,
  CONFIDENCE_EXEMPT_ENTRY_TYPES,
  CONFIDENCE_POLICY_VERSION,
  type ConfidenceCitationBasis,
  type ConfidenceDecision,
  ConfidencePolicyError,
  type ContributionConfidenceInput,
  type ContributionConfidenceResult,
  clampConfidence,
  explainConfidence,
  initializeConfidence,
  isConfidenceExempt,
  MAX_CONTRIBUTION_CONFIDENCE,
  MAX_CONTRIBUTION_RAISE,
  MIN_CONTRIBUTION_CONFIDENCE,
  recomputeConfidence,
  resolveContributionConfidence,
} from "./domain/confidence-policy.js";
// Contribution domain
export {
  type ContributionCitationType,
  ContributionCitationTypeSchema,
  type ContributionCommitRecord,
  ContributionCommitRecordSchema,
  type ContributionDiffEntry,
  ContributionDiffEntrySchema,
  type ContributionMergePreview,
  ContributionMergePreviewSchema,
  type ContributionRecord,
  ContributionRecordSchema,
  type ContributionState,
  ContributionStateSchema,
  KNOWLEDGE_ENTRY_PATCH_FIELDS,
  type KnowledgeContributionEdit,
  KnowledgeContributionEditSchema,
  KnowledgeEntryIdSchema,
  type KnowledgeEntryInput,
  KnowledgeEntryInputSchema,
  type KnowledgeEntryPatch,
  KnowledgeEntryPatchSchema,
  knowledgeEntryPatchIsEmpty,
  type Principal,
  type PrincipalKind,
  PrincipalKindSchema,
  PrincipalSchema,
  type WrittenRowConfidence,
  WrittenRowConfidenceSchema,
} from "./domain/contribution-schemas.js";
// DAO goal list (ONE_GOAL_LIST · NO_GOAL_CAP) — read via KnowledgeStorePort.listActiveGoals
export {
  type ActiveGoal,
  GOAL_ENTRY_TYPE,
  GOAL_ID_PREFIX,
  type GoalCandidateRow,
  isActiveGoalRow,
  selectActiveGoals,
} from "./domain/dao-goals.js";
// Write-pipeline gates (proj.knowledge-syntropy — W0 Gates tier)
export {
  type GateContext,
  type GateError,
  type GateResult,
  type KnowledgeGate,
  KnowledgeGateError,
  type KnowledgeWriteCandidate,
  provenanceGate,
  runGateChain,
  shapeGate,
  V0_DETERMINISTIC_GATES,
} from "./domain/gates/index.js";
// Goal codec (tags ⇄ Goal) + KPI reader registry (goal-loop controller seam)
export {
  type DecodedGoalTags,
  decodeGoalTags,
  encodeGoalTags,
  GOAL_CONFIG_TAG_KEYS,
  GOAL_TAG_KEYS,
  type GoalConfigInput,
  type GoalFromRow,
  goalFromRow,
  isGoalTag,
  stepGraphIdFromTags,
  successCriterionFromTags,
} from "./domain/goal-codec.js";
// Goal + KPI loop seam (proj.knowledge-syntropy — goal-loop controller seam)
export {
  applyStep,
  DEFAULT_LOOP_BUDGET,
  type Goal,
  type GoalLoopDecision,
  type GoalLoopHaltDecision,
  type GoalLoopStepDecision,
  GoalSchema,
  goalLoopDecision,
  haltEdge,
  kpiIdFromStrategy,
  type LoopBudget,
  LoopBudgetSchema,
  type LoopHaltReason,
  LoopHaltReasonSchema,
  type LoopState,
  LoopStateSchema,
  loopHaltReason,
  METRIC_STRATEGY_PREFIX,
  type MetricResolutionStrategy,
  MetricResolutionStrategySchema,
} from "./domain/goal-loop.js";
// Governing guidance index (GOVERNING_SET_DEFINED_ONCE) — read via KnowledgeStorePort.listGoverningIndex
export {
  GOVERNING_ENTRY_TYPES,
  type GoverningCandidateEdge,
  type GoverningCandidateRow,
  type GoverningEntryType,
  type GoverningIndexRow,
  isGoverningEntryType,
  selectGoverningIndex,
} from "./domain/governing.js";
// Knowledge-graph view model (shared assembly, no N+1)
export {
  buildKnowledgeGraph,
  type KnowledgeGraphEdge,
  type KnowledgeGraphModel,
  type KnowledgeGraphNode,
} from "./domain/knowledge-graph.js";
export {
  createConfidenceSmokeReader,
  createExternalCountReader,
  createJudgeReader,
  createKpiReaderRegistry,
  deterministicJudgeScore,
  type ExternalCountReaderConfig,
  type ExternalCountSource,
  JUDGE_KPI_ID,
  type JudgeEvidenceAtom,
  type JudgeEvidenceSource,
  type JudgeInput,
  type JudgeReaderConfig,
  type JudgeScoreFn,
  type OwnConfidenceSource,
} from "./domain/kpi-reader.js";
// Resolver dispatch (pure namespace router: metric: → goal-loop, agent → agent)
export {
  AGENT_STRATEGY,
  classifyResolutionStrategy,
  type ResolverTarget,
} from "./domain/resolver-dispatch.js";
// Write-boundary text normalisation (bug.5062)
export { stripDangerousControlChars } from "./domain/sanitize.js";
// Domain types & schemas
export {
  type Citation,
  CitationSchema,
  type CitationType,
  CitationTypeSchema,
  citedEntryTypesFor,
  type DoltCommit,
  DoltCommitSchema,
  type DoltDiffEntry,
  DoltDiffEntrySchema,
  EDO_ENTRY_TYPES,
  type EntryType,
  EntryTypeSchema,
  EVALUATE_AT_REQUIRED_ENTRY_TYPES,
  HYPOTHESIS_TARGETED_EDGES,
  isEdoEntryType,
  isWorkItemEndpointId,
  type Knowledge,
  KnowledgeSchema,
  type NewCitation,
  NewCitationSchema,
  type NewKnowledge,
  NewKnowledgeSchema,
  RAW_WRITE_REJECTS_TYPES,
  type ResolutionStrategy,
  ResolutionStrategySchema,
  requiresEvaluateAt,
  type SourceType,
  SourceTypeSchema,
} from "./domain/schemas.js";
export { KnowledgeWriteConflictError } from "./domain/write-replay.js";
export { createEdoCapability } from "./edo-capability.js";
export {
  type ContributionAppendResult,
  ContributionConflictError,
  ContributionForbiddenError,
  ContributionNotFoundError,
  ContributionStateError,
  type ContributionWriteResult,
  type CreateEdoDecisionInput,
  type CreateEdoHypothesisInput,
  type CreateEdoOutcomeInput,
  EmptyKnowledgePatchError,
  type KnowledgeContributionPort,
} from "./port/contribution.port.js";
// EDO resolver port (hypothesis loop)
export type {
  ChainDirection,
  ChainNode,
  EdoResolverPort,
  PendingResolutionsOptions,
  ResolutionEdge,
  ResolutionInput,
  ResolutionResult,
  WalkChainOptions,
} from "./port/edo-resolver.port.js";
// Port interfaces + domain-registry types/errors
export {
  type CitationLinkPage,
  type CitationLinkSummary,
  CitationTargetNotFoundError,
  CitationTypeMismatchError,
  type Domain,
  DomainAlreadyRegisteredError,
  DomainNotEmptyError,
  DomainNotRegisteredError,
  type DomainPatch,
  EdoEntryTypeRequiresAtomicToolError,
  HypothesisMissingEvaluateAtError,
  KnowledgeBusyError,
  type KnowledgeStorePort,
  KnowledgeWriteOutcomeUnknownError,
  KnowledgeWriteScopeRequiredError,
  type KnowledgeWriteSession,
  type NewDomain,
  type WorkEdoPage,
} from "./port/knowledge-store.port.js";
// KPI reader port (goal-loop — verifier-independent metric read)
export {
  type KpiReader,
  type KpiReaderRegistry,
  NonIndependentKpiReaderError,
} from "./port/kpi-reader.port.js";
// Contribution service (framework-agnostic, cross-node shared)
export {
  type AppendCommitBody,
  type ContributionService,
  type ContributionServiceDeps,
  type CreateBody,
  type CreateEdoDecisionBody,
  type CreateEdoHypothesisBody,
  type CreateEdoOutcomeBody,
  createContributionService,
  defaultCanMergeKnowledge,
  type ListQuery,
} from "./service/contribution-service.js";
// Auth helpers
export {
  type PrincipalAuthSource,
  type SessionUserLike,
  sessionUserToPrincipal,
} from "./util/session-to-principal.js";
