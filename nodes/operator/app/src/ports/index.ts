// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@ports`
 * Purpose: Client-safe port facade — canonical import surface for port interfaces and errors.
 * Scope: Re-exports public port interfaces and error classes from local port files. Does NOT re-export packages with node: transitive deps (those live in @/ports/server). Does not contain implementations.
 * Invariants: Named exports only, no runtime coupling except error classes, no export *,
 *             no imports that transitively reach node: builtins.
 * Side-effects: none
 * Notes: Server-only ports (e.g. @cogni/scheduler-core) live in @/ports/server.
 *        See bug.0147 for the environment-safe split rationale.
 * Links: @/ports/server (server-only surface), .dependency-cruiser.cjs
 * @public
 */

export type { GraphId, ModelCapabilities, ModelRef } from "@cogni/ai-core";
export { ModelCapabilitiesSchema, ModelRefSchema } from "@cogni/ai-core";
export type {
  ExecutionContext,
  GraphExecutorPort,
  GraphFinal,
  GraphRunRequest,
  GraphRunResult,
  RunStreamEntry,
  RunStreamPort,
} from "@cogni/graph-execution-core";
export {
  RUN_STREAM_BLOCK_MS,
  RUN_STREAM_DEFAULT_TTL_SECONDS,
  RUN_STREAM_KEY_PREFIX,
  RUN_STREAM_MAX_EVENT_BYTES,
  RUN_STREAM_MAXLEN,
} from "@cogni/graph-execution-core";
// Scheduling ports moved to @/ports/server — @cogni/scheduler-core uses node:util
// and contaminates client bundles via barrel re-export. Server-only consumers
// must import from "@/ports/server" instead.
export {
  type AccountService,
  type BillingAccount,
  BillingAccountNotFoundPortError,
  type ChargeReceiptParams,
  type ChargeReceiptProvenance,
  type CreditLedgerEntry,
  InsufficientCreditsPortError,
  isBillingAccountNotFoundPortError,
  isInsufficientCreditsPortError,
  isVirtualKeyNotFoundPortError,
  type ServiceAccountService,
  VirtualKeyNotFoundPortError,
} from "./accounts.port";
export type { AgentCatalogPort, AgentDescriptor } from "./agent-catalog.port";
export type {
  AiTelemetryPort,
  CreateTraceWithIOParams,
  InvocationStatus,
  LangfusePort,
  LangfuseSpanHandle,
  RecordInvocationParams,
} from "./ai-telemetry.port";
export {
  type AkashAllocationProbe,
  type AkashLeaseLogDescriptor,
  type AkashTxActuatorPort,
  type AkashTxAllocationLedgerPort,
  type AkashTxAllocationPolicy,
  type AkashTxAllocationRecord,
  type AkashTxAllocationState,
  type AkashTxCompositeVerdict,
  type AkashTxConsolePort,
  type AkashTxCreateResult,
  type AkashTxDatabaseCellRecoveryInput,
  AkashTxError,
  type AkashTxErrorCode,
  type AkashTxLeaseLogSource,
  type AkashTxLeaseLogSources,
  type AkashTxManagedDeploymentDefinition,
  type AkashTxMigrationPhase,
  type AkashTxMigrationPort,
  type AkashTxMigrationStep,
  type AkashTxObservation,
  type AkashTxProviderOutcomesPort,
  type AkashTxResource,
  type AkashTxStaleAllocation,
  type AkashTxSweepReport,
  type AkashTxWorkloadIdentity,
} from "./akash-tx.port";
export type {
  AttributionEpoch,
  AttributionPoolComponent,
  AttributionSelection,
  AttributionStatement,
  AttributionStatementSignature,
  AttributionStore,
  EpochUserProjection,
  IngestionCursor,
  IngestionReceipt,
} from "./attribution-store.port";
export type {
  BillingContext,
  BillingResolver,
  PreflightCreditCheckFn,
} from "./billing-context";
export type { BuiltImageResolverPort } from "./built-image.port";
export { BuiltImageRegistryError } from "./built-image.port";
export type {
  CandidateBacklogSourcePort,
  CandidateOpenPr,
  CandidateRepo,
} from "./candidate-backlog.port";
export type {
  CatalogNodeOwnerProjection,
  CatalogNodeRegistryPort,
  CatalogNodeRegistryReconcileSummary,
} from "./catalog-node-registry.port";
export type { Clock } from "./clock.port";
export type {
  ComputeCostAmount,
  ComputeCostEvidencePort,
  ComputeCostIntervalState,
  ComputeCostRate,
  ComputeCostReport,
  ComputeCostStorePort,
  ComputeResourceCostEvidence,
  ComputeResourceCostIdentity,
} from "./compute-cost.port";
export { ComputeCostInvariantError } from "./compute-cost.port";
export {
  ComputeLifecycleError,
  type ComputeLifecycleFailureKind,
  type ComputeLifecycleFailureReason,
} from "./compute-workload-lifecycle.port";
export type {
  ComputeWorkloadMigrationInput,
  ComputeWorkloadMigrationPhase,
  ComputeWorkloadMigrationPort,
} from "./compute-workload-migration.port";
export type {
  ConnectionBrokerPort,
  ConnectionScope,
  ResolvedConnection,
} from "./connection-broker.port";
export type {
  DatabaseCellAppliedProbeQualificationPort,
  DatabaseCellAppliedRegistrationEvidencePort,
  DatabaseCellAppliedRegistrationFacts,
  DatabaseCellAppliedRegistrationPort,
  DatabaseCellBindingPort,
  DatabaseCellBindingReference,
  DatabaseCellCutoverReference,
  DatabaseCellNativeObserverPort,
  DatabaseCellNativeProof,
} from "./database-cell-binding.port";
export type {
  DatabaseCellPressureObservation,
  DatabaseCellPressurePort,
} from "./database-cell-pressure.port";
export type {
  DatabaseCellActionReceipt,
  DatabaseCellAllocation,
  DatabaseCellCapacity,
  DatabaseCellCostRate,
  DatabaseCellMetricIdentity,
  DatabaseCellMetricsExporterPort,
  DatabaseCellMetricsTarget,
  DatabaseCellPhase,
  DatabaseCellStatus,
  DatabaseContainmentAction,
  DatabaseContainmentPort,
  DatabaseContainmentReason,
  DatabaseContainmentStatus,
  DatabaseContainmentStatusPort,
  DatabaseDsnPair,
  DatabaseDsnRotationInput,
  DatabaseDsnRotationPort,
  DatabaseDsnRotationResult,
  DatabaseDsnSecretsPlanePort,
  DatabaseDsnSecretsReadInput,
  DatabaseDsnSecretsReadResult,
  DatabaseDsnSecretsWriteResult,
  DatabaseEnvironment,
  DatabasePlacementResolverPort,
  DatabaseReadmissionPort,
  DatabaseRecoveryBeginPort,
  DatabaseRecoveryContainmentReceipt,
  DatabaseRecoveryContainPort,
  DatabaseRecoveryIdentity,
  DatabaseRecoveryIncident,
  DatabaseRecoveryLedgerReaderPort,
  DatabaseRecoveryProbeObservation,
  DatabaseRecoveryProbePort,
  DatabaseRecoveryVerificationPort,
  DatabaseRecoveryWatchdogPort,
  DatabaseRuntimeSecretSyncPort,
  DatabaseStateCellPort,
  DatabaseTier,
  ProvisionDatabaseCellInput,
  ReliabilityReadmitPort,
  ReliabilityRecoveryCheck,
  ReliabilityRecoveryReaderPort,
  ReliabilityStatusReaderPort,
} from "./database-containment.port";
export { DATABASE_CELL_METRIC_LABEL_KEYS } from "./database-containment.port";
export type {
  DeliveryClosingAttemptFacts,
  DeliveryDrainFacts,
  DeliveryKpiSourcePort,
  DeliveryLaneFacts,
  DeliveryProbeResult,
  DeliveryReleaseFacts,
  DeliveryScope,
} from "./delivery-kpi.port";
export type {
  CancelCandidateMaintenanceInput,
  CancelCandidateMaintenanceResult,
  CandidateFlightDispatchResult,
  CatalogNodeDefinition,
  ClassifyEnvManagerPrInput,
  DeclarationReadPort,
  DeployPlanePort,
  EnvManagerPrClassificationResult,
  NodeInfraReconcileResult,
  NodePromoteResult,
  NodeSourceResolverPort,
  ObservedWorkflowDispatchResult,
  PreparedNodeRefCandidateFlight,
  PrepareNodeRefCandidateFlightInput,
  PromoteNodeFromPreviewInput,
  PromoteNodeInput,
  ReconcileNodeInfraInput,
  ResolvedNodeRepo,
  ResolvedNodeSource,
  ResolveNodeRepoInput,
  SharedLaneInfraEnv,
} from "./deploy-plane.port";
export type {
  EdgeCatalogNode,
  EdgeHostCatalogPort,
} from "./edge-host-catalog.port";
export type { EpochsRead } from "./epochs-read.port";
export { EpochsReadError } from "./epochs-read.port";
export type {
  FleetLanesDownReading,
  FleetObservationReaderPort,
} from "./fleet-observation.port";
export type {
  GovernanceRun,
  GovernanceStatusPort,
  UpcomingRun,
} from "./governance-status.port";
export type {
  IdentityAttestationGithubIdentity,
  IdentityAttestationJwtClaims,
  IdentityAttestationNode,
  IdentityAttestationRepositoryPort,
  IdentityAttestationSignerPort,
} from "./identity-attestation.port";
export type {
  KnowledgeRead,
  KnowledgeReadCounter,
  KnowledgeReaderClass,
} from "./knowledge-read-counter.port";
export type {
  LangfuseObservationPage,
  LangfuseObservationQuery,
  LangfuseOwnershipPort,
  LangfuseReaderPort,
  LangfuseTraceQuery,
  LangfuseTraceSummary,
} from "./langfuse-reader.port";
export type {
  LeaseLogPushPort,
  LeaseLogStream,
  ProviderLeaseLogLine,
  ProviderLeaseLogReaderPort,
} from "./lease-log.port";
// LlmError types re-exported for adapters (adapters can only import from ports)
// Features should import directly from @/core
export {
  type AiExecutionErrorCode,
  type ChatDeltaEvent,
  type CompletionFinalResult,
  type CompletionStreamParams,
  classifyLlmErrorFromStatus,
  type GraphLlmCaller,
  isLlmError,
  type JsonSchemaObject,
  type LlmCaller,
  type LlmCompletionResult,
  LlmError,
  type LlmErrorKind,
  type LlmService,
  type LlmToolCall,
  type LlmToolCallDelta,
  type LlmToolChoice,
  type LlmToolDefinition,
  type Message,
  normalizeErrorToExecutionCode,
} from "./llm.port";
export type {
  LokiInstantQuery,
  LokiInstantReaderPort,
  LokiLogLine,
  LokiQueryRange,
  LokiReaderPort,
  LokiVectorSample,
} from "./loki-reader.port";
export type {
  InstantQueryParams,
  MetricsQueryPort,
  MetricTemplate,
  MetricWindow,
  PrometheusDataPoint,
  PrometheusInstantResult,
  PrometheusInstantValue,
  PrometheusRangeResult,
  PrometheusTimeSeries,
  RangeQueryParams,
  RegionalReadinessMetric,
  ReliabilityEnvironment,
  ReliabilityMetricsSnapshot,
  ReliabilityQueryParams,
  TemplateDataPoint,
  TemplateQueryParams,
  TemplateQueryResult,
  TemplateSummary,
} from "./metrics-query.port";
export type { ModelCatalogPort } from "./model-catalog.port";
export type {
  ModelOption,
  ModelProviderPort,
  ProviderContext,
} from "./model-provider.port";
export type { ModelProviderResolverPort } from "./model-provider-resolver.port";
export type { NodeAddressPort } from "./node-address.port";
export { NodeAddressError } from "./node-address.port";
export type {
  NodeApproverRead,
  NodeApproverReader,
  NodeApproverTarget,
  NodeApproverUnavailableReason,
} from "./node-approver-reader.port";
export type {
  AttemptMesh,
  AttemptPatch,
  AttemptPhase,
  AttemptRow,
  AttemptStep,
  ChainTruthPort,
  ChainTruthReadOptions,
  DesiredRow,
  DesiredState,
  DnsOnlyRecordInput,
  DnsRecord,
  DnsRecordInput,
  DnsRecordsPort,
  HostNotRoutedStrike,
  HttpResult,
  NodeWorkloadSpec,
  PayerCreateRequest,
  PayerErrorCode,
  PayerPort,
  PayerResource,
  PayerSpec,
  ProbePort,
  RecordReleaseInput,
  ReleaseRow,
  RequestStopResult,
  SecretsPort,
  SelectionRow,
  SequencerClock,
  SequencerLog,
  StopRecord,
  StorePort,
  SubstrateTransport,
  WorkloadKey,
} from "./node-deploy.port";
export {
  buildCogniKey,
  buildIdentity,
  consecutiveFailures,
  DnsZoneIdentityError,
  IN_FLIGHT_PHASES,
  isTestEnvKey,
  isTestEnvSpec,
  keyString,
  MAX_ATTEMPT_STEPS,
  PayerError,
  SERVED_ATTEMPT_PHASES,
  TEST_ENV_KEY_RE,
  TEST_ENV_MARKER_ENV,
  withResolvedImage,
} from "./node-deploy.port";
export type {
  NodeDeployedService,
  NodeDeploymentTopologyPort,
} from "./node-deployment-topology.port";
export type {
  AssertLiveResult,
  EnvFlightStatus,
  FlightEnv,
  LiveProbes,
  NodeFlightStatus,
  NodeIdentity,
  NodeProber,
  RunCarriesResult,
  RungStatus,
  ServingResult,
} from "./node-flight.port";
export type {
  CreatePreAuthKeyInput,
  HeadscaleDeviceId,
  HeadscaleKeyId,
  HeadscaleUser,
  MeshApiKey,
  MeshDevice,
  MeshKeyStorePort,
  MeshPolicy,
  MeshPreAuthKey,
  MeshUser,
  MintedPreAuthKey,
  NodeMeshErrorCode,
  NodeMeshErrorReason,
  NodeMeshPort,
  PublishedSubstrateRequest,
  StoredMeshKey,
  SubstrateRequestSourcePort,
} from "./node-mesh.port";
export {
  headscaleDeviceId,
  headscaleKeyId,
  headscaleUser,
  isNodeMeshError,
  MESH_ATTEMPT_SECRET_NAME_RE,
  NodeMeshError,
} from "./node-mesh.port";
export type {
  NodeMigrationReportRecord,
  NodeMigrationReportStorePort,
  RecordNodeMigrationReportInput,
  RecordNodeMigrationReportOutcome,
} from "./node-migration-report.port";
export type {
  NodeKind,
  NodeRegistryPort,
  NodeSummary,
} from "./node-registry.port";
export type {
  NodeCatalogEntry,
  NodeCatalogPort,
  NodeRuntimeSecretsErrorCode,
  NodeRuntimeSecretsPort,
} from "./node-runtime.port";
export { NodeRuntimeSecretsError } from "./node-runtime.port";
export type {
  OnChainVerifier,
  VerificationResult,
  VerificationStatus,
} from "./onchain-verifier.port";
export type {
  EnsureGeneratedKeysInput,
  EnsureGeneratedKeysResult,
  GeneratedSecretRecipe,
  OperatorSecretsPlanePort,
  SecretWriteOp,
  WriteNodeSecretInput,
  WriteNodeSecretResult,
} from "./operator-secrets-plane.port";
export type { OperatorWalletPort } from "./operator-wallet.port";
export {
  type CreatePaymentAttemptParams,
  isPaymentAttemptNotFoundPortError,
  isTxHashAlreadyBoundPortError,
  type LogPaymentEventParams,
  type PaymentAttempt,
  PaymentAttemptNotFoundPortError,
  /** @deprecated Use PaymentAttemptUserRepository + PaymentAttemptServiceRepository */
  type PaymentAttemptRepository,
  type PaymentAttemptServiceRepository,
  type PaymentAttemptStatus,
  type PaymentAttemptUserRepository,
  type PaymentErrorCode,
  TxHashAlreadyBoundPortError,
} from "./payment-attempt.port";
export {
  isPaymentRailMisconfiguredPortError,
  type PaymentRailGuardConfig,
  type PaymentRailGuardPort,
  type PaymentRailMisconfigurationCode,
  PaymentRailMisconfiguredPortError,
} from "./payment-rail-guard.port";
export type {
  ReceiptDelivery,
  ReceiptDeliveryTarget,
} from "./receipt-delivery.port";
export type {
  RemoteIndexRow,
  RemoteKnowledgeFailure,
  RemoteKnowledgeFailureCode,
  RemoteKnowledgeReadPort,
  RemoteKnowledgeTarget,
} from "./remote-knowledge.port";
export { isRemoteKnowledgeFailure } from "./remote-knowledge.port";
export type {
  ReviewCheckFacts,
  ReviewKpiRepo,
  ReviewKpiSourcePort,
  ReviewPrFacts,
  ReviewPrSelector,
} from "./review-kpi.port";
export type {
  ProxyBillingEntry,
  SandboxErrorCode,
  SandboxLlmProxyConfig,
  SandboxMount,
  SandboxNetworkMode,
  SandboxProgramContract,
  SandboxRunnerPort,
  SandboxRunResult,
  SandboxRunSpec,
  SandboxVolumeMount,
} from "./sandbox-runner.port";
// Ingestion ports - re-exported from @cogni/ingestion-core package
export type {
  ActivityEvent,
  CollectParams,
  CollectResult,
  DataSourceRegistration,
  PollAdapter,
  SourceAdapter,
  StreamCursor,
  StreamDefinition,
  WebhookNormalizer,
} from "./source-adapter.port";
export {
  ThreadConflictError,
  type ThreadPersistencePort,
  type ThreadSummary,
} from "./thread-persistence.port";
export type {
  EmitAiEvent,
  ToolEffect,
  ToolExecFn,
  ToolExecResult,
} from "./tool-exec.port";
export type {
  TokenBalance,
  TreasuryReadPort,
  TreasurySnapshot,
} from "./treasury-read.port";
export type {
  TreasurySettlementOutcome,
  TreasurySettlementPort,
} from "./treasury-settlement.port";
export type {
  ClaimWorkItemSessionResult,
  WorkItemSessionPort,
  WorkItemSessionRecord,
  WorkItemSessionStatus,
} from "./work-item-session.port";
export type {
  CandidateReleaseServedPort,
  CheckWorkMergeReadinessInput,
  NewVcsMergeReceipt,
  VcsMergeReceiptStore,
  WorkMergeReadinessPort,
  WorkMergeReadinessResult,
} from "./work-merge-readiness.port";
