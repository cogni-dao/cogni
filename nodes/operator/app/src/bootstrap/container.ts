// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/container`
 * Purpose: Dependency injection container for application composition root with environment-based adapter selection.
 * Scope: Wire adapters to ports for runtime dependency injection. Provides webhookRegistrations for ingestion route, Temporal WorkflowClient singleton. Does not handle request-scoped lifecycle.
 * Invariants: Ports bound once per process; request/session dependencies stay lazy; Temporal connection init is race-safe.
 * Side-effects: IO (initializes logger and emits startup log on first access)
 * Notes: LLM always uses LiteLlmAdapter; stack tests route to mock-openai-api. ContainerConfig controls wrapper behavior.
 * Links: Used by API routes and other entry points; configure adapters here for DI.
 * @public
 */

import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import type { ToolSourcePort } from "@cogni/ai-core";
import type {
  ComputeResourcePort,
  DeployCapability,
  EdoCapability,
  KnowledgeCapability,
  MetricsCapability,
  RepoCapability,
  VcsCapability,
  WebSearchCapability,
} from "@cogni/ai-tools";
import { VCS_TOOL_BUNDLE } from "@cogni/ai-tools";
import type { AttributionStore } from "@cogni/attribution-ledger";
import {
  createDefaultRegistries,
  type FinalizeEpochInput,
  type FinalizeEpochOutput,
  type FinalizeLogger,
  type RunFinalizeEpochDeps,
  runFinalizeEpoch,
} from "@cogni/attribution-pipeline-plugins";
import {
  type AuthorizationPort,
  OpenFgaAuthorizationAdapter,
} from "@cogni/authorization-core";
import {
  DrizzleAttributionAdapter,
  DrizzleClaimantWalletResolver,
} from "@cogni/db-client";
import type { FinancialLedgerPort } from "@cogni/financial-ledger";
import { createTigerBeetleAdapter } from "@cogni/financial-ledger/adapters";
import type { UserId } from "@cogni/ids";
import { toUserId, userActor } from "@cogni/ids";
import { parseMcpConfigFromEnv } from "@cogni/langgraph-graphs";
import {
  COGNI_SYSTEM_PRINCIPAL_USER_ID,
  EVENT_NAMES,
  initAnalytics,
  shutdownAnalytics,
} from "@cogni/node-shared";
import {
  type NodeStreamPort,
  RedisNodeStreamAdapter,
} from "@cogni/node-streams";
import { numberToPpm } from "@cogni/operator-wallet";
import { PrivyOperatorWalletAdapter } from "@cogni/operator-wallet/adapters/privy";
import type { ScheduleControlPort } from "@cogni/scheduler-core";
import type { ScheduleRunReader } from "@cogni/scheduling";
import { PostgresScheduleRunReader } from "@cogni/scheduling/adapters/postgres";
import {
  createRunAttribution,
  createWorkItemWriters,
  type WorkItemArtifactDeps,
  type WorkItemQueryPort,
} from "@cogni/work-items";
import { MarkdownWorkItemAdapter } from "@cogni/work-items/markdown";
import {
  bindEdoToolCapability,
  type ContributionService,
  createContributionService,
  createEdoCapability,
  type KnowledgeStorePort,
  V0_CONTRIBUTION_EDIT_GATES,
} from "@cogni-dao/knowledge-store";
import {
  buildDoltgresClient,
  createDoltgresPusher,
  DoltBranchSessionRunner,
  DoltgresEdoResolverAdapter,
  DoltgresKnowledgeContributionAdapter,
  DoltgresKnowledgeStoreAdapter,
  wrapPushSafe,
} from "@cogni-dao/knowledge-store/adapters/doltgres";
import type { GoalsProgress, MetricService } from "@cogni-dao/metrics";
import {
  CitePairRecorder,
  KnowledgeReadCounter as PostgresKnowledgeReadCounter,
  type UsageLogEvent,
} from "@cogni-dao/metrics/usage";
import {
  Client as TemporalClient,
  Connection as TemporalConnection,
  type WorkflowClient,
} from "@temporalio/client";
import { eq, inArray } from "drizzle-orm";
import type { Logger } from "pino";
import { parse as parseYaml } from "yaml";
import {
  ALCHEMY_ADAPTER_VERSION,
  AlchemyWebhookNormalizer,
  creditedPurchasesQuery,
  type Database,
  DrizzleAiTelemetryAdapter,
  DrizzleComputeCostStore,
  DrizzleConnectionBrokerAdapter,
  DrizzleExecutionGrantUserAdapter,
  DrizzleExecutionGrantWorkerAdapter,
  DrizzleExecutionRequestAdapter,
  DrizzleGovernanceStatusAdapter,
  DrizzleGraphRunAdapter,
  DrizzleScheduleUserAdapter,
  DrizzleThreadPersistenceAdapter,
  EvmRpcOnChainVerifierAdapter,
  findExecutionScope,
  GITHUB_ADAPTER_VERSION,
  GitHubNodeDeploymentTopologyAdapter,
  GitHubWebhookNormalizer,
  getAppDb,
  getExecutionScope,
  LangfuseAdapter,
  LiteLlmAdapter,
  type MimirAdapterConfig,
  MimirMetricsAdapter,
  PostgresNodeDeployStore,
  PublicGitHubNodeDeploymentFileReader,
  RedisRunStreamAdapter,
  SplitPaymentRailGuardAdapter,
  SystemClock,
  TemporalScheduleControlAdapter,
  UserDrizzleAccountService,
  UserDrizzlePaymentAttemptRepository,
  ViemEvmOnchainClient,
  ViemTreasuryAdapter,
} from "@/adapters/server";
import { ServiceDrizzleAccountService } from "@/adapters/server/accounts/drizzle.adapter";
import {
  AggregatingModelCatalog,
  ProviderResolver,
} from "@/adapters/server/ai/catalog";
import { mcpServersToCodexConfig } from "@/adapters/server/ai/codex/codex-mcp-config";
import {
  CodexModelProvider,
  OpenAiCompatibleModelProvider,
  PlatformModelProvider,
} from "@/adapters/server/ai/providers";
import {
  HttpReliabilityReadmitAdapter,
  HttpReliabilityRecoveryAdapter,
  HttpReliabilityStatusAdapter,
} from "@/adapters/server/db/database-containment-production.adapter";
import {
  DoltgresNotConfiguredError,
  getDoltgresWorkItemsAdapter,
} from "@/adapters/server/db/doltgres/client";
import { getServiceDb } from "@/adapters/server/db/drizzle.service-client";
import { DrizzleWorkItemSessionAdapter } from "@/adapters/server/db/work-item-session.adapter";
import { createHttpEpochsRead } from "@/adapters/server/ingestion/http-epochs-read";
import { createHttpReceiptDelivery } from "@/adapters/server/ingestion/http-receipt-delivery";
import { withReadCounting } from "@/adapters/server/knowledge-usage/counting-knowledge-capability";
import { CompositeNodeRegistryAdapter } from "@/adapters/server/node-registry/composite-node-registry.adapter";
import { DbNodeRegistryAdapter } from "@/adapters/server/node-registry/db-node-registry.adapter";
import { LiveNodeRegistryAdapter } from "@/adapters/server/node-registry/live-node-registry.adapter";
import { NETWORK_NODES } from "@/adapters/server/node-registry/network-nodes.data";
import {
  createDrizzleNodePlacementLookup,
  createNodeAddressResolver,
} from "@/adapters/server/node-registry/node-address.adapter";
import { StaticNodeRegistryAdapter } from "@/adapters/server/node-registry/static-node-registry.adapter";
import { DrizzleNodeMigrationReportStore } from "@/adapters/server/observability/drizzle-node-migration-report.adapter";
import { ServiceDrizzlePaymentAttemptRepository } from "@/adapters/server/payments/drizzle-payment-attempt.adapter";
import { SplitTreasurySettlementAdapter } from "@/adapters/server/treasury/split-treasury-settlement.adapter";
import { createHttpWorkMergeReadiness } from "@/adapters/server/vcs/http-work-merge-readiness";
import { createLocalWorkMergeReadiness } from "@/adapters/server/vcs/local-work-merge-readiness";
import {
  createPostgresCandidateReleaseServed,
  createPostgresVcsMergeReceiptStore,
} from "@/adapters/server/vcs/postgres-vcs-merge-receipts";
import {
  FakeMetricsAdapter,
  getTestEvmOnchainClient,
  getTestOnChainVerifier,
  getTestOperatorWallet,
} from "@/adapters/test";
import { OPERATOR_CORE_TOOL_BUNDLE } from "@/bootstrap/ai/evaluation-baseline";
import { createToolBindings } from "@/bootstrap/ai/tool-bindings";
import { createBoundToolSource } from "@/bootstrap/ai/tool-source.factory";
import { createCitationLinksPort } from "@/bootstrap/capabilities/citation-links";
import { createComputeCapability } from "@/bootstrap/capabilities/compute";
import {
  createLeaseReadCapability,
  type LeaseReadCapability,
} from "@/bootstrap/capabilities/compute-leases";
import { createDeployCapability } from "@/bootstrap/capabilities/deploy";
import {
  createGoalMetrics,
  createGoalProgressReader,
} from "@/bootstrap/capabilities/goal-metrics";
import { createKnowledgeContributionReadCapability } from "@/bootstrap/capabilities/knowledge-contribution-read";
import {
  createMetricsCapability,
  derivePrometheusQueryUrl,
} from "@/bootstrap/capabilities/metrics";
import { createNodeCodeCapability } from "@/bootstrap/capabilities/node-code";
import { createLivenessAccessor } from "@/bootstrap/capabilities/node-registry";
import { createOperatorDeployPlane } from "@/bootstrap/capabilities/operator-deploy-plane";
import { createOperatorKnowledgeCapability } from "@/bootstrap/capabilities/operator-knowledge";
import { createRepoCapability } from "@/bootstrap/capabilities/repo";
import { createScheduleCapability } from "@/bootstrap/capabilities/schedule";
import { createScopedKnowledgeCapability } from "@/bootstrap/capabilities/scoped-knowledge";
import { createVcsCapability } from "@/bootstrap/capabilities/vcs";
import { createWebSearchCapability } from "@/bootstrap/capabilities/web-search";
import { createWorkItemCapability } from "@/bootstrap/capabilities/work-item";
import { createMoveMetricPorts } from "@/bootstrap/capabilities/work-item-moves";
import {
  appPrFactsReader,
  createPrFactsPort,
  resolveWorkItemsPrRepos,
} from "@/bootstrap/capabilities/work-item-pr-facts";
import { startCatalogRegistryReconcileOnBoot } from "@/bootstrap/catalog-registry-reconcile";
import type { RateLimitBypassConfig } from "@/bootstrap/http/wrapPublicRoute";
import { resolveNodeKnowledgeRemoteUrl } from "@/bootstrap/knowledge-mirror";
import { KNOWLEDGE_SESSION_ADMISSION } from "@/bootstrap/knowledge-session-admission";
import { createNodeAdminAuthority } from "@/bootstrap/node-admin-gate";
import { startNodeAdminSyncOnBoot } from "@/bootstrap/node-admin-sync";
import { createGoalPrometheusReader } from "@/bootstrap/observability.factory";
import { getCurrentTraceId } from "@/bootstrap/otel";
import { startProcessHealthPublisher } from "@/bootstrap/publishers";
import { remoteKnowledgeCapabilityFor } from "@/bootstrap/review/remote-knowledge";
import {
  startGovernanceSyncOnBoot,
  startMetricsSyncOnBoot,
} from "@/bootstrap/startup-reconcile";
import { createStreamRedisClient } from "@/bootstrap/stream-redis-client";
import {
  getMergeGateSigner,
  MERGE_GATE_SCOPE,
  MERGE_GATE_SERVICE,
} from "@/bootstrap/vcs/merge-gate-signer";
import {
  type AttributionProfileResolver,
  createAttributionProfileResolver,
  selectLocalAttributionNodes,
} from "@/features/nodes/attribution-profile-resolver";
import {
  createNodeDistributionConfigResolver,
  type NodeDistributionConfigResolver,
} from "@/features/nodes/node-distribution-config";
import type {
  AccountService,
  AiTelemetryPort,
  CandidateReleaseServedPort,
  Clock,
  ComputeCostReport,
  ComputeCostStorePort,
  ConnectionBrokerPort,
  DatabasePlacementResolverPort,
  DataSourceRegistration,
  EpochsRead,
  GovernanceStatusPort,
  KnowledgeReadCounter,
  LangfusePort,
  LlmService,
  MetricsQueryPort,
  ModelCatalogPort,
  ModelProviderResolverPort,
  NodeDeploymentTopologyPort,
  NodeMigrationReportStorePort,
  NodeRegistryPort,
  OnChainVerifier,
  OperatorWalletPort,
  PaymentAttemptServiceRepository,
  PaymentAttemptUserRepository,
  PaymentRailGuardPort,
  ReceiptDelivery,
  ReliabilityReadmitPort,
  ReliabilityRecoveryReaderPort,
  ReliabilityStatusReaderPort,
  RunStreamPort,
  ServiceAccountService,
  ThreadPersistencePort,
  TreasuryReadPort,
  TreasurySettlementPort,
  VcsMergeReceiptStore,
  WorkItemSessionPort,
  WorkMergeReadinessPort,
} from "@/ports";
import { PaymentRailMisconfiguredPortError } from "@/ports";
import type {
  ExecutionGrantUserPort,
  ExecutionGrantWorkerPort,
  ExecutionRequestPort,
  GraphRunRepository,
  ScheduleUserPort,
  WorkItemsContentPort,
} from "@/ports/server";
import {
  findServiceLinkTarget,
  getDaoTreasuryAddress,
  getEmissionsHolderAddress,
  getGithubRepo,
  getKnowledgeConfig,
  getLedgerSelectionConfig,
  getNodeId,
  getNodeName,
  getNodeTokenomicsConfig,
  getOperatorWalletConfig,
  getPaymentConfig,
  getScopeId,
  getStewardWalletConfig,
} from "@/shared/config";
import { decodeConnectionsEncryptionKey } from "@/shared/crypto/connections-encryption-key";
import { nodes } from "@/shared/db/nodes";
import { localReadinessPreflight } from "@/shared/env/local-readiness-preflight";
import { serverEnv } from "@/shared/env/server-env";
import { resolveNodeCatalogSource } from "@/shared/node-registry/catalog-source";
import { envForApex } from "@/shared/node-registry/deploy-hosts";
import { baseDomain } from "@/shared/node-registry/resolve";
import {
  logEvent,
  makeLogger,
  EVENT_NAMES as OPERATOR_EVENT_NAMES,
} from "@/shared/observability";
import { USDC_TOKEN_ADDRESS } from "@/shared/web3";
import type { EvmOnchainClient } from "@/shared/web3/onchain/evm-onchain-client.interface";

