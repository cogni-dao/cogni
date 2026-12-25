// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@shared/env/server-env`
 * Purpose: Server-side environment variable validation and type-safe configuration schema using Zod.
 * Scope: Validates process.env for server runtime; provides lazy server environment access. Does not handle client-side env vars.
 * Invariants: All required env vars validated on first access; provides boolean flags for runtime and test modes; fails fast on invalid env.
 * Side-effects: process.env
 * Notes: Extracted from server.ts so that bootstrap/job code can import without pulling in "server-only".
 *        APP_ENV for adapter wiring; SERVICE_NAME for observability; LLM config; DATABASE_URL required (no component-piece fallback).
 *        Lazy init prevents build-time access. Per DATABASE_RLS_SPEC.md design decision 7: no DSN construction in runtime code.
 * Links: Environment configuration specification
 * @public
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { ZodError, z } from "zod";

import { assertEnvInvariants } from "./invariants";

// Env vars are strings - empty string "" should be treated as "not set" for optional fields.
// Docker-compose passes through empty strings from shell even when .env file omits the var.
// Note: whitespace-only strings are kept as-is (will fail validation, not silently accepted).
const emptyToUndefined = (v: unknown) =>
  typeof v === "string" && v === "" ? undefined : v;
const optionalUrl = z.preprocess(emptyToUndefined, z.string().url().optional());
const optionalString = z.preprocess(
  emptyToUndefined,
  z.string().min(1).optional()
);

export interface EnvValidationMeta {
  code: "INVALID_ENV";
  missing: string[];
  invalid: string[];
}

export class EnvValidationError extends Error {
  readonly meta: EnvValidationMeta;

  constructor(meta: EnvValidationMeta) {
    super(`Invalid server env: ${JSON.stringify(meta)}`);
    this.name = "EnvValidationError";
    this.meta = meta;
  }
}

function assertOpenFgaEnv(env: z.infer<typeof serverSchema>): void {
  const authzActivationEnv =
    env.OPENFGA_STORE_ID !== undefined ||
    env.OPENFGA_AUTHORIZATION_MODEL_ID !== undefined ||
    env.OPENFGA_API_TOKEN !== undefined;

  if (!authzActivationEnv) return;

  const missing = [
    env.OPENFGA_API_URL === undefined ? "OPENFGA_API_URL" : undefined,
    env.OPENFGA_STORE_ID === undefined ? "OPENFGA_STORE_ID" : undefined,
  ].filter((key): key is string => key !== undefined);

  if (missing.length > 0) {
    throw new EnvValidationError({
      code: "INVALID_ENV",
      missing,
      invalid: [],
    });
  }
}

