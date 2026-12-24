// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server`
 * Purpose: Hex entry file for server adapters - canonical import surface.
 * Scope: Re-exports only public server adapter implementations with named exports. Does not export test doubles or internal utilities.
 * Invariants: Named exports only, no export *, runtime implementations
 * Side-effects: none (at import time - adapters have runtime effects when instantiated)
 * Notes: Enforces architectural boundaries via ESLint entry-point rules
 * Links: Used by bootstrap layer for DI container assembly
 * @public
 */

// Scheduling adapters - re-exported from @cogni/db-client package
// Split by trust boundary: User (appDb, RLS enforced), Worker (serviceDb, BYPASSRLS)
export {
  DrizzleExecutionGrantUserAdapter,
  DrizzleExecutionGrantWorkerAdapter,
  DrizzleExecutionRequestAdapter,
  DrizzleGraphRunAdapter,
  DrizzleScheduleUserAdapter,
  DrizzleScheduleWorkerAdapter,
  type LoggerLike,
} from "@cogni/db-client";
export type { EvmOnchainClient } from "@/shared/web3/onchain/evm-onchain-client.interface";
export { UserDrizzleAccountService } from "./accounts/drizzle.adapter";
export type { AgentCatalogProvider } from "./ai/agent-catalog.provider";
// Agent discovery infrastructure
export { AggregatingAgentCatalog } from "./ai/aggregating-agent-catalog";
export type {
  ExecutionCodeSubject,
  ExecutionScope,
} from "./ai/execution-scope";
// Execution scope (ALS) — per-run billing + actor context for tools
export {
  findExecutionScope,
  getExecutionScope,
  runInScope,
} from "./ai/execution-scope";
export {
  type CompletionStreamFn,
  type CompletionStreamParams,
  type CompletionStreamResult,
  type CompletionUnitParams,
  type CompletionUnitResult,
  InProcCompletionUnitAdapter,
  type InProcCompletionUnitDeps,
} from "./ai/inproc-completion-unit.adapter";
// LangGraph providers
export {
  type CompletionUnitAdapter,
  // Dev server providers (langgraph dev, port 2024)
  createLangGraphDevClient,
  // Discovery-only provider (no execution deps)
  LANGGRAPH_INPROC_AGENT_CATALOG_PROVIDER_ID,
  // Execution provider (requires CompletionUnitAdapter)
  LANGGRAPH_PROVIDER_ID,
  type LangGraphCatalog,
  type LangGraphCatalogEntry,
  LangGraphDevAgentCatalogProvider,
  type LangGraphDevClientConfig,
  LangGraphDevProvider,
  type LangGraphDevProviderConfig,
  LangGraphInProcAgentCatalogProvider,
  LangGraphInProcProvider,
  type SubjectGrounding,
  type SubjectGroundingLoader,
  selectArchitectEntryId,
} from "./ai/langgraph";
export { LiteLlmAdapter } from "./ai/litellm.adapter";
export { RedisRunStreamAdapter } from "./ai/redis-run-stream.adapter";
export {
  createRemoteKnowledgeCapability,
  REMOTE_INDEX_LIMIT,
  readIndexRows,
  remoteFailureToExecutionCode,
  toRemoteExecutionError,
} from "./ai/remote-knowledge-capability";
export {
  TavilyWebSearchAdapter,
  type TavilyWebSearchConfig,
} from "./ai/tavily-web-search.adapter";
export {
  DrizzleThreadPersistenceAdapter,
  MAX_THREAD_MESSAGES,
} from "./ai/thread-persistence.adapter";
export { DrizzleAiTelemetryAdapter } from "./ai-telemetry/drizzle.adapter";
export {
  type CreateTraceWithIOParams,
  LangfuseAdapter,
  type LangfuseAdapterConfig,
  type LangfuseSpanHandle,
} from "./ai-telemetry/langfuse.adapter";
export {
  AkashComputeAdapter,
  type AkashComputeAdapterConfig,
  AkashComputeError,
  type AkashComputeErrorCode,
} from "./compute/akash-compute.adapter";
export { AkashNativeStateReader } from "./compute/akash-native-state.adapter";
export { DrizzleAkashTxAllocationLedger } from "./compute/akash-tx-allocation-ledger.adapter";
export { AkashTxSourcesClient } from "./compute/akash-tx-sources.client";
export {
  CherryComputeAdapter,
  type CherryComputeAdapterConfig,
  CherryComputeError,
  type CherryComputeErrorCode,
} from "./compute/cherry-compute.adapter";
export { DrizzleComputeCostStore } from "./compute/compute-cost-store.adapter";
export {
  KubernetesMigrationJobAdapter,
  migrationJobName,
} from "./compute/kubernetes-migration-job.adapter";
export {
  createDefaultProviderOutcomeStore,
  DrizzleProviderOutcomeStore,
} from "./compute/provider-outcome-store";
export { ProviderProxyLogsClient } from "./compute/provider-proxy-logs.adapter";
// Bounded, SSRF-safe workload probes. Exported for the dedicated actuator process,
// which must prove "serving at the expected SHA" without importing an adapter internal.
export {
  safeHostRoutedVersionProbe,
  safeReadyzProbe,
  safeVersionProbe,
} from "./compute/safe-version-probe";
// Connection broker adapter
export {
  ConnectionDecryptionError,
  ConnectionNotFoundError,
  DrizzleConnectionBrokerAdapter,
  type DrizzleConnectionBrokerConfig,
  type TokenRefreshFn,
} from "./connections/drizzle-broker.adapter";
export { type Database, getAppDb } from "./db/client";
export {
  HttpReliabilityRecoveryAdapter,
  PinoDatabaseContainmentAuditWriter,
  PostgresAdminSqlAdapter,
  PostgresDatabaseContainmentControlAdapter,
  PostgresDatabaseRecoveryBeginAdapter,
  PostgresDatabaseRecoveryProbeAdapter,
  PostgresDatabaseRecoveryVerificationAdapter,
  PostgresDatabaseRecoveryWatchdogAdapter,
  PostgresReadmitSqlAdapter,
  RecoveryLedgerDatabaseContainmentAdapter,
} from "./db/database-containment-production.adapter";
export {
  createCellAdminRecoveryControls,
  createCellReadmitRecoveryControls,
  observeDatabaseCellNativeControl,
  PostgresDatabaseCellPressureAdapter,
  PostgresDatabaseCellRecoveryProbeAdapter,
  routeCellRecoveryBegin,
  routeCellRecoveryVerification,
} from "./db/database-recovery-cell.adapter";
export { DrizzleCatalogNodeRegistryAdapter } from "./db/drizzle-catalog-node-registry.adapter";
export {
  ProbeDeployAdapter,
  type ProbeDeployConfig,
} from "./deploy/probe-deploy.adapter";
export { DrizzleGovernanceStatusAdapter } from "./governance/drizzle-governance-status.adapter";
export {
  JoseIdentityAttestationSigner,
  OperatorIdentityAttestationRepository,
  type OperatorIdentityAttestationRepositoryConfig,
} from "./identity/identity-attestation.adapter";
export {
  drizzleUsersForWallets,
  extractRepoSpecApprovers,
  NodeApproverReadError,
  RepoSpecNodeApproverReader,
  type RepoSpecNodeApproverReaderDeps,
} from "./identity/repo-spec-node-approver-reader.adapter";
export {
  ALCHEMY_ADAPTER_VERSION,
  AlchemyWebhookNormalizer,
} from "./ingestion/alchemy-webhook";
export {
  GITHUB_ADAPTER_VERSION,
  GitHubWebhookNormalizer,
} from "./ingestion/github-webhook";
export {
  createGrafanaMimirAdapter,
  discoverGrafanaMimirSource,
  type GrafanaMimirSource,
} from "./metrics/grafana-mimir.adapter";
export {
  buildReliabilityReadinessQuery,
  type MimirAdapterConfig,
  MimirMetricsAdapter,
  TemplateQueryError,
  type TemplateQueryErrorCode,
} from "./metrics/mimir.adapter";
export { ActuatorPayer } from "./node-deploy/actuator-payer.adapter";
export { AdvisoryLeader } from "./node-deploy/advisory-leader.adapter";
export { AkashChainTruth } from "./node-deploy/akash-chain-truth.adapter";
export {
  CloudflareDnsRecords,
  resolveCloudflareZoneId,
} from "./node-deploy/cloudflare-dns.adapter";
export { DeliveryKpiSource } from "./node-deploy/delivery-kpi-source.adapter";
export { FleetObservationReader } from "./node-deploy/fleet-observation-reader.adapter";
export { HttpProbe } from "./node-deploy/http-probe.adapter";
export { ImageCatalogNodes } from "./node-deploy/image-catalog.adapter";
export { ImageCatalogNodeSource } from "./node-deploy/image-catalog-source.adapter";
export { KubernetesMeshKeys } from "./node-deploy/mesh-keys.adapter";
export { EsoNodeRuntimeSecrets } from "./node-deploy/node-runtime-secrets.adapter";
export { PostgresNodeDeployStore } from "./node-deploy/postgres-store.adapter";
// DEV-ONLY adapters (ConsolePayer pays straight from a Console key; FileStatePasswords writes secrets
// to disk) are deliberately NOT exported here: the production sequencer bootstrap imports this barrel,
// and a dev payer must be unreachable from it. Only `scripts/node-deploy-local.ts` imports them, by path.
export { KubernetesStatePasswords } from "./node-deploy/state-secrets.adapter";
export { HttpsSubstrateRequestSource } from "./node-deploy/substrate-request.adapter";
export {
  GitHubNodeDeploymentTopologyAdapter,
  type NodeDeploymentFileReader,
  PublicGitHubNodeDeploymentFileReader,
} from "./node-deployment/github-node-deployment-topology.adapter";
export { HttpNodeProber } from "./node-flight/node-prober.adapter";
export {
  LiveNodeRegistryAdapter,
  type LiveNodeRegistryDeps,
} from "./node-registry/live-node-registry.adapter";
export {
  type LivenessRollup,
  type NodeLiveness,
  type ProdLivenessConfig,
  type ProdLivenessDeps,
  resolveNodeLiveness,
} from "./node-registry/prod-liveness";
export { DrizzleNodeMigrationReportStore } from "./observability/drizzle-node-migration-report.adapter";
export { HttpLangfuseGatewayReceiptVerifier } from "./observability/langfuse-gateway-receipt.adapter";
export { HttpLangfuseOwnershipVerifier } from "./observability/langfuse-ownership.adapter";
export { HttpLangfuseReader } from "./observability/langfuse-reader.adapter";
export { HttpLangfuseRootOwnershipVerifier } from "./observability/langfuse-root-ownership.adapter";
export { HttpLokiPusher } from "./observability/loki-push.adapter";
export { HttpLokiReader } from "./observability/loki-reader.adapter";
export { GhcrBuiltImageResolver } from "./oci/ghcr-built-image.adapter";
export { ViemEvmOnchainClient } from "./onchain/viem-evm-onchain-client.adapter";
export { ViemTreasuryAdapter } from "./onchain/viem-treasury.adapter";
export { UserDrizzlePaymentAttemptRepository } from "./payments/drizzle-payment-attempt.adapter";
export { EvmRpcOnChainVerifierAdapter } from "./payments/evm-rpc-onchain-verifier.adapter";
export { PonderOnChainVerifierAdapter } from "./payments/ponder-onchain-verifier.adapter";
export { SplitPaymentRailGuardAdapter } from "./payments/split-payment-rail-guard.adapter";
export {
  GitLsFilesAdapter,
  type GitLsFilesAdapterConfig,
  RepoPathError,
  RipgrepAdapter,
  type RipgrepAdapterConfig,
} from "./repo";
export { GitHubCandidateBacklogSource } from "./review/candidate-backlog-source.adapter";
// Review GitHub plane (worker-delegated PR review — bug.5000)
export {
  CHECK_RUN_NAME as REVIEW_CHECK_RUN_NAME,
  createGithubReviewAdapter,
  type GithubReviewAdapter,
} from "./review/github-review.adapter";
export { GitHubReviewKpiSource } from "./review/review-kpi-source.adapter";
// Node self-serve secrets — OpenBao writer adapter (design.node-self-serve-secrets).
export {
  OpenBaoSecretsAdapter,
  type OpenBaoSecretsAdapterDeps,
} from "./secrets/openbao-secrets.adapter";
// NOTE: Sandbox adapters (SandboxRunnerAdapter, SandboxGraphProvider) are NOT
// re-exported here. They pull in dockerode → ssh2 → cpu-features (native addon)
// which breaks Turbopack bundling. Import directly from subpath when needed:
//   import { SandboxAgentCatalogProvider } from "@/adapters/server/sandbox/sandbox-agent-catalog.provider"
//   const { SandboxGraphProvider, ... } = await import("@/adapters/server/sandbox")
// Temporal adapters - schedule control
export {
  TemporalScheduleControlAdapter,
  type TemporalScheduleControlConfig,
} from "./temporal";
export { SystemClock } from "./time/system.adapter";
export {
  AppOrPublicDeclarationReader,
  GitHubPublicReader,
} from "./vcs/github-declaration-reader.adapter";
// VCS capability (GitHub App adapter)
export {
  type NodeCodeAdmissionPolicy,
  REVIEW_NODE_CODE_POLICY,
} from "./vcs/github-node-code.adapter";
// Operator-only GitHub-App repo writer — node formation + candidate-flight prep.
export {
  type ForkFromTemplateInput,
  GitHubRepoWriter,
  type GitHubRepoWriterConfig,
  listCatalogNodesVia,
  type OpenNodeAppPrInput,
  type OpenNodeAppPrResult,
  type PackageImageTagExistsInput,
} from "./vcs/github-repo-write";
export {
  GitHubVcsAdapter,
  type GitHubVcsAdapterConfig,
} from "./vcs/github-vcs.adapter";
export {
  createHttpWorkMergeReadiness,
  type HttpWorkMergeReadinessDeps,
} from "./vcs/http-work-merge-readiness";
export {
  canonicalizeJson,
  computeReadinessDigest,
  createLocalWorkMergeReadiness,
  type EvaluateLocalReadinessInput,
  evaluateLocalWorkMergeReadiness,
  type LocalWorkMergeReadinessDeps,
  parseSpecRef,
  prUrlsMatch,
  resolveWorkAuthorFromHistory,
} from "./vcs/local-work-merge-readiness";
export {
  createPostgresCandidateReleaseServed,
  createPostgresVcsMergeReceiptStore,
} from "./vcs/postgres-vcs-merge-receipts";

// NOTE: PrivyOperatorWalletAdapter lives in @cogni/operator-wallet/adapters/privy.
// @privy-io/node is heavy — lazy-import in container.ts only.

export { observeAppliedCellManaged } from "./compute/database-cell-applied-managed.adapter";
export { ReadOnlyAppliedDatabaseCellObserver } from "./compute/database-cell-applied-observer.adapter";
export { DrizzleDatabaseCellBindingStore } from "./compute/database-cell-binding-store.adapter";
export { PostgresDatabaseCellObserver } from "./compute/database-cell-observer.adapter";

export {
  AKASH_PRODUCTION_OWNER,
  akashCreditReader,
  readAkashBlocksPerDay,
} from "./finance/akash-credit.reader";
export { cherryFinanceReader } from "./finance/cherry-finance.reader";
export {
  CREDITED_STATUS,
  creditedPurchasesQuery,
} from "./finance/credit-purchase-income.query";
export { domainExpiryReader } from "./finance/domain-expiry.reader";
export { grafanaOverageReader } from "./finance/grafana-overage.reader";
export {
  akashHostingReaders,
  collapseAkash,
  readAkashReports,
  unavailableFinanceReader,
} from "./finance/operator-finance.adapter";