export type UnhandledErrorPolicy = "rethrow" | "respond_500";

export interface ContainerConfig {
  /** How to handle unhandled errors in route wrappers: rethrow for dev/test, respond_500 for production safety */
  unhandledErrorPolicy: UnhandledErrorPolicy;
  /** Rate limit bypass config for stack tests; only enabled when APP_ENV=test */
  rateLimitBypass: RateLimitBypassConfig;
  /** Deploy environment for metrics/logging (e.g., "local", "preview", "production") */
  DEPLOY_ENVIRONMENT: string;
}

export interface Container {
  log: Logger;
  config: ContainerConfig;
  llmService: LlmService;
  accountsForUser(userId: UserId): AccountService;
  serviceAccountService: ServiceAccountService;
  clock: Clock;
  paymentAttemptsForUser(userId: UserId): PaymentAttemptUserRepository;
  paymentAttemptServiceRepository: PaymentAttemptServiceRepository;
  onChainVerifier: OnChainVerifier;
  evmOnchainClient: EvmOnchainClient;
  /** True when repo-spec has payments_in config (receiving address + chain). False for nodes pending activation. */
  paymentRailsActive: boolean;
  /** Fail-closed guard for live payment rail activation before issuing payment intents. */
  paymentRailGuard: PaymentRailGuardPort;
  metricsQuery: MetricsQueryPort;
  /** Authenticated read-only projection from the private actuator. */
  reliabilityStatusReader?: ReliabilityStatusReaderPort;
  /** Human-session-attributed, recovery-gated readmission command. */
  reliabilityReadmit?: ReliabilityReadmitPort;
  treasuryReadPort: TreasuryReadPort;
  /** AI telemetry DB writer - always wired */
  aiTelemetry: AiTelemetryPort;
  /** Langfuse tracer - undefined when LANGFUSE_SECRET_KEY not set */
  langfuse: LangfusePort | undefined;
  nodeId: string;
  // Scheduling ports (split by trust boundary)
  scheduleControl: ScheduleControlPort;
  executionGrantPort: ExecutionGrantUserPort;
  executionGrantWorkerPort: ExecutionGrantWorkerPort;
  executionRequestPort: ExecutionRequestPort;
  graphRunRepository: GraphRunRepository;
  scheduleManager: ScheduleUserPort;
  scheduleRunReader: ScheduleRunReader;
  /** Metrics capability for AI tools - requires PROMETHEUS_URL to be configured */
  metricsCapability: MetricsCapability;
  /** Compute-substrate balance reads (story.5011) — stub (empty) until CHERRY_AUTH_TOKEN is on the runtime */
  computeCapability: ComputeResourcePort;
  /** Read-only paid-lease surface (story.5039) — undefined until AKASH_ACTUATOR_ACCOUNT_ID is pinned on the runtime */
  leaseReadCapability: LeaseReadCapability | undefined;
  /**
   * Akash spend view from the actuator's OWN cost ledger (task.5138): per-node transferred
   * totals + active rates — "cost rows follow the writer", so the app reads its Postgres,
   * never a Console credential. Undefined until AKASH_ACTUATOR_ACCOUNT_ID is pinned.
   */
  akashSpendReader:
    | {
        accountId: string;
        reportByNode(): Promise<readonly ComputeCostReport[]>;
      }
    | undefined;
  /** Credited-purchases income query bound to the BYPASSRLS service DB; the finance capability composer may not import the service-db adapter itself. */
  creditedPurchasesQuery: ReturnType<typeof creditedPurchasesQuery>;
  /** Web search capability for AI tools - requires TAVILY_API_KEY to be configured */
  webSearchCapability: WebSearchCapability;
  /** Repo capability for AI tools - requires COGNI_REPO_PATH */
  repoCapability: RepoCapability;
  /** VCS capability for GitHub operations - requires GH_REVIEW_APP_ID */
  vcsCapability: VcsCapability;
  /** Read-only deploy capability (SEE flow) — undefined when no base domain is configured */
  deployCapability: DeployCapability | undefined;
  /**
   * APPLIED migration state as operator-held deployment metadata (`node_migration_reports`).
   * Read-only on this runtime: the app SERVES receipts, the actuator's migration step WRITES them.
   * Metadata, never node data access — there is no DSN here for any `cogni_<node>`.
   */
  nodeMigrationReportStore: NodeMigrationReportStorePort | undefined;
  /** Tool source with real implementations for AI tool execution */
  toolSource: ToolSourcePort;
  /** External-agent knowledge contribution service — undefined when DOLTGRES_URL is unset */
  knowledgeContributionService: ContributionService | undefined;
  /** Direct knowledge store port — exposed for the cookie-only browse endpoint. Undefined when DOLTGRES_URL is unset. */
  knowledgeStorePort: KnowledgeStorePort | undefined;
  /** Goal-metric service (@cogni-dao/metrics). Undefined when DOLTGRES_URL is unset. */
  goalMetrics: MetricService | undefined;
  /** The node's one goal-progress read; the HTTP route and the Goals view share it. */
  goalProgress: () => Promise<GoalsProgress>;
  /** EDO hypothesis-loop capability for the langgraph tool bindings AND the bearer-auth REST routes under /api/v1/edo. Always present (stubs throw when DOLTGRES_URL is unset). */
  edoCapability: EdoCapability;
  /** Thread persistence scoped to a user (RLS enforced) */
  threadPersistenceForUser(userId: UserId): ThreadPersistencePort;
  /** Governance status queries (system tenant scope) */
  governanceStatus: GovernanceStatusPort;
  /** Epoch ledger store — shared by app and scheduler-worker */
  attributionStore: AttributionStore;
  /** Work item queries — reads from markdown files via WorkItemQueryPort */
  workItemQuery: WorkItemQueryPort;
  /** Doltgres-backed work-items API surface — task.0423 v0. Throws if DOLTGRES_URL is unset. */
  doltgresWorkItems: WorkItemsContentPort;
  /** Write-time daily counters of agent atom reads (story.0061): batched, never blocks or fails the caller. */
  knowledgeReadCounter: KnowledgeReadCounter;
  /** Review and validation artifacts of work items (task.0028): the item store and the insert-only artifact store. Undefined when DOLTGRES_URL is unset. */
  workItemArtifacts: WorkItemArtifactDeps | undefined;
  /** Operator-local active work-item coordination sessions. */
  workItemSessions: WorkItemSessionPort;
  /** Signed HTTP reader of sovereign nodes' `work.merge-readiness.v1` receipts. */
  workMergeReadiness: WorkMergeReadinessPort;
  /** In-process `work.merge-readiness.v1` evaluator for operator work items. */
  localWorkMergeReadiness: WorkMergeReadinessPort;
  /** Append-only audit store for executed PR merges (`vcs_merge_receipts`). */
  vcsMergeReceipts: VcsMergeReceiptStore;
  /** Checks whether a sovereign node release served `candidate-a` at a commit SHA. */
  candidateReleaseServed: CandidateReleaseServedPort;
  /** Run event streaming — publish/subscribe via Redis Streams */
  runStream: RunStreamPort;
  /** Node-level event streaming — undefined when REDIS_URL not set */
  nodeStream: NodeStreamPort | undefined;
  /** Webhook source registrations — normalizers for webhook ingestion */
  webhookRegistrations: ReadonlyMap<string, DataSourceRegistration>;
  /**
   * HTTP delivery of attribution receipts to a FOREIGN owning node's own ledger
   * (operator-as-gateway; #1924 routing). The operator's OWN repos never route here.
   */
  receiptDelivery: ReceiptDelivery;
  /**
   * HTTP read of a FOREIGN owning node's own ledger epochs (operator-as-gateway read twin of
   * `receiptDelivery`; bug.5008). The operator's OWN node reads its local store, never here.
   */
  epochsRead: EpochsRead;
  /** Financial ledger — undefined when TIGERBEETLE_ADDRESS not set */
  financialLedger: FinancialLedgerPort | undefined;
  /** Operator wallet — undefined when PRIVY_APP_ID not set */
  operatorWallet: OperatorWalletPort | undefined;
  /** Treasury settlement — undefined when operator wallet not configured */
  treasurySettlement: TreasurySettlementPort | undefined;
  /** Connection broker — undefined when CONNECTIONS_ENCRYPTION_KEY not set */
  connectionBroker: ConnectionBrokerPort | undefined;
  /** Authorization port — undefined until OpenFGA env is configured */
  authorization: AuthorizationPort | undefined;
  /** Model catalog — aggregates all providers for model listing */
  modelCatalog: ModelCatalogPort;
  /** Provider resolver — resolves providerKey to ModelProviderPort for runtime dispatch */
  providerResolver: ModelProviderResolverPort;
}