// Server schema with all environment variables
export const serverSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  // Application environment (controls adapter wiring)
  APP_ENV: z.enum(["test", "production"]),
  APP_BASE_URL: z.string().url().optional(),
  DOMAIN: z.string().optional(),
  // Shared substrate root. Keep this distinct from NODE_DEPLOY_WORKLOAD_ZONE and auth DOMAIN.
  FORK_DOMAIN_ROOT: z.string().min(1).optional(),

  // Deployment environment (for observability labels and analytics filtering)
  DEPLOY_ENVIRONMENT: z.string().optional(),

  // Fleet control env — which env's cluster reconciles akash lanes (bug.5204). The TS twin of
  // scripts/ci/lib/appset-paths.sh `control_env_for` (`FLEET_CONTROL_ENV:-production`). Unset =>
  // `production` (cogni-dao fleet, byte-identical). An ISOLATED fleet with no production cluster
  // (e.g. cogni-test-org) sets this to its own control env (candidate-a) so the env-membership
  // verb's PR-authoring targets appsets/<control-env>/ instead of the nonexistent appsets/production/.
  FLEET_CONTROL_ENV: z.string().optional(),

  // Envs this deployment's node-deploy sequencer serves (comma-separated; story.5137 ONE FRONT DOOR). The
  // production operator serves `candidate-a,preview,production`. Unset => only DEPLOY_ENVIRONMENT.
  NODE_DEPLOY_ENVS: z.string().optional(),
  // Explicit fleet-owned workload DNS zone. Never DOMAIN (auth) or FORK_DOMAIN_ROOT (substrate).
  NODE_DEPLOY_WORKLOAD_ZONE: z.string().optional(),

  // Build SHA for observability (canonical source for /metrics, /readyz, agent.json)
  APP_BUILD_SHA: z.string().optional(),

  // Service identity for observability (multi-service deployments)
  SERVICE_NAME: z.string().default("app"),

  // LLM (Stage 8) - App only needs proxy access, not provider keys
  LITELLM_BASE_URL: z
    .string()
    .url()
    .default(
      process.env.NODE_ENV === "production"
        ? "http://litellm:4000"
        : "http://localhost:4000"
    ),
  LITELLM_MASTER_KEY: z.string().min(1),

  // TODO: Remove when proper wallet→key registry exists (MVP crutch)
  // Wallet link MVP - single API key for all wallets (temporary)
  LITELLM_MVP_API_KEY: z.string().default("test-mvp-api-key"),

  // Billing (Stage 6.5)
  // SPEND-side LLM markup (calculateLlmUserCharge). The PURCHASE-side markup +
  // system-tenant revenue share are governance config in repo-spec payments_in
  // (markup_factor / revenue_share), not env. See https://node-template.cognidao.org/knowledge/chain-config-governance.
  USER_PRICE_MARKUP_FACTOR: z.coerce.number().min(1.0).default(2.0),

  // Database connections — both required, no component-piece fallback.
  // Per DATABASE_RLS_SPEC.md design decision 7: runtime app consumes explicit DSNs only.
  // app_user role (RLS enforced) — used by Next.js request paths
  DATABASE_URL: z.string().url(),
  // app_service role (BYPASSRLS) — used by auth, workers, bootstrap
  DATABASE_SERVICE_URL: z.string().url(),

  // NextAuth secret (required for JWT signing)
  AUTH_SECRET: z.string().min(32),

  // Optional
  PORT: z.coerce.number().default(3000),
  PINO_LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error"])
    .default("info"),

  // Metrics (Stage 9) - Prometheus scraping (min 32 chars to reduce weak-token risk)
  // Note: PROMETHEUS_* vars are Alloy-only (infra); app only needs the scrape token.
  METRICS_TOKEN: z.string().min(32).optional(),

  // Scheduler API token - Bearer auth for scheduler-worker → internal graph execution API
  // Per SCHEDULER_SPEC.md: scheduler worker authenticates via shared secret to call
  // POST /api/internal/graphs/{graphId}/runs. Min 32 chars to reduce weak-token risk.
  // Required: Internal execution API will not function without this token.
  // Also the Bearer for operator-gateway → owning-node attribution receipt delivery
  // (POST {nodeUrl}/api/internal/attribution/receipts), mirroring the graph-dispatch identity.
  SCHEDULER_API_TOKEN: z.string().min(32),

  // NOTE: the operator app does NOT read a static COGNI_NODE_ENDPOINTS map. NORTH_STAR — the
  // operator resolves nodes from its OWN DB registry (listRoutableNodes) and their ADDRESS from
  // each node's declared placement (NodeAddressPort → deployment_provider, bug.5106).
  // The static COGNI_NODE_ENDPOINTS configmap is only for the DB-less scheduler-worker.

  // Internal ops token - Bearer auth for deploy-time internal operations endpoints
  // Optional in schema to avoid breaking environments that do not use ops endpoints.
  INTERNAL_OPS_TOKEN: z.string().min(32).optional(),

  // Governance schedules - Deploy-time schedule sync control
  // When false, governance schedule sync job is skipped (prevents duplicate ops in preview)
  // Default: true (enabled in production/staging)
  GOVERNANCE_SCHEDULES_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),

  // Node env-membership verb (story.5020 W4): flag-gated DNS reverse/forward reconcile seam.
  // v0 ships OFF — a node-env add/remove only LOGS the intended Cloudflare change (a removed node's
  // A record lingers until TTL). vNext (W3b) wires the live CloudflareAdapter prune/upsert.
  // Default: false. See https://cognidao.org/knowledge/fleet-capacity-design.
  DNS_REVERSE_RECONCILE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // Node-admin sync (task.5494, ONE_ADMIN_ANSWER): false = REPORT-ONLY. The sync reads every
  // node's repo-spec approvers and logs the OpenFGA `node:<id>#admin` diff, writing nothing, and
  // the legacy boot-time owner writer keeps running. true = the sync writes the diff and the
  // legacy writer is skipped, so exactly one admin writer runs in each mode.
  // Default: false. The change that flips it in production also deletes the legacy writer.
  NODE_ADMIN_SYNC_WRITE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // GitHub webhook secret - HMAC-SHA256 verification for incoming GitHub webhook payloads.
  // Required when GitHub webhook ingestion is enabled. Per WEBHOOK_SECRET_NOT_IN_CODE.
  GH_WEBHOOK_SECRET: optionalString,

  // Alchemy webhook secret - HMAC-SHA256 verification for incoming Alchemy webhook payloads.
  // Required when on-chain governance signal execution is enabled.
  ALCHEMY_WEBHOOK_SECRET: optionalString,

  // DoltHub credentials — node publish creates env-owned knowledge repos via
  // REST. DOLT_CREDS_* authenticate the Dolt push protocol in Doltgres.
  DOLTHUB_OWNER: optionalString,
  DOLTHUB_API_TOKEN: optionalString,
  // Additional non-prod DoltHub org whose <owner>/<slug> repo publish must ALSO
  // create (bug.5002). Non-prod envs derive their mirror as <this-owner>/<slug>,
  // so that repo must exist or the first candidate/preview dolt_push 404s. Only
  // the PROD operator holds a cross-org DoltHub PAT (bug.5003 gates it out of
  // non-prod), so publish — always run on prod — is the single context that can
  // create every env's repo. Unset → publish bootstraps only DOLTHUB_OWNER.
  DOLTHUB_NONPROD_OWNER: optionalString,
  // Per-env override for THIS node's own knowledge mirror remote. When set it
  // wins over repo-spec `knowledge.remote.url`, letting non-prod envs sync to a
  // throwaway test repo while prod targets the canonical `<owner>/<slug>` repo.
  // Empty/unset → fall back to repo-spec (no per-env mirror).
  KNOWLEDGE_DOLTHUB_REMOTE_URL: optionalUrl,
  DOLTHUB_OAUTH_CLIENT_ID: optionalString,
  DOLTHUB_OAUTH_CLIENT_SECRET: optionalString,

  // GitHub Review App credentials - for PR review Check Runs + comments.
  // Optional: PR review feature is disabled when not configured.
  // These are the same env vars used by scheduler-worker for ingestion.
  GH_REVIEW_APP_ID: optionalString,
  GH_REVIEW_APP_PRIVATE_KEY_BASE64: optionalString,

  // Node-formation Publish: where new node repos are minted + where the node-template lives.
  // Env-scoped, NOT derived from the operator's own monorepo org (the submodule-PR target) — a
  // test/candidate operator must have zero access to Cogni-DAO, so mint-owner is set explicitly
  // per env (prod → Cogni-DAO; candidate/preview → a throwaway org like `cogni-nodes-test`). The
  // publish route fails closed (503) when unset, so no env can accidentally mint into its monorepo.
  NODE_MINT_OWNER: optionalString,
  NODE_TEMPLATE_OWNER: optionalString,

  // Required env-scoped deployment parent for submodule pin PRs and node-ref flights.
  NODE_SUBMODULE_PARENT_OWNER: optionalString,
  NODE_SUBMODULE_PARENT_REPO: optionalString,
  // Which repo's infra/catalog/ defines this env's nodes. Defaults to the submodule
  // parent; set separately where the pin-PR target is a throwaway org (bug.5073).
  NODE_REGISTRY_WORKLOAD_ZONE: z.string().optional(),
  NODE_REGISTRY_CATALOG_OWNER: optionalString,
  NODE_REGISTRY_CATALOG_REPO: optionalString,

  // MVP node-capacity ceiling (merge-authority): the operator refuses to birth a new node once the
  // network has this many `nodes/<slug>` submodules deployed. Config, never hardcoded; tunable per env.
  // vNext replaces the flat ceiling with VM-capacity-aware placement.
  NODE_CAPACITY_CEILING: z.coerce.number().int().positive().default(8),

  // Billing ingest token - Bearer auth for LiteLLM generic_api callback → billing ingest endpoint
  // Per billing-ingest-spec: CALLBACK_AUTHENTICATED invariant. Min 32 chars to reduce weak-token risk.
  // Required: Billing ingest endpoint will reject all callbacks without this token.
  BILLING_INGEST_TOKEN: z.string().min(32),

  // Prometheus Query (Grafana Cloud) - READ path for app metrics queries
  // Query URL derived from PROMETHEUS_REMOTE_WRITE_URL (must end with /api/prom/push)
  // Or set PROMETHEUS_QUERY_URL explicitly for non-standard endpoints
  // Security: Use read-only token, separate from Alloy's write token
  PROMETHEUS_REMOTE_WRITE_URL: optionalUrl,
  PROMETHEUS_QUERY_URL: optionalUrl,
  PROMETHEUS_READ_USERNAME: optionalString,
  PROMETHEUS_READ_PASSWORD: optionalString,
  DATABASE_RELIABILITY_ACTUATOR_URL: optionalUrl,
  DATABASE_RELIABILITY_READMITTER_URL: optionalUrl,
  DATABASE_RELIABILITY_STATUS_TOKEN: optionalString,
  DATABASE_RELIABILITY_READMIT_TOKEN: optionalString,

  // Grafana/Loki READ credential for the node-pinned log-read PROXY (task.5025). The operator
  // holds this read-only Viewer token to run a dev's LogQL server-side, forced to {node="<id>"};
  // the dev never holds it (spec.grafana-observability-access: proxy, not issuer). Optional: the
  // proxy route returns 503 observability_unwired until ESO surfaces these from cogni/<env>/_shared.
  GRAFANA_URL: optionalUrl,
  GRAFANA_SERVICE_ACCOUNT_TOKEN: optionalString,
  ANALYTICS_K_THRESHOLD: z.coerce.number().int().positive().default(50),
  ANALYTICS_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  // Compute-substrate spend awareness (story.5011). CHERRY_AUTH_TOKEN is the same Cherry
  // Servers API token used for provisioning; here it powers the READ-only balance read
  // exposed on-demand via GET /api/v1/compute/balances (ComputeResourcePort + CherryComputeAdapter).
  // Optional: when unset the compute capability returns no balances (graceful degradation)
  // until ESO surfaces the token onto the operator runtime.
  CHERRY_AUTH_TOKEN: optionalString,
  // The Cherry team whose credit the Financials page reports. The token can see several teams;
  // the report binds to this id and shows UNKNOWN when it is absent or not found (never teams[0]).
  CHERRY_TEAM_ID: optionalString,
  // NOTE: AKASH_CONSOLE_API_KEY is deliberately GONE (task.5138). One Console account has ONE
  // key and it belongs to that account's actuator (hub `akash-actuator-wallet-cutover`). The
  // app's Akash awareness is the actuator's own ledger (akashSpend on /compute/balances,
  // LeaseReadCapability) — never a second Console credential.
  // The actuator wallet's PUBLIC Akash account address (the same non-secret pin the
  // akash-tx-actuator Deployment carries as plain env config). Here it scopes the app's
  // READ-ONLY view of the allocation ledger (story.5039): `accountWalletScope(<this>)` is the
  // wallet_scope the actuator's receipts are keyed on, so the deploy-state/env-verb surfaces
  // can enumerate live paid leases without holding any wallet credential. Optional: unset →
  // lease read capability absent (routes degrade to "leases unwired").
  AKASH_ACTUATOR_ACCOUNT_ID: optionalString,
  // NOTE: AKASH_ACTUATOR_CONSOLE_API_KEY is deliberately ABSENT from this schema (story.5016
  // secret-boundary amendment 2). It is the operator sponsor wallet's Console credential and it
  // now lives at cogni/<env>/akash-tx-actuator/*, projected ONLY into the private actuator pod
  // by its own ExternalSecret. serverEnv() is the PUBLIC operator app's env contract — declaring
  // the key here would invite a future wiring that reads a wallet the app must never hold.
  // The actuator reads it as a file in @bootstrap/akash-tx-actuator, not through serverEnv.
  // Comma-separated Akash provider addresses the adapter prefers: it holds the bid window for
  // these before falling back to the cheapest stranger. Preference only; since task.5428 no
  // substrate firewall row depends on the provider.
  AKASH_PREFERRED_PROVIDERS: optionalString,
  COMPUTE_BALANCE_QUERY_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5000),

  // EVM RPC - On-chain verification (Phase 3)
  // Required for production/preview/dev; not used in test mode (FakeEvmOnchainClient)
  EVM_RPC_URL: optionalUrl,

  // Langfuse (AI observability) - Optional
  // Only required when Langfuse tracing is enabled
  LANGFUSE_PUBLIC_KEY: optionalString,
  LANGFUSE_SECRET_KEY: optionalString,
  LANGFUSE_BASE_URL: optionalUrl,

  // AI Telemetry - Router policy version for reproducibility
  // Per AI_SETUP_SPEC.md: semver or git SHA identifying model routing policy
  ROUTER_POLICY_VERSION: z.string().default("1.0.0"),

  // LangGraph Dev Server - Optional
  // When set, graph execution uses langgraph dev server instead of in-process
  // Per LANGGRAPH_SERVER.md MVP: default port 2024 for langgraph dev
  LANGGRAPH_DEV_URL: z.string().url().optional(),

  // Doltgres (Knowledge Data Plane) - Optional
  // Per knowledge-data-plane spec: versioned knowledge store.
  DOLTGRES_URL: optionalUrl,

  // Tavily Web Search - Optional
  // Required for research graph web search capability
  TAVILY_API_KEY: optionalString,

  // Market Provider: Kalshi - Optional
  // Required for Kalshi market data in poly-brain. Polymarket works without credentials.
  KALSHI_API_KEY: optionalString,
  KALSHI_API_SECRET: optionalString,

  // Redis (stream plane — ephemeral only)
  // Per unified-graph-launch spec: REDIS_IS_STREAM_PLANE
  // Default: localhost for host-mode dev; docker-compose overrides to redis://redis:6379
  REDIS_URL: z.string().url().default("redis://localhost:6379"),

  // Temporal (Schedule orchestration) - Required
  // Per SCHEDULER_SPEC.md: Temporal is required infrastructure, no fallback
  // Start Temporal with: pnpm dev:infra
  TEMPORAL_ADDRESS: z.string().min(1), // e.g., "localhost:7233" or "temporal:7233"
  TEMPORAL_NAMESPACE: z.string().min(1), // e.g., "cogni-test" or "cogni-production"
  TEMPORAL_TASK_QUEUE: z.string().default("scheduler-tasks"),

  // Scheduler-worker health check URL
  // Used by /readyz to verify scheduler-worker is ready before stack tests
  // Default: http://scheduler-worker:9000 (Docker network)
  // Override: http://localhost:9001 for test:stack:dev (app on host)
  SCHEDULER_WORKER_HEALTH_URL: z
    .string()
    .url()
    .default("http://scheduler-worker:9000"),

  // Repo access (in-process ripgrep) — required, no default
  // Must be explicitly set in every environment (.env.local, CI, compose)
  // to prevent green-CI / broken-prod blind spots from silent cwd() fallback
  COGNI_REPO_PATH: optionalString,
  // SHA override for mounts without .git (e.g., git-sync worktree)
  COGNI_REPO_SHA: optionalString,
  // owner/repo of this node's repository: only a pull request there is a code deliverable of a work item (task.0122).
  // Optional: one or more comma-separated owner/repo; when set, only a pull request of those repositories is a code
  // deliverable. Unset, the gate accepts a PR of any
  // github.com repository and the container logs `adapter.work_items.pr_repo_unpinned` once at boot. No default.
  WORK_ITEMS_PR_REPO: optionalString,

  // TigerBeetle (Financial Ledger) - Optional
  // Required only when double-entry ledger is enabled.
  // Per financial-ledger-spec: address of TigerBeetle cluster.
  TIGERBEETLE_ADDRESS: optionalString,

  // Privy (Operator Wallet) - Optional
  // Required only when operator wallet features are enabled.
  // Per https://node-template.cognidao.org/knowledge/operator-wallet-custody-boundary: KEY_NEVER_IN_APP — Privy HSM holds signing keys.
  PRIVY_APP_ID: optionalString,
  PRIVY_APP_SECRET: optionalString,
  PRIVY_SIGNING_KEY: optionalString,

  // Operator wallet top-up cap (USD)
  // Per https://node-template.cognidao.org/knowledge/operator-wallet-custody-boundary: MAX_TOPUP_CAP — per-tx ceiling for OpenRouter top-ups.
  OPERATOR_MAX_TOPUP_USD: z.coerce.number().positive().default(500),

  // OpenRouter API key — optional. Provider funding disabled when not set.
  OPENROUTER_API_KEY: optionalString,

  // OpenRouter crypto payment fee (0–1, default 0.05 = 5%)
  // Per web3-openrouter-payments spec: Coinbase Commerce protocol fee.
  OPENROUTER_CRYPTO_FEE: z.coerce.number().min(0).max(1).default(0.05),

  // BYO-AI: AEAD encryption key for connections table (hex-encoded 32 bytes)
  // Optional — BYO-AI features disabled when not set.
  CONNECTIONS_ENCRYPTION_KEY: optionalString,

  // OpenFGA authorization — optional until the RBAC store is deployed.
  OPENFGA_API_URL: optionalUrl,
  OPENFGA_STORE_ID: optionalString,
  OPENFGA_AUTHORIZATION_MODEL_ID: optionalString,
  OPENFGA_API_TOKEN: optionalString,
  // Per-attempt client deadline (checks + each write attempt). OpenFGA's p99 target
  // is ≤50ms, so 1500ms is a generous safety net, not a tuning knob.
  OPENFGA_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
  // Retries for idempotent writes (approve/deny/revoke) on a transient failure —
  // masks a single cold-path latency spike instead of surfacing a user-facing 503.
  // Bounded (0–5): 0 disables retry; the ceiling caps worst-case write latency
  // (retries × OPENFGA_TIMEOUT_MS + backoff) so a fat-fingered value can't hang requests.
  OPENFGA_WRITE_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),

  // OpenBao node-secrets writer — the operator pod's OWN in-cluster identity for
  // node self-serve secret writes (design.node-self-serve-secrets §Phase 1.B).
  // Optional: the secrets plane returns 503 until the writer role is provisioned
  // (candidate-a first). ADDR + SA_TOKEN_PATH default to the in-cluster wiring.
  OPENBAO_ADDR: z.string().url().default("http://openbao.openbao.svc:8200"),
  OPENBAO_NODE_SECRETS_WRITER_ROLE: optionalString,
  OPENBAO_SA_TOKEN_PATH: z.string().default("/var/run/secrets/openbao/token"),

  // PostHog product analytics — required
  // See https://node-template.cognidao.org/knowledge/configure-posthog for setup
  // PostHog Cloud free tier: 1M events/month at https://us.i.posthog.com
  POSTHOG_API_KEY: optionalString,
  POSTHOG_HOST: optionalUrl,
  POSTHOG_PROJECT_ID: optionalString,

  // Fleet identity attestations (task.5024): operator-only base64 Ed25519 seed.
  // Optional in schema for build/local; issuance 503s when unset. APP_BASE_URL
  // is the configured canonical issuer.
  IDENTITY_ATTESTATION_PRIVATE_KEY: optionalString,

  // git-review signs per-call assertions to linked nodes (task.5448): operator-only Ed25519
  // seed, 64 hex characters. Separate from the attestation key. A review of another node is
  // refused with a typed 503 when unset; the operator's own reviews never read it.
  GIT_REVIEW_SIGNING_SEED: optionalString,

  // merge-gate signs per-call assertions (`sub: "merge-gate"`, `scope: "work_item:read"`)
  // to linked nodes for work-item readiness checks and enrollment. Optional: falls back to
  // GIT_REVIEW_SIGNING_SEED so candidate-a works immediately with the deployed JWKS key.
  MERGE_GATE_SIGNING_SEED: optionalString,

  // Dedicated HMAC root of every workload identity token (task.5539), 32 bytes hex. Operator-only. Never derived from
  // METRICS_TOKEN or a signing seed. Unset: the selection route answers 503 and the sequencer injects no token.
  WORKLOAD_IDENTITY_ROOT: optionalString,

  // GitHub OAuth client used by the identity broker to AUTHENTICATE a GitHub
  // account for a relying node. One credential pair PER ENVIRONMENT — never per
  // node (a node fleet cannot be served by GitHub's callback-URL cardinality, and
  // distributing the secret to every node makes one node compromise fleet-wide).
  // Falls back to the sign-in OAuth app when a dedicated broker app is not
  // registered; the only requirement is that the broker callback path is covered
  // by the app's registered callback URL.
  GH_IDENTITY_OAUTH_CLIENT_ID: optionalString,
  GH_IDENTITY_OAUTH_CLIENT_SECRET: optionalString,
  GH_OAUTH_CLIENT_ID: optionalString,
  GH_OAUTH_CLIENT_SECRET: optionalString,
});