// Feature-specific dependency types
// AI adapter deps: used internally by createGraphExecutor
export type AiAdapterDeps = {
  llmService: LlmService;
  accountService: AccountService;
  clock: Clock;
  aiTelemetry: AiTelemetryPort;
  langfuse: LangfusePort | undefined;
  nodeId: string;
};

/**
 * Activity dashboard dependencies.
 * Per CHARGE_RECEIPTS_IS_LEDGER_TRUTH: charge_receipts is primary data source.
 * LLM detail (model/tokens) fetched via listLlmChargeDetails, merged in facade.
 */
export type ActivityDeps = {
  accountService: AccountService;
};

// Module-level singleton
let _container: Container | null = null;
let _workItemSessions: WorkItemSessionPort | null = null;
let _requestLoggingDependencies: ReturnType<
  typeof getRequestLoggingDependencies
> | null = null;

/** Resolve only pure request instrumentation; never construct application providers. */
export function getRequestLoggingDependencies(): {
  log: Container["log"];
  clock: Container["clock"];
  config: { unhandledErrorPolicy: UnhandledErrorPolicy };
} {
  if (!_requestLoggingDependencies) {
    const env = serverEnv();
    _requestLoggingDependencies = {
      log: makeLogger({ service: "cogni-template", nodeId: getNodeId() }),
      clock: new SystemClock(),
      config: { unhandledErrorPolicy: env.isProd ? "respond_500" : "rethrow" },
    };
  }
  return _requestLoggingDependencies;
}

/** Resolve the existing PostgreSQL session authority without Dolt or other providers. */
export function getWorkItemSessionPort(): WorkItemSessionPort {
  if (!_workItemSessions)
    _workItemSessions = new DrizzleWorkItemSessionAdapter(getServiceDb());
  return _workItemSessions;
}
let _temporalConnection: TemporalConnection | null = null;
let _workflowClient: WorkflowClient | null = null;
let _workflowClientPromise: Promise<{
  client: WorkflowClient;
  taskQueue: string;
}> | null = null;

/**
 * Get the singleton container instance.
 * Lazily initializes on first access.
 */
export function getContainer(): Container {
  if (!_container) {
    _container = createContainer();
    // First container init (e.g. the readyz probe) is the earliest in-bootstrap seam to
    // self-activate this deploy's governance schedules from repo-spec (SELF_RECONCILE_ON_BOOT) —
    // instrumentation.ts cannot import bootstrap. Detached, fire-once, retry-until-Temporal-ready.
    // SELF_FIRST (task.5282): the operator's OWN charters come from its image repo-spec and need
    // no GitHub/catalog read, so they activate now, independent of the fleet registry.
    startGovernanceSyncOnBoot("self");
    // Goal-metric refresh clock (story.0021): independent of governance reconcile.
    if (_container.goalMetrics) startMetricsSyncOnBoot();
    // Project merged catalog intent into THIS environment's Postgres + OpenFGA.
    // Detached and single-writer guarded; a periodic App-read heals missed push triggers. Only
    // start the routable-node ("all") sync after the first successful projection: that set is a
    // consumer of this registry and must never race stale environment/activity authority.
    void startCatalogRegistryReconcileOnBoot().then(() => {
      startGovernanceSyncOnBoot("all");
    });
    // Node-admin sync (task.5494): its own 2-min tick and advisory lock, never awaited here and
    // never part of the reconcile's first-success barrier. Report-only unless NODE_ADMIN_SYNC_WRITE.
    startNodeAdminSyncOnBoot();
  }
  return _container;
}

/** Recovery of this node must survive fencing both of its ordinary runtime DB roles. */
export function resolveLocalReliabilityControl(): {
  readonly nodeId: string;
  readonly slug: string;
  readonly buildSha: string | null;
  readonly authorization: AuthorizationPort | undefined;
  readonly statusReader: ReliabilityStatusReaderPort | undefined;
  readonly recoveryReader: ReliabilityRecoveryReaderPort | undefined;
  readonly readmit: ReliabilityReadmitPort | undefined;
} {
  const env = serverEnv();
  return {
    nodeId: getNodeId(),
    slug: getNodeName(),
    buildSha:
      env.APP_BUILD_SHA && /^[0-9a-f]{40}$/.test(env.APP_BUILD_SHA)
        ? env.APP_BUILD_SHA
        : null,
    authorization:
      env.OPENFGA_API_URL && env.OPENFGA_STORE_ID
        ? new OpenFgaAuthorizationAdapter({
            apiUrl: env.OPENFGA_API_URL,
            storeId: env.OPENFGA_STORE_ID,
            timeoutMs: env.OPENFGA_TIMEOUT_MS,
            writeMaxRetries: env.OPENFGA_WRITE_MAX_RETRIES,
            ...(env.OPENFGA_API_TOKEN !== undefined
              ? { apiToken: env.OPENFGA_API_TOKEN }
              : {}),
            ...(env.OPENFGA_AUTHORIZATION_MODEL_ID !== undefined
              ? { authorizationModelId: env.OPENFGA_AUTHORIZATION_MODEL_ID }
              : {}),
          })
        : undefined,
    statusReader:
      env.DATABASE_RELIABILITY_ACTUATOR_URL &&
      env.DATABASE_RELIABILITY_STATUS_TOKEN
        ? new HttpReliabilityStatusAdapter({
            baseUrl: env.DATABASE_RELIABILITY_ACTUATOR_URL,
            bearerToken: env.DATABASE_RELIABILITY_STATUS_TOKEN,
          })
        : undefined,
    recoveryReader:
      env.DATABASE_RELIABILITY_ACTUATOR_URL &&
      env.DATABASE_RELIABILITY_STATUS_TOKEN
        ? new HttpReliabilityRecoveryAdapter({
            baseUrl: env.DATABASE_RELIABILITY_ACTUATOR_URL,
            bearerToken: env.DATABASE_RELIABILITY_STATUS_TOKEN,
          })
        : undefined,
    readmit:
      env.DATABASE_RELIABILITY_READMITTER_URL &&
      env.DATABASE_RELIABILITY_READMIT_TOKEN
        ? new HttpReliabilityReadmitAdapter({
            baseUrl: env.DATABASE_RELIABILITY_READMITTER_URL,
            bearerToken: env.DATABASE_RELIABILITY_READMIT_TOKEN,
          })
        : undefined,
  };
}

/**
 * Reset the singleton container.
 * For tests only - allows fresh container between test runs.
 */
export function resetContainer(): void {
  _container = null;
  _workItemSessions = null;
  _requestLoggingDependencies = null;
  _webhookRegistrations = null;
  if (_temporalConnection) {
    void _temporalConnection.close();
  }
  _temporalConnection = null;
  _workflowClient = null;
  _workflowClientPromise = null;
}

/**
 * Get a process-wide Temporal WorkflowClient singleton + task queue.
 * Avoids per-request Connection.connect() overhead on hot paths.
 * Returns both client and taskQueue so callers never need serverEnv() directly.
 */
export async function getTemporalWorkflowClient(): Promise<{
  client: WorkflowClient;
  taskQueue: string;
}> {
  // Per QUEUE_PER_NODE_ISOLATION (task.0280): submit to a per-node task queue
  // keyed on this node's UUID. The worker runs one Temporal Worker per node,
  // so one node's queue backlog does not starve the others.
  const perNodeTaskQueue = `${serverEnv().TEMPORAL_TASK_QUEUE}-${getNodeId()}`;
  if (_workflowClient) {
    return {
      client: _workflowClient,
      taskQueue: perNodeTaskQueue,
    };
  }
  if (!_workflowClientPromise) {
    _workflowClientPromise = (async () => {
      const env = serverEnv();
      const connection = await TemporalConnection.connect({
        address: env.TEMPORAL_ADDRESS,
      });
      const temporalClient = new TemporalClient({
        connection,
        namespace: env.TEMPORAL_NAMESPACE,
      });
      _temporalConnection = connection;
      _workflowClient = temporalClient.workflow;
      return { client: _workflowClient, taskQueue: perNodeTaskQueue };
    })();
  }
  return _workflowClientPromise;
}

/** The running graph's host-validated code subject, or undefined outside a run (task.5448). */
function runCodeSubject() {
  try {
    return getExecutionScope().codeSubject;
  } catch {
    return undefined;
  }
}

/** Lazy singleton for webhook registrations (avoids import cost at container init). */
let _webhookRegistrations: ReadonlyMap<string, DataSourceRegistration> | null =
  null;

function getWebhookRegistrations(): ReadonlyMap<
  string,
  DataSourceRegistration
> {
  if (!_webhookRegistrations) {
    const registrations = new Map<string, DataSourceRegistration>();
    registrations.set("github", {
      source: "github",
      version: GITHUB_ADAPTER_VERSION,
      webhook: new GitHubWebhookNormalizer(),
    });
    registrations.set("alchemy", {
      source: "alchemy",
      version: ALCHEMY_ADAPTER_VERSION,
      webhook: new AlchemyWebhookNormalizer(),
    });
    _webhookRegistrations = registrations;
  }
  return _webhookRegistrations;
}