type ServerEnv = z.infer<typeof serverSchema> & {
  /** Validated repo root path (resolved from COGNI_REPO_PATH) */
  COGNI_REPO_ROOT: string | undefined;
  isDev: boolean;
  isTest: boolean;
  isProd: boolean;
  isTestMode: boolean;
};

let ENV: ServerEnv | null = null;

export function serverEnv(): ServerEnv {
  if (ENV === null) {
    try {
      const parsed = serverSchema.parse(process.env);
      const isDev = parsed.NODE_ENV === "development";
      const isTest = parsed.NODE_ENV === "test";
      const isProd = parsed.NODE_ENV === "production";
      const isTestMode = parsed.APP_ENV === "test";

      // Cross-field invariants (beyond Zod schema)
      // Per DATABASE_RLS_SPEC.md design decision 7: enforce role separation at boot
      assertEnvInvariants(parsed);
      assertOpenFgaEnv(parsed);

      // Per DATABASE_RLS_SPEC.md §SSL_REQUIRED_NON_LOCAL: reject non-localhost
      // PostgreSQL URLs without sslmode= to prevent credential sniffing.
      if (parsed.DATABASE_URL.startsWith("postgresql://")) {
        try {
          const dbUrl = new URL(parsed.DATABASE_URL);
          const host = dbUrl.hostname;
          const isLocal = host === "localhost" || host === "127.0.0.1";
          if (!isLocal && !dbUrl.searchParams.has("sslmode")) {
            throw new Error(
              `DATABASE_URL points to non-localhost host "${host}" but is missing sslmode= parameter. ` +
                "Add ?sslmode=require (or stricter) for production safety."
            );
          }
        } catch (e) {
          // URL parse failure on non-standard schemes (e.g., sqlite://) is fine
          if (e instanceof Error && e.message.includes("sslmode")) throw e;
        }
      }

      // Per DATABASE_RLS_SPEC.md §SSL_REQUIRED_NON_LOCAL: enforce sslmode on DATABASE_SERVICE_URL too.
      if (parsed.DATABASE_SERVICE_URL?.startsWith("postgresql://")) {
        try {
          const svcUrl = new URL(parsed.DATABASE_SERVICE_URL);
          const host = svcUrl.hostname;
          const isLocal = host === "localhost" || host === "127.0.0.1";
          if (!isLocal && !svcUrl.searchParams.has("sslmode")) {
            throw new Error(
              `DATABASE_SERVICE_URL points to non-localhost host "${host}" but is missing sslmode= parameter. ` +
                "Add ?sslmode=require (or stricter) for production safety."
            );
          }
        } catch (e) {
          if (e instanceof Error && e.message.includes("sslmode")) throw e;
        }
      }

      // Resolve COGNI_REPO_ROOT from optional COGNI_REPO_PATH.
      // When unset, repo tools are disabled — no crash, no fallback.
      let COGNI_REPO_ROOT: string | undefined;
      if (parsed.COGNI_REPO_PATH) {
        COGNI_REPO_ROOT = parsed.COGNI_REPO_PATH;
        if (!existsSync(COGNI_REPO_ROOT)) {
          throw new Error(`COGNI_REPO_ROOT does not exist: ${COGNI_REPO_ROOT}`);
        }
        if (
          !existsSync(join(COGNI_REPO_ROOT, "package.json")) &&
          !existsSync(join(COGNI_REPO_ROOT, ".cogni", "repo-spec.yaml")) &&
          !existsSync(join(COGNI_REPO_ROOT, ".git"))
        ) {
          throw new Error(
            `COGNI_REPO_ROOT missing package.json, .cogni/repo-spec.yaml, and .git: ${COGNI_REPO_ROOT}`
          );
        }
      }

      ENV = {
        ...parsed,
        COGNI_REPO_ROOT,
        isDev,
        isTest,
        isProd,
        isTestMode,
      };
    } catch (error) {
      if (error instanceof ZodError) {
        const missing = new Set<string>();
        const invalid = new Set<string>();

        for (const issue of error.issues) {
          const key = issue.path[0]?.toString();
          if (!key) continue;

          /*
           * Treat all invalid_type as missing (avoids any casting)
           */
          if (issue.code === "invalid_type") {
            missing.add(key);
          } else {
            invalid.add(key);
          }
        }

        const meta: EnvValidationMeta = {
          code: "INVALID_ENV",
          missing: [...missing],
          invalid: [...invalid],
        };

        throw new EnvValidationError(meta);
      }

      throw error;
    }
  }
  return ENV;
}

export type { ServerEnv };