function createContainer(): Container {
  const env = localReadinessPreflight();
  const nodeId = getNodeId();
  const db = getAppDb();
  const requestDependencies = getRequestLoggingDependencies();
  const log = requestDependencies.log;

  // Startup log - confirm config in Loki (no URLs/secrets)
  log.info(
    {
      env: env.APP_ENV,
      logLevel: env.PINO_LOG_LEVEL,
      pretty: env.NODE_ENV === "development",
    },
    "container initialized"
  );

  // Initialize PostHog product analytics (required — env validated at boot)
  if (env.POSTHOG_API_KEY && env.POSTHOG_HOST) {
    initAnalytics({
      apiKey: env.POSTHOG_API_KEY,
      host: env.POSTHOG_HOST,
      appVersion: env.COGNI_REPO_SHA ?? "unknown",
      environment: env.DEPLOY_ENVIRONMENT ?? "local",
    });
    log.info("PostHog analytics initialized");
  } else {
    log.info("PostHog not configured — analytics disabled");
  }

  // Flush analytics events on graceful shutdown
  const flushOnExit = () => {
    shutdownAnalytics().catch(() => {});
  };
  process.on("SIGTERM", flushOnExit);
  process.on("SIGINT", flushOnExit);

  // LLM adapter: always LiteLlmAdapter (test stacks use mock-openai-api via litellm.test.config.yaml)
  const llmService = new LiteLlmAdapter();

  // EvmOnchainClient: test uses singleton fake (configurable from tests), production uses viem RPC
  const evmOnchainClient = env.isTestMode
    ? getTestEvmOnchainClient()
    : new ViemEvmOnchainClient();

  // OnChainVerifier: test uses singleton fake (configurable from tests), production uses EVM RPC verifier
  const onChainVerifier = env.isTestMode
    ? getTestOnChainVerifier()
    : new EvmRpcOnChainVerifierAdapter(evmOnchainClient);

  // MetricsQuery: test uses fake adapter, production uses Prometheus HTTP API
  // Not configured: stub that throws on use (deferred error, doesn't block startup)
  const metricsQuery: MetricsQueryPort = env.isTestMode
    ? new FakeMetricsAdapter()
    : (() => {
        const queryUrl = derivePrometheusQueryUrl(env);
        if (
          !queryUrl ||
          !env.PROMETHEUS_READ_USERNAME ||
          !env.PROMETHEUS_READ_PASSWORD
        ) {
          // Return stub that throws on use - allows app to start without metrics config
          const notConfiguredError = new Error(
            "MetricsQueryPort not configured. Set PROMETHEUS_QUERY_URL (or PROMETHEUS_REMOTE_WRITE_URL " +
              "ending in /api/prom/push) + PROMETHEUS_READ_USERNAME + PROMETHEUS_READ_PASSWORD."
          );
          return {
            queryRange: async () => {
              throw notConfiguredError;
            },
            queryInstant: async () => {
              throw notConfiguredError;
            },
            queryTemplate: async () => {
              throw notConfiguredError;
            },
            queryReliabilitySnapshot: async () => {
              throw notConfiguredError;
            },
          } satisfies MetricsQueryPort;
        }

        const mimirConfig: MimirAdapterConfig = {
          url: queryUrl,
          username: env.PROMETHEUS_READ_USERNAME,
          password: env.PROMETHEUS_READ_PASSWORD,
          timeoutMs: env.ANALYTICS_QUERY_TIMEOUT_MS,
        };
        return new MimirMetricsAdapter(mimirConfig);
      })();

  const reliabilityStatusReader =
    env.DATABASE_RELIABILITY_ACTUATOR_URL &&
    env.DATABASE_RELIABILITY_STATUS_TOKEN
      ? new HttpReliabilityStatusAdapter({
          baseUrl: env.DATABASE_RELIABILITY_ACTUATOR_URL,
          bearerToken: env.DATABASE_RELIABILITY_STATUS_TOKEN,
        })
      : undefined;
  const reliabilityReadmit =
    env.DATABASE_RELIABILITY_READMITTER_URL &&
    env.DATABASE_RELIABILITY_READMIT_TOKEN
      ? new HttpReliabilityReadmitAdapter({
          baseUrl: env.DATABASE_RELIABILITY_READMITTER_URL,
          bearerToken: env.DATABASE_RELIABILITY_READMIT_TOKEN,
        })
      : undefined;
  // FinancialLedger: optional — only when TIGERBEETLE_ADDRESS is configured
  // @cogni/financial-ledger/adapters is in serverExternalPackages (N-API addon, not bundleable)
  const financialLedger: FinancialLedgerPort | undefined = (() => {
    if (!env.TIGERBEETLE_ADDRESS) return undefined;
    try {
      const adapter = createTigerBeetleAdapter(env.TIGERBEETLE_ADDRESS);
      log.info(
        { address: env.TIGERBEETLE_ADDRESS },
        "TigerBeetle financial ledger connected"
      );
      return adapter;
    } catch (err) {
      log.warn(
        { err },
        "TigerBeetle client failed to initialize — financial ledger disabled"
      );
      return undefined;
    }
  })();

  // Always use real database adapters
  // Testing strategy: unit tests mock the port, integration tests use real DB
  const serviceAccountService = new ServiceDrizzleAccountService(
    getServiceDb(),
    financialLedger
  );
  // TreasuryReadPort: always uses ViemTreasuryAdapter (no test fake needed - mocked at port level in tests)
  const treasuryReadPort = new ViemTreasuryAdapter(evmOnchainClient);

  // AI Telemetry: DrizzleAiTelemetryAdapter always wired (per AI_SETUP_SPEC.md)
  const aiTelemetry = new DrizzleAiTelemetryAdapter(db);

  // Langfuse: only wired when LANGFUSE_SECRET_KEY is set (optional)
  // Environment read by SDK from LANGFUSE_TRACING_ENVIRONMENT env var
  const langfuse: Container["langfuse"] =
    env.LANGFUSE_SECRET_KEY && env.LANGFUSE_PUBLIC_KEY
      ? new LangfuseAdapter({
          publicKey: env.LANGFUSE_PUBLIC_KEY,
          secretKey: env.LANGFUSE_SECRET_KEY,
          ...(env.LANGFUSE_BASE_URL ? { baseUrl: env.LANGFUSE_BASE_URL } : {}),
        })
      : undefined;

  const clock = requestDependencies.clock;

  // Scheduling adapters (from @cogni/db-client)
  // Per architecture rule: composition root injects loggers via child()

  // ScheduleControlPort: Temporal is required infrastructure
  // Per SCHEDULER_SPEC.md: TEMPORAL_ADDRESS + TEMPORAL_NAMESPACE must be configured
  if (!env.TEMPORAL_ADDRESS || !env.TEMPORAL_NAMESPACE) {
    throw new Error(
      "TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE are required. " +
        "Start Temporal with: pnpm dev:infra"
    );
  }
  // Per QUEUE_PER_NODE_ISOLATION: Schedules submit to this node's per-node
  // queue. Existing schedules on the legacy queue keep firing until their
  // next update (drain Worker in scheduler-worker still polls the base name).
  const scheduleControl: ScheduleControlPort =
    new TemporalScheduleControlAdapter({
      address: env.TEMPORAL_ADDRESS,
      namespace: env.TEMPORAL_NAMESPACE,
      taskQueue: `${env.TEMPORAL_TASK_QUEUE}-${getNodeId()}`,
    });

  // Service DB (BYPASSRLS) for worker adapters
  const serviceDb = getServiceDb();

  // story.0061: the shared usage writers log through this node's registered events.
  const usageLog = log.child({ component: "KnowledgeUsage" });
  const logUsage = ({ event, ...fields }: UsageLogEvent) =>
    logEvent(usageLog, event, fields);
  const knowledgeReadCounter = new PostgresKnowledgeReadCounter(
    serviceDb.$client,
    logUsage
  );
  const flushReadCounts = () => {
    void knowledgeReadCounter.flush();
  };
  process.on("SIGTERM", flushReadCounts);
  process.on("SIGINT", flushReadCounts);

  const paymentAttemptServiceRepository =
    new ServiceDrizzlePaymentAttemptRepository(serviceDb);
  const workItemSessions = getWorkItemSessionPort();

  // User-facing scheduling (appDb, RLS enforced)
  const executionGrantPort = new DrizzleExecutionGrantUserAdapter(
    db,
    log.child({ component: "DrizzleExecutionGrantUserAdapter" })
  );
  const scheduleManager = new DrizzleScheduleUserAdapter(
    db,
    scheduleControl,
    executionGrantPort,
    log.child({ component: "DrizzleScheduleUserAdapter" })
  );

  const scheduleRunReader = new PostgresScheduleRunReader(db.$client);

  // Worker scheduling (serviceDb, BYPASSRLS)
  const executionGrantWorkerPort = new DrizzleExecutionGrantWorkerAdapter(
    serviceDb,
    log.child({ component: "DrizzleExecutionGrantWorkerAdapter" })
  );
  const graphRunRepository = new DrizzleGraphRunAdapter(
    serviceDb,
    log.child({ component: "DrizzleGraphRunAdapter" })
  );

  // Execution request port (not user-scoped — exempt from RLS)
  const executionRequestPort = new DrizzleExecutionRequestAdapter(
    db,
    log.child({ component: "DrizzleExecutionRequestAdapter" })
  );

  // MetricsCapability for AI tools (requires PROMETHEUS_URL)
  const metricsCapability = createMetricsCapability(env);

  // ComputeResourcePort balance reads (requires CHERRY_AUTH_TOKEN; empty stub otherwise)
  const computeCapability = createComputeCapability(env);

  // Read-only paid-lease surface (story.5039): the allocation-ledger read scoped to the
  // actuator wallet's PUBLIC account pin — pure ledger read, no Console credential
  // (ONE_CONSOLE_KEY_PER_ACCOUNT, task.5138). Undefined until AKASH_ACTUATOR_ACCOUNT_ID
  // reaches the app runtime.
  const leaseReadCapability = createLeaseReadCapability(
    env,
    async () => serviceDb
  );
  const akashActuatorAccountId = env.AKASH_ACTUATOR_ACCOUNT_ID?.trim();
  const akashSpendReader = akashActuatorAccountId
    ? {
        accountId: akashActuatorAccountId,
        reportByNode: () =>
          new DrizzleComputeCostStore(async () => serviceDb).reportByNode(),
      }
    : undefined;
  // BYPASSRLS income query for the finance report; built here (approved service-db importer) and injected into createFinanceReaders.
  const financeCreditedPurchasesQuery = creditedPurchasesQuery(serviceDb);

  // WebSearchCapability for AI tools (requires TAVILY_API_KEY)
  const webSearchCapability = createWebSearchCapability(env);

  // RepoCapability for AI tools (requires COGNI_REPO_PATH)
  const repoCapability = createRepoCapability(env);

  // Legacy markdown work-item adapter (container.workItemQuery + the AI tool's
  // command path). The runtime image carries no `work/` tree, so it reads empty.
  const workItemAdapter = new MarkdownWorkItemAdapter(
    env.COGNI_REPO_ROOT ?? "/nonexistent"
  );

  // ScheduleCapability for AI tools (reads actorUserId from ALS at invocation time)
  const scheduleCapability = createScheduleCapability({
    scheduleManager,
    getOrCreateBillingAccountId: async (userId) => {
      const accountService = new UserDrizzleAccountService(
        db,
        userId,
        financialLedger
      );
      const account = await accountService.getOrCreateBillingAccountForUser({
        userId: userId as string,
      });
      return account.id;
    },
  });

  // VcsCapability for AI tools (requires GH_REVIEW_APP_ID)
  const vcsCapability = createVcsCapability(env);
  const nodeCodeCapability = createNodeCodeCapability({
    getAuthorization: () => authorization,
    nodeId,
    origin: env.APP_BASE_URL,
    ...getGithubRepo(),
    commitSha: env.APP_BUILD_SHA,
    appId: env.GH_REVIEW_APP_ID,
    privateKeyBase64: env.GH_REVIEW_APP_PRIVATE_KEY_BASE64,
    log,
  });

  // DeployCapability (read-only SEE flow) — probe-backed v0; undefined when no base domain.
  const deployCapability = createDeployCapability(env);

  // Applied-migration readout (the schema readout): a plain read of the OPERATOR's own Postgres.
  // The rows get there because the node's own migrator reported them, so this seam is metadata,
  // never node data access (https://node-template.cognidao.org/knowledge/node-tenancy-isolation NO_CROSS_NODE_QUERIES).
  const nodeMigrationReportStore = new DrizzleNodeMigrationReportStore(
    async () => serviceDb
  );

  // KnowledgeCapability + EdoCapability for AI tools (require DOLTGRES_URL)
  let knowledgeCapability: KnowledgeCapability;
  let edoCapability: EdoCapability;
  let knowledgeContributionService: ContributionService | undefined;
  let knowledgeStorePort: KnowledgeStorePort | undefined;
  let goalMetrics: MetricService | undefined;
  if (env.DOLTGRES_URL) {
    const doltClient = buildDoltgresClient({
      connectionString: env.DOLTGRES_URL,
      applicationName: `cogni_knowledge_${env.SERVICE_NAME ?? "app"}`,
    });
    const createKnowledgeBranchClient = () =>
      buildDoltgresClient({
        connectionString: env.DOLTGRES_URL as string,
        applicationName: `cogni_knowledge_branch_${env.SERVICE_NAME ?? "app"}`,
        max: 1,
      });
    const knowledgeWriter = new DoltBranchSessionRunner(
      createKnowledgeBranchClient(),
      {
        logger: log,
        writerProtocol: "database",
        // The budgets the operator's store ran in production (the published defaults are 30s, 5s, 2s).
        ...KNOWLEDGE_SESSION_ADMISSION,
      }
    );
    const knowledgePort = new DoltgresKnowledgeStoreAdapter({
      sql: doltClient,
      writerSession: knowledgeWriter,
      // The operator's list, search and cognition reads hide EDO rows; `includeEdo` opts in.
      edoReads: "hidden",
    });
    knowledgeStorePort = knowledgePort;
    goalMetrics = createGoalMetrics({
      knowledgeSql: doltClient,
      observationsSql: serviceDb.$client,
      // The node-deploy release store lives in the same operator Postgres (task.5442).
      releaseStoreSql: serviceDb.$client,
      // The operator's own public host: the serving-drift egress control probe (task.5442).
      controlHost: env.APP_BASE_URL
        ? new URL(env.APP_BASE_URL).host
        : undefined,
      // The review KPIs (task.5450): the parent repo and the review App, both from env.
      review: {
        repo:
          env.NODE_SUBMODULE_PARENT_OWNER && env.NODE_SUBMODULE_PARENT_REPO
            ? {
                owner: env.NODE_SUBMODULE_PARENT_OWNER,
                repo: env.NODE_SUBMODULE_PARENT_REPO,
              }
            : undefined,
        appId: env.GH_REVIEW_APP_ID,
        privateKeyBase64: env.GH_REVIEW_APP_PRIVATE_KEY_BASE64,
      },
      // Substrate host pressure (bug.5613): the operator Grafana read credential, or null when unwired.
      prometheus: createGoalPrometheusReader(),
      environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
      // Compute receipts and skipped invalid definitions must reach Loki.
      log: (event) => log.info(event, "metric.event"),
      // edge.caught@1: one terminal event per host and window (story.5148).
      logEdgeWindow: (event) =>
        log.info(event, OPERATOR_EVENT_NAMES.EDGE_CAUGHT_WINDOW),
    });
    // The published capability (which carries the goal reader for core__goal_list) plus the operator's
    // includeEdo, governing index and write-citation tool contract.
    knowledgeCapability = withReadCounting(
      createOperatorKnowledgeCapability(knowledgePort),
      knowledgeReadCounter,
      () => {
        const scope = findExecutionScope();
        return scope ? { principalId: scope.actorUserId } : undefined;
      }
    );
    const edoResolver = new DoltgresEdoResolverAdapter({
      sql: doltClient,
      store: knowledgePort,
    });
    edoCapability = createEdoCapability(knowledgePort, edoResolver);
    // Branch work gets its own `max: 1` client, deliberately NOT the pool that
    // serves reads. Dolt branch ops need a session-pinned connection; bounding
    // them above the pool (FIFO + advisory lock, see `DoltBranchSessionRunner`)
    // is what keeps a burst of admin rejects from burning every slot — and
    // keeping them off the read pool is what keeps knowledge reads alive while
    // a write is degraded (bug.5391, bug.5358).
    // CONTRIBUTION_READS_FOLLOW_MAIN: Doltgres connections retain the main
    // root they first observed. A shared max:5 pool therefore returned
    // alternating 200/404 responses immediately after a contribution commit.
    // The adapter refreshes main before each metadata read; max:1 makes that
    // checkout + query an ordered stream without serializing the hub's general
    // knowledge reads, which continue on `doltClient` above.
    const contributionReadClient = buildDoltgresClient({
      connectionString: env.DOLTGRES_URL,
      applicationName: `cogni_knowledge_contribution_read_${env.SERVICE_NAME ?? "app"}`,
      max: 1,
    });
    const contributionPort = new DoltgresKnowledgeContributionAdapter({
      sql: contributionReadClient,
      writerSession: knowledgeWriter,
      logger: log,
    });
    const remoteUrl = resolveNodeKnowledgeRemoteUrl({
      slug: getNodeName(),
      owner: env.DOLTHUB_OWNER,
      override: env.KNOWLEDGE_DOLTHUB_REMOTE_URL,
      repoSpec: getKnowledgeConfig(),
    });
    const pushMainOnMerge = remoteUrl
      ? wrapPushSafe(
          createDoltgresPusher({
            sql: doltClient,
            remoteName: "origin",
            remoteUrl,
          }),
          {
            onSuccess: () => log.info({ remote: remoteUrl }, "dolthub_push_ok"),
            onFailure: (err) =>
              log.warn({ err, remote: remoteUrl }, "dolthub_push_failed"),
          }
        )
      : undefined;
    knowledgeContributionService = createContributionService({
      port: contributionPort,
      // MERGE_IS_NODE_ADMIN: the service's node-admin check decides every merge and every close of
      // another principal's inbox; the session-role check is open so it is never a second authority.
      canMergeKnowledge: () => true,
      nodeAdmin: createNodeAdminAuthority(() => authorization, getNodeId()),
      // Contribution write pipeline: shape + no_human_quotes edit gates plus
      // same-hub ToC-to-citations parity enforcement (`toc_parity`).
      // Provenance is stamped by the adapter (`source_type='external'`,
      // `source_ref='contribution:<id>:<seq>'`), so the provenance gate stays
      // on internal `core__knowledge_write` where callers control those fields.
      gates: V0_CONTRIBUTION_EDIT_GATES,
      enforceTocParity: true,
      ...(pushMainOnMerge ? { pushMainOnMerge } : {}),
    });
    log.info(
      { dolthubMirror: Boolean(remoteUrl) },
      "Knowledge store + EDO capability configured (Doltgres)"
    );
  } else {
    const notConfigured = () => {
      throw new Error("KnowledgeCapability not configured. Set DOLTGRES_URL.");
    };
    knowledgeCapability = {
      search: notConfigured,
      list: notConfigured,
      get: notConfigured,
      write: notConfigured,
      listActiveGoals: notConfigured,
    };
    edoCapability = {
      hypothesize: notConfigured,
      decide: notConfigured,
      recordOutcome: notConfigured,
      getChain: notConfigured,
    };
    knowledgeContributionService = undefined;
    knowledgeStorePort = undefined;
    log.warn("Knowledge store not configured (DOLTGRES_URL not set)");
  }

  const moveMetrics = createMoveMetricPorts(
    () => goalMetrics,
    () => knowledgeStorePort
  );
  let doltgresWorkItems: WorkItemsContentPort;
  try {
    // story.0033: a `moves` entry pins the metric's latest good observation, read from
    // the goal-metric service. `goalMetrics` is read at call time, so a node without
    // DOLTGRES_URL (no service) refuses a non-empty `moves` write and reads `unknown`.
    // task.0122: optional pin of the repositories whose PRs are code deliverables. The operator works across repositories, so it
    // leaves WORK_ITEMS_PR_REPO unset by design; say so once at boot, never per request.
    const prRepos = resolveWorkItemsPrRepos(env.WORK_ITEMS_PR_REPO);
    if (!prRepos.repos.length) {
      log.info(
        {
          event: EVENT_NAMES.ADAPTER_WORK_ITEMS_PR_REPO_UNPINNED,
          reason: prRepos.reason,
        },
        "work items accept a pull request of any github.com repository as a code deliverable; set WORK_ITEMS_PR_REPO=owner/repo to pin one"
      );
    }
    // A malformed entry is never pinned, even beside valid ones: say which, so a typo does not silently narrow the pin.
    if (prRepos.ignored.length) {
      log.warn(
        {
          event: EVENT_NAMES.ADAPTER_WORK_ITEMS_PR_REPO_IGNORED,
          ignored: prRepos.ignored,
          pinned: prRepos.repos,
        },
        "WORK_ITEMS_PR_REPO entries that are not owner/repo were ignored"
      );
    }
    doltgresWorkItems = getDoltgresWorkItemsAdapter(log, {
      metricBaseline: moveMetrics.baselines,
      // task.0122: the status gates read a PR's head and merge state (before the writer lock) through the GitHub App read
      // the VCS capability already holds, with the public read as the fallback for a repository the App is not installed on.
      prFacts: createPrFactsPort({ app: appPrFactsReader(vcsCapability) }),
      ...(prRepos.repos.length ? { prRepos: prRepos.repos } : {}),
      ...(env.APP_BASE_URL
        ? { hubOrigin: new URL(env.APP_BASE_URL).origin }
        : {}),
    });
  } catch (e) {
    if (!(e instanceof DoltgresNotConfiguredError)) throw e;
    const notConfigured = () => {
      throw new DoltgresNotConfiguredError();
    };
    doltgresWorkItems = {
      get: notConfigured,
      list: notConfigured,
      listSummaries: notConfigured,
      create: notConfigured,
      patch: notConfigured,
      delete: notConfigured,
    };
  }

  // story.0061: a successful patch also records the (atom, item) pairs it cites; the route and the agent tool share
  // this patch, and the record never fails or delays it. The adapter is a class instance whose methods live on its
  // prototype and mutate instance state, so a spread would drop them and Object.create would split that state:
  // the proxy overrides patch and binds every other method to the real adapter.
  {
    const citePairs = new CitePairRecorder(serviceDb.$client, logUsage);
    const leased = doltgresWorkItems;
    const patch: WorkItemsContentPort["patch"] = async (input, attribution) => {
      const item = await leased.patch(input, attribution);
      if (input.cites?.length) {
        citePairs.record(item.id, item.revision, input.cites);
      }
      return item;
    };
    doltgresWorkItems = new Proxy(leased, {
      get(target, prop) {
        if (prop === "patch") return patch;
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  // task.0028: artifacts go through the work-items writer path. The artifact records its author for audit; no server check
  // compares it with the subject's author. Undefined when DOLTGRES_URL is unset (the routes answer 503, nothing written).
  const workItemArtifacts: WorkItemArtifactDeps | undefined =
    doltgresWorkItems.artifacts
      ? {
          items: doltgresWorkItems,
          artifacts: doltgresWorkItems.artifacts,
          // A story validation names its origin; only this hub's own is accepted.
          ownOrigin: env.APP_BASE_URL,
        }
      : undefined;

  // WorkItemCapability for AI tools (task.5282). `core__work_item_query` lists
  // through the Doltgres read path — the same `doltgresWorkItems.list` that
  // `GET /api/v1/work/items` serves (read pool, never writer admission). The
  // command path for transition stays on the markdown ports. `patch` (story.5096)
  // writes through the SAME Doltgres patch `PATCH /api/v1/work/items/{id}` uses —
  // the runtime image has no markdown `work/` tree, so a markdown patch could never
  // land — attributed to the system principal scheduled runs execute as, under the
  // store's unchanged authority (non-creator ⇒ triage fields only) and with the
  // caller's optional `expectedRevision` as compare-and-set.
  // ACTING_PRINCIPAL_FOR_WRITES (task.0133): every tool write of the work-item capability is attributed here, and only here
  // (`createWorkItemWriters` in `@cogni/work-items`), from the run scope each call reads.
  const workItemWriters = createWorkItemWriters({
    log,
    scope: getExecutionScope,
    traceId: getCurrentTraceId,
    store: () => doltgresWorkItems,
    artifacts: () => workItemArtifacts,
  });
  const workItemCapability = createWorkItemCapability({
    workItemQuery: workItemAdapter,
    workItemCommand: workItemAdapter,
    moveReadings: moveMetrics.readings,
    links: createCitationLinksPort(() => knowledgeStorePort),
    log: (event) => log.warn(event, "work.items.envelope_degraded"),
    backlogReader: doltgresWorkItems,
    backlogWriter: workItemWriters.backlogWriter,
    // task.0122: an agent records the triage artifact through the same handler the route calls, and logs the same terminal event.
    artifacts: workItemWriters.artifacts,
  });

  // ToolSource with real implementations (per CAPABILITY_INJECTION)
  const toolBindings = createToolBindings({
    nodeCodeCapability,
    knowledgeContributionReadCapability:
      createKnowledgeContributionReadCapability({
        nodeId: getNodeId(),
        service: knowledgeContributionService,
      }),
    nodePublicOrigin: env.APP_BASE_URL,
    knowledgeCapability,
    // task.5448: the review reader tools follow the run's code subject (local hub for the operator's own
    // node, the signed remote reader of a listed node otherwise; never the operator hub for another node).
    scopedKnowledgeCapability: createScopedKnowledgeCapability({
      local: knowledgeCapability,
      nodeId: getNodeId(),
      getSubjectNodeId: () => runCodeSubject()?.nodeId,
      remoteFor: (subjectNodeId) => remoteKnowledgeCapabilityFor(subjectNodeId),
    }),
    readerNodePublicOrigin: () => {
      const subject = runCodeSubject();
      return subject && subject.nodeId !== getNodeId()
        ? findServiceLinkTarget(subject.nodeId)?.origin
        : undefined;
    },
    // ACTING_PRINCIPAL_FOR_WRITES (task.0133): a tool never builds an attribution; the host binds the run's at each call.
    edoCapability: bindEdoToolCapability(
      edoCapability,
      createRunAttribution({ scope: getExecutionScope, log })
    ),
    metricsCapability,
    webSearchCapability,
    repoCapability,
    scheduleCapability,
    vcsCapability,
    workItemCapability,
  });
  const goalProgress = createGoalProgressReader({
    metrics: () => goalMetrics,
    knowledge: () => knowledgeStorePort,
    // Same fallback as createGoalMetrics, so payload environment == observation scope.
    environment: env.DEPLOY_ENVIRONMENT ?? "unknown",
  });
  const operatorToolBundle = [...OPERATOR_CORE_TOOL_BUNDLE, ...VCS_TOOL_BUNDLE];
  const toolSource = createBoundToolSource(operatorToolBundle, toolBindings);

  // Config: rethrow in dev/test for diagnosis, respond_500 in production for safety
  const config: ContainerConfig = {
    unhandledErrorPolicy: requestDependencies.config.unhandledErrorPolicy,
    // Rate limit bypass: only enabled in test mode (APP_ENV=test)
    // Security: Production builds will never enable bypass regardless of header
    rateLimitBypass: {
      enabled: env.isTestMode,
      headerName: "x-stack-test",
      headerValue: "1",
    },
    // Deploy environment for metrics/logging
    DEPLOY_ENVIRONMENT: env.DEPLOY_ENVIRONMENT ?? "local",
  };

  // OperatorWallet: test uses fake, production uses Privy (optional — only when configured)
  const operatorWalletConfig = getOperatorWalletConfig();
  const operatorWallet: OperatorWalletPort | undefined = env.isTestMode
    ? getTestOperatorWallet()
    : (() => {
        if (
          !env.PRIVY_APP_ID ||
          !env.PRIVY_APP_SECRET ||
          !env.PRIVY_SIGNING_KEY
        ) {
          return undefined;
        }
        if (!operatorWalletConfig) {
          log.warn(
            "PRIVY_APP_ID set but operator_wallet missing from repo-spec — skipping operator wallet"
          );
          return undefined;
        }
        const treasuryAddress = getDaoTreasuryAddress();
        if (!treasuryAddress) {
          log.warn(
            "operator_wallet configured but governance.dao_contract missing — skipping operator wallet"
          );
          return undefined;
        }
        const paymentConfig = getPaymentConfig();
        if (!paymentConfig) {
          log.warn(
            "PRIVY_APP_ID set but payments_in missing from repo-spec — run `pnpm node:activate-payments`"
          );
          return undefined;
        }
        if (!env.EVM_RPC_URL) {
          log.warn(
            "PRIVY_APP_ID set but EVM_RPC_URL missing — operator wallet requires RPC for tx confirmation"
          );
          return undefined;
        }
        // Steward wallet is optional — when payments_out is absent the adapter
        // fails closed on withdrawToSteward but inbound/distribute still work.
        const stewardWalletConfig = getStewardWalletConfig();
        return new PrivyOperatorWalletAdapter({
          appId: env.PRIVY_APP_ID,
          appSecret: env.PRIVY_APP_SECRET,
          signingKey: env.PRIVY_SIGNING_KEY,
          expectedAddress: operatorWalletConfig.address,
          splitAddress: paymentConfig.receivingAddress,
          treasuryAddress,
          markupPpm: numberToPpm(paymentConfig.markupFactor),
          revenueSharePpm: numberToPpm(paymentConfig.revenueShare),
          maxTopUpUsd: env.OPERATOR_MAX_TOPUP_USD,
          rpcUrl: env.EVM_RPC_URL,
          ...(stewardWalletConfig
            ? { stewardAddress: stewardWalletConfig.address }
            : {}),
        });
      })();

  const paymentRailGuard: PaymentRailGuardPort = (() => {
    if (env.isTestMode) {
      return { assertReady: async () => undefined };
    }

    const paymentConfig = getPaymentConfig();
    if (!paymentConfig) {
      return {
        assertReady: async () => {
          throw new PaymentRailMisconfiguredPortError(
            "PAYMENT_RAIL_UNCONFIGURED",
            "Payment rails not activated. Run `pnpm node:activate-payments` first."
          );
        },
      };
    }

    if (!operatorWalletConfig) {
      return {
        assertReady: async () => {
          throw new PaymentRailMisconfiguredPortError(
            "PAYMENT_RAIL_UNCONFIGURED",
            "Payment rails misconfigured: operator_wallet missing from repo-spec"
          );
        },
      };
    }

    const treasuryAddress = getDaoTreasuryAddress();
    if (!treasuryAddress) {
      return {
        assertReady: async () => {
          throw new PaymentRailMisconfiguredPortError(
            "PAYMENT_RAIL_UNCONFIGURED",
            "Payment rails misconfigured: governance.dao_contract missing from repo-spec"
          );
        },
      };
    }

    return new SplitPaymentRailGuardAdapter(evmOnchainClient, {
      operatorAddress: operatorWalletConfig.address,
      treasuryAddress,
    });
  })();

  // ProviderFunding (OpenRouter/Coinbase top-up) was retired — OpenRouter 410'd
  // programmatic crypto top-up. Outbound vendor funding now flows through the
  // operator wallet's withdrawToSteward + a manual human checkout. The post-credit
  // chain here is now just inbound credit + Split distribute (treasurySettlement below).

  // Connection broker — BYO-AI credential resolution
  // Undefined when CONNECTIONS_ENCRYPTION_KEY not set
  const connectionBroker: ConnectionBrokerPort | undefined = (() => {
    if (!env.CONNECTIONS_ENCRYPTION_KEY) return undefined;
    const keyBuf = decodeConnectionsEncryptionKey(
      env.CONNECTIONS_ENCRYPTION_KEY
    );
    if (!keyBuf) {
      log.warn(
        "CONNECTIONS_ENCRYPTION_KEY must be 64 hex chars or canonical 32-byte base64/base64url. BYO-AI disabled."
      );
      return undefined;
    }
    return new DrizzleConnectionBrokerAdapter({
      db: db as unknown as import("drizzle-orm/node-postgres").NodePgDatabase,
      encryptionKey: keyBuf,
      encryptionKeyId: "v1",
      log,
    });
  })();

  const authorization: AuthorizationPort | undefined =
    env.OPENFGA_API_URL && env.OPENFGA_STORE_ID
      ? new OpenFgaAuthorizationAdapter({
          apiUrl: env.OPENFGA_API_URL,
          storeId: env.OPENFGA_STORE_ID,
          timeoutMs: env.OPENFGA_TIMEOUT_MS,
          writeMaxRetries: env.OPENFGA_WRITE_MAX_RETRIES,
          ...(env.OPENFGA_API_TOKEN !== undefined
            ? { apiToken: env.OPENFGA_API_TOKEN }
            : {}),
          ...(env.OPENFGA_AUTHORIZATION_MODEL_ID !== undefined
            ? { authorizationModelId: env.OPENFGA_AUTHORIZATION_MODEL_ID }
            : {}),
        })
      : undefined;

  // Redis client for run event streaming (ephemeral stream plane)
  // Per REDIS_IS_STREAM_PLANE: only transient data, no durable state
  const redisClient = createStreamRedisClient(env.REDIS_URL);
  const runStream = new RedisRunStreamAdapter(redisClient);
  const nodeStream = new RedisNodeStreamAdapter(redisClient);

  // PLACEMENT_DECIDES_THE_ADDRESS (bug.5106): both operator→node internal clients resolve a node's
  // base URL from the placement that node DECLARED in its catalog row and the reconcile job
  // projected into `nodes.deployment_providers` — in-cluster Service DNS for a k3s node, the public
  // host for one placed on decentralized compute. ENV_SCOPED_VIEW: this operator dials its OWN
  // env's addresses, derived from the apex it serves (same accessor the liveness rollup uses).
  const nodeApex = baseDomain(env);
  const nodeAddress = createNodeAddressResolver({
    loadPlacement: (slug) =>
      createDrizzleNodePlacementLookup(resolveServiceDb())(slug),
    // No apex (local dev / tests) ⇒ no public addressing exists at all, so every node resolves
    // through the k3s branch, which ignores `environment`. `envForApex` stays the one total
    // apex→env function; an akash-placed node with no domain fails loud rather than guessing.
    environment: envForApex(nodeApex ?? ""),
    apexDomain: nodeApex,
  });

  // Attribution operator-gateway: the catalog/profile resolver supplies the authoritative nodeId +
  // slug pair; delivery resolves that slug's ADDRESS through the placement-aware seam above.
  const receiptDelivery = createHttpReceiptDelivery({
    schedulerApiToken: env.SCHEDULER_API_TOKEN,
    nodeAddress,
    logger: log.child({ component: "http-receipt-delivery" }),
  });

  // Attribution operator-gateway READ twin: HTTP read of a FOREIGN owning node's own epochs
  // (bug.5008). Same resolution + auth as receipt delivery; the operator holds no cross-node DB
  // creds, so it derives foreign epoch aggregates over the node's internal HTTP API.
  const epochsRead = createHttpEpochsRead({
    schedulerApiToken: env.SCHEDULER_API_TOKEN,
    nodeAddress,
    logger: log.child({ component: "http-epochs-read" }),
  });

  // Process health publisher (node-local metrics only — external sources use Temporal)
  const publisherAbort = new AbortController();
  process.on("SIGTERM", () => publisherAbort.abort());
  process.on("SIGINT", () => publisherAbort.abort());
  startProcessHealthPublisher({
    port: nodeStream,
    streamKey: `node:${nodeId}:events`,
    signal: publisherAbort.signal,
    logger: log,
    environment: env.DEPLOY_ENVIRONMENT ?? "local",
  });

  return {
    log,
    config,
    llmService,
    accountsForUser: (userId: UserId) =>
      new UserDrizzleAccountService(db, userId, financialLedger),
    serviceAccountService,
    clock,
    paymentAttemptsForUser: (userId: UserId) =>
      new UserDrizzlePaymentAttemptRepository(db, userId),
    paymentAttemptServiceRepository,
    onChainVerifier,
    evmOnchainClient,
    paymentRailsActive: !!getPaymentConfig(),
    paymentRailGuard,
    metricsQuery,
    ...(reliabilityStatusReader ? { reliabilityStatusReader } : {}),
    ...(reliabilityReadmit ? { reliabilityReadmit } : {}),
    treasuryReadPort,
    aiTelemetry,
    langfuse,
    nodeId,
    scheduleControl,
    executionGrantPort,
    executionGrantWorkerPort,
    executionRequestPort,
    graphRunRepository,
    scheduleManager,
    scheduleRunReader,
    metricsCapability,
    computeCapability,
    leaseReadCapability,
    akashSpendReader,
    creditedPurchasesQuery: financeCreditedPurchasesQuery,
    webSearchCapability,
    repoCapability,
    vcsCapability,
    deployCapability,
    nodeMigrationReportStore,
    toolSource,
    knowledgeContributionService,
    knowledgeStorePort,
    knowledgeReadCounter,
    goalMetrics,
    goalProgress,
    edoCapability,
    threadPersistenceForUser: (userId: UserId) =>
      new DrizzleThreadPersistenceAdapter(db, userActor(userId)),
    governanceStatus: new DrizzleGovernanceStatusAdapter(
      db,
      userActor(toUserId(COGNI_SYSTEM_PRINCIPAL_USER_ID))
    ),
    attributionStore: new DrizzleAttributionAdapter(serviceDb, getScopeId()),
    workItemQuery: workItemAdapter,
    doltgresWorkItems,
    workItemArtifacts,
    workItemSessions,
    workMergeReadiness: createHttpWorkMergeReadiness({
      service: MERGE_GATE_SERVICE,
      scope: MERGE_GATE_SCOPE,
      findTargetOrigin: (targetNodeId) =>
        findServiceLinkTarget(targetNodeId)?.origin,
      authorizationHeader: async (request) => {
        const signerResult = await getMergeGateSigner({
          mergeGateSeedHex: env.MERGE_GATE_SIGNING_SEED,
          gitReviewSeedHex: env.GIT_REVIEW_SIGNING_SEED,
          appBaseUrl: env.APP_BASE_URL,
        });
        if (!signerResult.ok) {
          throw new Error("merge_gate_signer_unavailable");
        }
        return signerResult.signer.authorizationHeader({
          service: request.service,
          audienceNodeId: request.audienceNodeId,
          scope: request.scope,
        });
      },
    }),
    localWorkMergeReadiness: createLocalWorkMergeReadiness({
      nodeId,
      getItems: () => doltgresWorkItems,
      getArtifacts: () => workItemArtifacts?.artifacts,
      getKnowledge: () => knowledgeStorePort,
    }),
    vcsMergeReceipts: createPostgresVcsMergeReceiptStore(serviceDb),
    candidateReleaseServed: createPostgresCandidateReleaseServed(serviceDb),
    runStream,
    nodeStream,
    get webhookRegistrations() {
      return getWebhookRegistrations();
    },
    receiptDelivery,
    epochsRead,
    financialLedger,
    operatorWallet,
    treasurySettlement: operatorWallet
      ? new SplitTreasurySettlementAdapter(operatorWallet, USDC_TOKEN_ADDRESS)
      : undefined,
    connectionBroker,
    authorization,
    // Multi-provider model ports
    ...(() => {
      const platformProvider = new PlatformModelProvider(llmService);
      // Parse MCP server config for Codex native MCP support (bug.0232).
      // parseMcpConfigFromEnv is synchronous (reads file + env vars).
      const codexMcpConfig = mcpServersToCodexConfig(parseMcpConfigFromEnv());
      const codexProvider = new CodexModelProvider(codexMcpConfig);
      const openAiCompatibleProvider = new OpenAiCompatibleModelProvider(
        connectionBroker,
        resolveAppDb
      );
      const providers = [
        platformProvider,
        codexProvider,
        openAiCompatibleProvider,
      ];
      return {
        modelCatalog: new AggregatingModelCatalog(providers),
        providerResolver: new ProviderResolver(providers),
      };
    })(),
  };
}

/**
 * Resolves dependencies for AI adapter construction.
 * Used by graph-executor.factory.ts.
 */
export function resolveAiAdapterDeps(userId: UserId): AiAdapterDeps {
  const container = getContainer();
  return {
    llmService: container.llmService,
    accountService: container.accountsForUser(userId),
    clock: container.clock,
    aiTelemetry: container.aiTelemetry,
    langfuse: container.langfuse,
    nodeId: container.nodeId,
  };
}

export function resolveActivityDeps(userId: UserId): ActivityDeps {
  const container = getContainer();
  return {
    accountService: container.accountsForUser(userId),
  };
}

/**
 * Scheduling dependencies for CRUD operations.
 * Used by schedule routes.
 */
export type SchedulingDeps = Pick<
  Container,
  | "scheduleControl"
  | "executionGrantPort"
  | "executionGrantWorkerPort"
  | "graphRunRepository"
  | "scheduleManager"
>;

export function resolveSchedulingDeps(): SchedulingDeps {
  const container = getContainer();
  return {
    scheduleControl: container.scheduleControl,
    executionGrantPort: container.executionGrantPort,
    executionGrantWorkerPort: container.executionGrantWorkerPort,
    graphRunRepository: container.graphRunRepository,
    scheduleManager: container.scheduleManager,
  };
}

/**
 * Resolve appDb for facade-level queries that don't need a full port abstraction.
 * Uses appDb (RLS-scoped) — caller must be authenticated.
 */
export function resolveAppDb(): Database {
  return getAppDb();
}

/**
 * Resolve serviceDb for pre-auth or system-level writes that must bypass RLS.
 */
export function resolveServiceDb(): Database {
  return getServiceDb();
}

let cachedComputeCostStore: ComputeCostStorePort | undefined;

/**
 * Resolve the read/write compute cost ledger behind its provider-neutral port.
 * Dashboard callers must use `reportByNodeIds` after resolving principal access.
 */
export function resolveComputeCostStore(): ComputeCostStorePort {
  cachedComputeCostStore ??= new DrizzleComputeCostStore(async () =>
    resolveServiceDb()
  );
  return cachedComputeCostStore;
}

let cachedNodeDeploymentTopology: NodeDeploymentTopologyPort | undefined;

/**
 * Resolve the display-safe topology reader: the node-deploy release view for node lanes, the exact
 * k3s deploy branch for the operator lane.
 * The GitHub App is read-only at this seam; missing configuration is allowed to degrade the
 * dashboard's Services module without affecting deployment, cost, or governance reads.
 */
export function resolveNodeDeploymentTopology(): NodeDeploymentTopologyPort {
  const env = serverEnv();
  const catalog = resolveNodeCatalogSource(env);
  if (!catalog) {
    throw new Error(
      "node deployment topology requires a configured catalog source"
    );
  }
  cachedNodeDeploymentTopology ??= new GitHubNodeDeploymentTopologyAdapter(
    new PublicGitHubNodeDeploymentFileReader(),
    catalog,
    // story.5137: node lanes read the node-deploy release view, never a deploy branch.
    () => new PostgresNodeDeployStore(resolveServiceDb())
  );
  return cachedNodeDeploymentTopology;
}

/**
 * Module-singleton cached liveness+identity accessor for the public gallery. Built once (not per request)
 * so the short-TTL single-flight cache is shared across all homepage renders — concurrent/repeat
 * callers share one refresh and NEVER probe the network inline. `undefined` when no base domain is
 * configured, in which case the gallery skips the liveness+identity enrichment rather than blanking.
 */
let cachedLivenessAccessor:
  | ReturnType<typeof createLivenessAccessor>
  | undefined;
let livenessAccessorBuilt = false;

function getLivenessAccessor(): ReturnType<typeof createLivenessAccessor> {
  if (!livenessAccessorBuilt) {
    cachedLivenessAccessor = createLivenessAccessor(serverEnv());
    livenessAccessorBuilt = true;
  }
  return cachedLivenessAccessor;
}

/**
 * Resolve the public node registry: the SELF-DESCRIBED gallery. The candidate roster (operator's bundled
 * catalog nodes + the DB wizard projection, `status='active'`) is ENRICHED from a CACHED per-slug probe
 * that reads each node's liveness (`/readyz`) AND self-described identity (`/.well-known/agent.json`). So
 * the gallery shows the full roster, each card's title/tagline/thumbnail/color coming from the node's OWN
 * repo-spec projection (zero operator-side identity literals) plus an honest live/down health badge.
 * Service-role (non-RLS) DB read; both the DB adapter and the enrichment degrade gracefully so the
 * homepage never breaks on a transient infra blip.
 */
export function resolveNodeRegistry(): NodeRegistryPort {
  const domain = baseDomain(serverEnv());
  const log = makeLogger({ service: "cogni-template", nodeId: getNodeId() });
  const inner = new CompositeNodeRegistryAdapter([
    new StaticNodeRegistryAdapter(NETWORK_NODES, domain),
    new DbNodeRegistryAdapter({
      listListedNodes: async () => {
        try {
          const rows = await resolveServiceDb()
            .select({
              id: nodes.id,
              slug: nodes.slug,
              repoOwner: nodes.repoOwner,
              repoName: nodes.repoName,
              repoUrl: nodes.repoUrl,
            })
            .from(nodes)
            .where(eq(nodes.status, "active"));
          return rows;
        } catch (err) {
          // Don't let a projection-read failure blank the homepage silently.
          log.warn({ err }, "node_registry_projection_read_failed");
          return [];
        }
      },
      domain,
    }),
  ]);

  const getLiveness = getLivenessAccessor();
  if (!getLiveness) return inner; // No base domain ⇒ no liveness/identity enrichment (dev/local).

  return new LiveNodeRegistryAdapter({ inner, getLiveness });
}

/**
 * Statuses a node must be in to route git-attribution webhooks: a node dev's node is `published`
 * (repo-spec + catalog exist) well before it is promoted to `active`, and both should attribute
 * receipts from their declared repos. Narrower than the gallery's `active`-only projection.
 */
const ROUTABLE_NODE_STATUSES = ["published", "active"] as const;

/**
 * List every node eligible for git-attribution routing — service-role (non-RLS) read of `{id, slug}`
 * for nodes in `('published','active')`. Sibling to the gallery's `listListedNodes` (active-only);
 * kept separate because routing must include pre-activation `published` nodes.
 */
async function listRoutableNodes(): Promise<{ id: string; slug: string }[]> {
  return resolveServiceDb()
    .select({ id: nodes.id, slug: nodes.slug })
    .from(nodes)
    .where(inArray(nodes.status, [...ROUTABLE_NODE_STATUSES]));
}

/**
 * Module-singleton attribution-profile resolver. The short-TTL index App-reads merged `main`
 * catalog intent rather than the operator image's APP_BUILD_SHA: a standard node spawn adds a
 * catalog row without rebuilding the operator image. Local `deploy_envs` + `activity_env` select
 * this environment's authority before each selected node's own repo-spec supplies source_refs.
 */
let cachedAttributionProfileResolver: AttributionProfileResolver | undefined;

let cachedDatabasePlacementResolver: DatabasePlacementResolverPort | undefined;

/** Catalog-derived state placement; callers never accept tier/profile inputs. */
export function resolveDatabasePlacementResolver(): DatabasePlacementResolverPort {
  if (cachedDatabasePlacementResolver) return cachedDatabasePlacementResolver;
  cachedDatabasePlacementResolver = {
    resolve: async ({ nodeSlug, environment, sourceRef }) => {
      const imageBuildSha = serverEnv().APP_BUILD_SHA;
      if (!/^[0-9a-f]{40}$/.test(sourceRef) || sourceRef !== imageBuildSha) {
        throw new Error("database_placement_source_ref_invalid");
      }
      const row = await readImageCatalogRow(nodeSlug);
      const placement = row.database?.[environment];
      if (!placement) throw new Error("database_placement_env_not_declared");
      if (
        (placement.tier !== "shared" && placement.tier !== "dedicated") ||
        typeof placement.budget_profile !== "string" ||
        placement.budget_profile.length === 0
      ) {
        throw new Error("database_placement_invalid");
      }
      return {
        nodeId: row.node_id,
        desiredTier: placement.tier,
        budgetProfile: placement.budget_profile,
      };
    },
  };
  return cachedDatabasePlacementResolver;
}

interface ImageCatalogRow {
  readonly node_id: string;
  readonly database?: Partial<
    Record<
      "candidate-a" | "preview" | "production",
      { readonly tier?: string; readonly budget_profile?: string }
    >
  >;
}

/** Resolve placement from the catalog bundled at APP_BUILD_SHA, never mutable main. */
async function readImageCatalogRow(nodeSlug: string): Promise<ImageCatalogRow> {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(nodeSlug)) {
    throw new Error("database_placement_invalid_node_slug");
  }
  const candidates = [
    resolvePath(process.cwd(), "infra/catalog", `${nodeSlug}.yaml`),
    resolvePath(process.cwd(), "../../../infra/catalog", `${nodeSlug}.yaml`),
    `/app/infra/catalog/${nodeSlug}.yaml`,
  ];
  let source: string | undefined;
  for (const candidate of candidates) {
    try {
      source = await readFile(candidate, "utf8");
      break;
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
  }
  if (!source) throw new Error("database_placement_node_not_found");
  const row = parseYaml(source) as Partial<ImageCatalogRow> | null;
  if (!row || typeof row.node_id !== "string" || row.node_id.length === 0) {
    throw new Error("database_placement_invalid_catalog_row");
  }
  return row as ImageCatalogRow;
}

export function resolveAttributionProfileResolver(): AttributionProfileResolver {
  if (cachedAttributionProfileResolver) return cachedAttributionProfileResolver;
  const env = serverEnv();
  const plane = createOperatorDeployPlane(env);
  // The env-scoped deployment parent (Cogni-DAO/cogni in prod; cogni-test-org/cogni-monorepo in test).
  const parentOwner = env.NODE_SUBMODULE_PARENT_OWNER ?? "";
  const parentRepo = env.NODE_SUBMODULE_PARENT_REPO ?? "";

  cachedAttributionProfileResolver = createAttributionProfileResolver({
    listRoutingNodes: async () =>
      selectLocalAttributionNodes(
        await plane.listCatalogNodes({
          parentOwner,
          parentRepo,
          sourceRef: "main",
        }),
        env.DEPLOY_ENVIRONMENT ?? ""
      ),
    // In-repo node → `nodes/<slug>/.cogni/repo-spec.yaml` under the parent monorepo;
    // fork → `.cogni/repo-spec.yaml` at the fork root. Mirrors prepareNodeRefCandidateFlight.
    fetchRepoSpecText: ({ owner, repo, isInRepo, slug }) =>
      plane.fetchFileText({
        owner,
        repo,
        path: isInRepo
          ? `nodes/${slug}/.cogni/repo-spec.yaml`
          : ".cogni/repo-spec.yaml",
        ref: "main",
      }),
    parentOwner,
    parentRepo,
  });
  return cachedAttributionProfileResolver;
}

/**
 * Module-singleton per-node distribution-config resolver (R3 finalize-fold seam, bug.5020).
 * Same deploy-plane fetch deps as the attribution-profile resolver — App-read of
 * `infra/catalog/<slug>.yaml` + the node's own repo-spec at git HEAD — but extracting the
 * DISTRIBUTION config (token / emissions holder / distributor / chain) instead of source-refs.
 * Consumed by /api/internal/attribution/distribution-config (worker-facing gateway).
 */
let cachedNodeDistributionConfigResolver:
  | NodeDistributionConfigResolver
  | undefined;

export function resolveNodeDistributionConfigResolver(): NodeDistributionConfigResolver {
  if (cachedNodeDistributionConfigResolver)
    return cachedNodeDistributionConfigResolver;
  const env = serverEnv();
  const plane = createOperatorDeployPlane(env);
  const parentOwner = env.NODE_SUBMODULE_PARENT_OWNER ?? "";
  const parentRepo = env.NODE_SUBMODULE_PARENT_REPO ?? "";

  cachedNodeDistributionConfigResolver = createNodeDistributionConfigResolver({
    listRoutableNodes,
    resolveNodeRepo: (slug) =>
      plane.resolveNodeRepo({ parentOwner, parentRepo, slug }),
    fetchRepoSpecText: ({ owner, repo, isInRepo, slug }) =>
      plane.fetchFileText({
        owner,
        repo,
        path: isInRepo
          ? `nodes/${slug}/.cogni/repo-spec.yaml`
          : ".cogni/repo-spec.yaml",
        ref: "main",
      }),
    parentOwner,
    parentRepo,
  });
  return cachedNodeDistributionConfigResolver;
}

/**
 * Assemble deps for IN-PROCESS epoch finalization (story.5007 — finalize-in-process).
 * The operator app runs `runFinalizeEpoch` synchronously in its own finalize route on its
 * OWN service DB + repo-spec, retiring the Temporal FinalizeEpochWorkflow round-trip (no
 * ledger-tasks queue, no cross-scope theft). All adapter/registry wiring lives here — the
 * route boundary forbids adapter imports.
 *
 * - `attributionStore` = service DB (BYPASSRLS) scoped adapter, identical to the container's.
 * - `walletResolver` built only when a token is configured; else the R3 fold no-ops.
 * - `distributionConfigClient` = the in-process per-node resolver (bug.5020). For the
 *   operator's OWN node it reads the operator's own repo-spec — authoritative, so the fold
 *   never bakes a foreign governance identity. A transient read → runFinalizeEpoch falls
 *   back to the baked tokenomics below (own node only).
 */
function buildFinalizeEpochDeps(logger: FinalizeLogger): RunFinalizeEpochDeps {
  const serviceDb = getServiceDb();
  const tokenomics = getNodeTokenomicsConfig();
  const { excludedLogins, sourceRefs } = getLedgerSelectionConfig();
  return {
    attributionStore: new DrizzleAttributionAdapter(serviceDb, getScopeId()),
    registries: createDefaultRegistries({ excludedLogins, sourceRefs }),
    nodeId: getNodeId(),
    scopeId: getScopeId(),
    chainId: tokenomics.chainId,
    tokenAddress: tokenomics.tokenAddress,
    distributorAddress: tokenomics.distributorAddress,
    emissionsHolderAddress: getEmissionsHolderAddress(),
    walletResolver: tokenomics.tokenAddress
      ? new DrizzleClaimantWalletResolver(serviceDb)
      : null,
    distributionConfigClient: resolveNodeDistributionConfigResolver(),
    deploymentEnvironment: serverEnv().DEPLOY_ENVIRONMENT,
    logger,
  };
}

/**
 * Run epoch finalization IN-PROCESS (story.5007). Thin composition-root wrapper the
 * finalize route calls instead of dispatching a Temporal FinalizeEpochWorkflow — keeps
 * the route free of adapter/package wiring (route boundary). Idempotent: a re-POST
 * repairs; the fold FREEZE (bug.5022) preserves a published manifest.
 */
export async function finalizeEpochInProcess(
  input: FinalizeEpochInput,
  logger: FinalizeLogger
): Promise<FinalizeEpochOutput> {
  return runFinalizeEpoch(buildFinalizeEpochDeps(logger), input);
}
