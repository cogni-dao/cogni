// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/node-app-env`
 * Purpose: The runtime env a node APP workload receives from the node-deploy sequencer — the SAME env
 *   the retired Crossplane lane rendered for the `cogni-node-app-v1` service
 *   (`infra/crossplane/xcomputeworkload/composition.yaml` at `37fbd413f1^`, the `$isApp` blocks;
 *   deleted by task.5411), with OpenBao as the
 *   custodian of every secret value (task.5405, story.5127).
 * Scope: Pure. The caller reads the node's bucket (`NodeRuntimeSecretsPort`) and the catalog row; this
 *   module only decides WHICH keys become env and WHAT each non-secret value is.
 * Invariants:
 *   - COMPOSITION_PARITY: the key set, the values and the precedence match the composition, in this
 *     order (later wins): HOST/HOSTNAME/PORT, APP_ENV, DEPLOY_ENVIRONMENT, COGNI_REPO_SHA, substrate
 *     topology (only with a substrate host), secrets, COGNI_NODE_ID, database pool maxes, Loki push
 *     (opt-in), the derived METRICS_TOKEN (bug.5641, opt-in) with the node's own-series metrics read credentials
 *     PROMETHEUS_QUERY_URL/READ_USERNAME/READ_PASSWORD (story.5169, opt-in), then the identity block (NODE_NAME, COGNI_REPO_PATH, AUTH_TRUST_HOST, NEXTAUTH_URL,
 *     APP_BASE_URL, optional APP_ALIAS_HOSTS) which wins over everything above, then the node's route bindings.
 *     `APP_ALIAS_HOSTS` is emitted only when `aliasHosts` is non-empty and stays reserved for apps unless the node
 *     binds it to its route's `aliasHosts` output. `node-app-env.test.ts` pins this key by key.
 *   - ROUTE_BINDINGS (task.5560): a node binds its route's `host` / `aliasHosts` output to its own env name
 *     (`${resources.<route>.host|aliasHosts}` -> `routeBindings`). The value comes from the SAME `publicHost` and
 *     `aliasHosts` the payer routes (CD2). An empty `aliasHosts` output omits the key. A bucket value for a bound
 *     key is dropped first. `routeBindingRefusal` is the ONE rule for which keys a route binding may target; the
 *     declaration check and this function both apply it.
 *   - MIGRATION_DSN (task.5408): DATABASE_MIGRATION_URL is read from the bucket for every node app, unless
 *     its DATABASE_URL is bound to its own state lease; then the binding supplies it (bindings.ts
 *     OWN_STATE_MIGRATES_ITSELF). The start wrapper migrates with it and unsets it.
 *   - DECLARED_KEYS_ONLY: the secrets injected are EXACTLY the release's declared key list
 *     (`NodeWorkloadSpec.secretKeys` = the profile keys + the node's catalog entries naming the app, computed at
 *     lowering from its repo-spec at the source sha). A key that is merely present in the node's bucket
 *     (fleet-inherited `GH_WEBHOOK_SECRET`, `POSTHOG_API_KEY`, `TAVILY_API_KEY`, ...) is never delivered.
 *     Operator/fleet credentials on `OFF_CLUSTER_WORKLOAD_DENIED_KEYS` are refused even if declared.
 *   - DECLARED_KEYS_FAIL_CLOSED: every declared key must be present and non-empty, else this throws and
 *     the caller deploys NOTHING (never a half env), exactly like the composition's fail-closed
 *     placeholders. A key the node binds to a state workload (CD2: the declared binding overrides) is not
 *     required from the bucket.
 *   - LITELLM_KEY_RENAME: the node-scoped `LITELLM_VIRTUAL_KEY` is delivered as `LITELLM_MASTER_KEY`
 *     and is NOT also passed under its own name (byte-identical to the composition). The fleet master
 *     key is on the denylist and can never arrive through the bucket.
 *   - NO_NODE_NAMES: nothing here names a node.
 *   - ONE_SUBSTRATE_BINDING (task.5432, CD2): the substrate block and the Doltgres endpoint come from
 *     `nodeAppSubstrateBinding`, the same output the sequencer gives the mesh grant and the companion
 *     listeners. Ports come only from `substrate-ports.ts`; this file spells no port.
 *   - MESH_ENV (task.5432): on a `mesh` attempt the substrate block (Temporal, Redis, the AI gateway and
 *     the scheduler-worker health URL) names `cogni-substrate` with registry ports, and every injected
 *     port is in the attempt's grant. The key set equals the egress key set: no mesh identifier or
 *     credential reaches the app.
 *   - DOLTGRES_ON_THE_VM (task.5432 review B2): on a `mesh` attempt a bucket `DOLTGRES_URL` is rebound to
 *     `cogni-substrate` and the registry Doltgres port ONLY when its host is the lane's substrate (env VM)
 *     host: its name or one of `substrateAddresses` (bindings.ts SHARED_VM_MATCH). Any other host, or a
 *     DSN that cannot be parsed, is refused before the paid create: its credential is never redirected.
 *   - SHARED_POSTGRES_ONLY (task.5432): on a `mesh` attempt a bucket `DATABASE_URL`, `DATABASE_SERVICE_URL`
 *     or `DATABASE_MIGRATION_URL` is rebound to the binding's host and the registry Postgres port ONLY
 *     when its host is the lane's substrate (env VM) host. A dedicated cell (such as Poly production's)
 *     is left untouched. Postgres is granted only when such a rebind happens. All present keys must agree
 *     (node-database-contract): some on the VM and some not is refused. An unparseable DSN, or one whose
 *     query sets `host`, `hostaddr` or `port`, is refused. The bucket names the VM by address today, so a
 *     mesh attempt needs `substrateAddresses`: with none, Doltgres is refused and nothing is paid.
 *   - EGRESS_UNCHANGED: an absent transport is `egress`, byte for byte the composition env above.
 *   - CANDIDATE_DATA_FOLLOWS_BUILD (story.5036, design hub `candidate-data-follows-build` v12, points 4 and 9):
 *     EXPLICIT_ONLY. No binding sets `MIGRATION_DIVERGENCE`, so every lane keeps the migrator's `refuse` default
 *     and a divergent build refuses while the previous build keeps serving. Only a release that carries an
 *     explicit reset request (`resetRequestId`, the release's own id) on candidate-a carries
 *     `MIGRATION_RESET_REQUEST_ID`. Both keys are runtime-owned (`runtimeOwnedEnvKeys`, so a node can neither
 *     declare nor bucket-override them). The request id is never set for a story.5159 test env (it shares the
 *     slot's database) or for preview or production, whatever the input says (CD6).
 * Side-effects: none
 * Links: infra/crossplane/xcomputeworkload/composition.yaml@37fbd413f1^ (deleted), packages/repo-spec/src/node-app-deployment.ts,
 *   shared/secrets/node-secrets-reserved.data.ts, task.5405
 * @internal
 */

import {
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
  EXCLUSIVE_OWNED_KEYS,
  resolveRuntimeProfileSecretRefs,
} from "@cogni/repo-spec";

export { EXCLUSIVE_OWNED_KEYS };

import { TEST_ENV_MARKER_ENV } from "@/ports";
import { isOffClusterWorkloadSecretKey } from "@/shared/secrets/node-secrets-reserved.data";

import {
  DsnShapeError,
  isSubstrateVmHost,
  parsePostgresDsn,
  rebindDsnEndpoint,
  resolveSubstrateBinding,
  type SubstrateBinding,
  type SubstrateTransport,
} from "./bindings";
import { NODE_METRICS_READ_PREFIX } from "./lease-metrics-read";
import { SUBSTRATE_PORTS, type SubstrateType } from "./substrate-ports";
import { workloadSelectionUrl } from "./workload-identity";

/** Database pool maxes from the node's catalog `database.<env>.runtimePoolLimits` (public policy). */
export interface NodeAppPoolLimits {
  readonly app: number;
  readonly service: number;
  readonly read: number;
  readonly replicaCount: number;
}

/** The three opt-in Loki lease-push credentials (composition `$logPush`). */
export interface NodeAppLokiPush {
  readonly url: string;
  readonly user: string;
  readonly password: string;
}

export interface NodeAppWorkloadSelection {
  readonly attemptId: string;
  readonly token: string;
  readonly domain: string;
}

/** One `routeBindings` entry of a node app release (task.5560). */
export interface NodeAppRouteBinding {
  readonly env: string;
  readonly output: "host" | "aliasHosts";
}

export interface NodeAppEnvInput {
  /** Deployment environment (`candidate-a` | `preview` | `production`). */
  readonly env: string;
  /** The node's slug (`NODE_NAME`). */
  readonly slug: string;
  readonly nodeId: string;
  /** The release's source sha (`COGNI_REPO_SHA`). */
  readonly sourceSha: string;
  /** Public host of the app (no scheme). */
  readonly publicHost: string;
  /**
   * Env-derived secondary alias hosts declared on the primary app workload (`expose.http.aliasHosts`).
   * Emitted as comma-separated `APP_ALIAS_HOSTS` only when non-empty, so single-host apps stay byte-identical.
   */
  readonly aliasHosts?: readonly string[] | undefined;
  /**
   * The release's route bindings (`NodeWorkloadSpec.routeBindings`, task.5560): env name -> `host` (`publicHost`)
   * or `aliasHosts` (`aliasHosts` comma-joined; omitted when empty). Absent = none.
   */
  readonly routeBindings?: readonly NodeAppRouteBinding[] | undefined;
  /** Trusted public operator issuer host for this workload lane. */
  readonly operatorDomain: string;
  /** The container port. */
  readonly port: number;
  /**
   * The environment VM's published DNS alias (`vm_host_for_env`, e.g. `cogni.vm.cognidao.org`). Absent
   * omits the whole substrate block, exactly like the composition's absent `runtime.substrateHost`.
   */
  readonly substrateHost?: string | undefined;
  /**
   * How THIS attempt reaches the shared services (the sequencer decides per attempt, hard requirement 18).
   * Absent = `egress` (today's env, byte for byte). `mesh` binds them through the `cogni-substrate`
   * companion and needs no `substrateHost`.
   */
  readonly transport?: SubstrateTransport | undefined;
  /** The resolved addresses of `substrateHost` (read once per pass by the sequencer). See SHARED_POSTGRES_ONLY. */
  readonly substrateAddresses?: readonly string[] | undefined;
  readonly databasePoolLimits?: NodeAppPoolLimits | undefined;
  readonly lokiPush?: NodeAppLokiPush | undefined;
  /**
   * The per-lane scrape token the operator derives (`deriveLeaseMetricsToken`, bug.5641), delivered as
   * `METRICS_TOKEN`. Absent = the lease gets no token (the app answers `/api/metrics` with 500 until a release
   * made with one). It wins over every bucket value.
   */
  readonly metricsToken?: string | undefined;
  /**
   * The public host of the operator that RELEASED this lane and holds the root `metricsToken` derives from
   * (story.5169). With `metricsToken` it projects the node's metrics READ credentials, so the node queries its own
   * series through that operator. It is the sequencer's own issuer, NOT `operatorDomain`: a candidate-a lane the
   * production sequencer releases carries the test operator's `DOMAIN`, an operator with a different root.
   */
  readonly metricsReadDomain?: string | undefined;
  /**
   * Edge-selection identity of ONE attempt of an opted-in app (task.5539, `cogni.dev/selection`). The sequencer
   * passes it from `doCreate` only: a pre-attempt probe, a worker and an app that did not opt in get none of the
   * three keys. `domain` is the issuing sequencer's own operator host (the one holding the root and the attempt
   * store), NOT `operatorDomain`; `token` is `mintWorkloadToken(root, ...)`.
   */
  readonly workloadSelection?: NodeAppWorkloadSelection | undefined;
  /**
   * The release's declared secret KEY names (`NodeWorkloadSpec.secretKeys`); absent = the profile keys
   * only. Only these keys are ever injected.
   */
  readonly secretKeys?: readonly string[] | undefined;
  /** The values read for those keys. Filtered to the declared set here; never trusted. */
  readonly secrets: Readonly<Record<string, string>>;
  /** Env names a declared state binding supplies (CD2); not required from the bucket. */
  readonly boundEnvNames?: readonly string[] | undefined;
  /**
   * The id of the release that carries an explicit database reset request (`spec.resetRequested`); the
   * migrator resets once per distinct id. Delivered as `MIGRATION_RESET_REQUEST_ID` on candidate-a ONLY;
   * ignored for any other env.
   */
  readonly resetRequestId?: string | undefined;
  /**
   * This binding is a story.5159 TEST ENV (`te<6 letters>`). It shares the node's candidate database with the
   * `app` lane, so it never carries a reset binding (neither key): it keeps the migrator default, and a test env
   * at a PR sha can never wipe the slot's database.
   */
  readonly testEnv?: boolean | undefined;
  /**
   * Monotonic per-workload fencing epoch (task.5519) for an `exclusive: true` attempt, injected only
   * from `doCreate`. Absent for `exclusive: false` workloads and pre-attempt `resolveEnv` checks.
   */
  readonly exclusiveEpoch?: number | undefined;
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const BIND_HOST = "0.0.0.0";
const LITELLM_VIRTUAL_KEY = "LITELLM_VIRTUAL_KEY";
const LITELLM_MASTER_KEY = "LITELLM_MASTER_KEY";

/**
 * The node's isolated migration DSN (`migration_<node>`), read from its own OpenBao bucket
 * `<env>/<slug>-database-migration` (task.5408). The start wrapper uses it to migrate before the app
 * starts, then unsets it (`database-ca-command.ts` GREEN_MIGRATES_ITSELF).
 */
export const NODE_APP_MIGRATION_KEY = "DATABASE_MIGRATION_URL";

const APP_PROFILE_KEYS: ReadonlySet<string> = new Set(
  COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS
);

/**
 * WORKER_SECRET_KEY (bug.5670): the ONE predicate for which catalog keys a worker or a private companion
 * may hold. A key is refused when it is on `OFF_CLUSTER_WORKLOAD_DENIED_KEYS`, is a `cogni-node-app-v1`
 * profile key, or is the migration DSN: the operator mints or binds each of those for the app. The rule
 * is provenance, not a name pattern, so a node-owned custody or wallet key its own catalog names still
 * passes. Declaration calls it for a separate worker and for each companion; `workerEnv` calls it again at
 * send time, because a release row frozen before the rule carries the old key list. It is what makes the
 * sequencer's `databaseBinding: "none"` true by construction.
 */
export function isWorkerSecretKey(key: string): boolean {
  return (
    isOffClusterWorkloadSecretKey(key) &&
    !APP_PROFILE_KEYS.has(key) &&
    key !== NODE_APP_MIGRATION_KEY
  );
}

/**
 * The secret keys an app must receive: the declared set (profile keys when none is declared), plus the
 * migration DSN, minus those a declared state binding supplies. A node app whose DATABASE_URL is bound to
 * a state workload gets no migration DSN (the bucket's DSN names another database). Contract order,
 * deduped.
 */
export function nodeAppSecretKeys(
  declared: readonly string[] | undefined,
  boundEnvNames: readonly string[] = []
): readonly string[] {
  const bound = new Set(boundEnvNames);
  const keys = declared
    ? declared
    : resolveRuntimeProfileSecretRefs({
        runtimeProfile: "cogni-node-app-v1",
      }).map((r) => r.key);
  const migration = bound.has("DATABASE_URL") ? [] : [NODE_APP_MIGRATION_KEY];
  return [...new Set([...keys, ...migration])].filter((k) => !bound.has(k));
}

/** The injectable part of the declared keys: valid env names that are not operator/fleet credentials. */
export function injectableSecrets(
  keys: readonly string[],
  values: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = values[key];
    if (typeof value !== "string" || value.length === 0) continue;
    if (!ENV_NAME.test(key) || !isOffClusterWorkloadSecretKey(key)) continue;
    out[key] = value;
  }
  return out;
}

// Field definitions own both emitted values and the admission namespace. Optional runtime
// blocks still own their destinations when a different environment does not supply the block.
type RuntimeIdentity = Pick<WorkerEnvInput, "env" | "sourceSha" | "port">;
const COMMON_FIELDS = {
  HOST: () => BIND_HOST,
  PORT: (i: RuntimeIdentity) => String(i.port),
  DEPLOY_ENVIRONMENT: (i: RuntimeIdentity) => i.env,
  COGNI_REPO_SHA: (i: RuntimeIdentity) => i.sourceSha,
};
const APP_BASE_FIELDS = {
  HOSTNAME: () => BIND_HOST,
  APP_ENV: () => "production",
};
type SubstrateFieldInput = { host: string; env: string };
const SUBSTRATE_FIELDS = {
  TEMPORAL_ADDRESS: (i: SubstrateFieldInput) =>
    `${i.host}:${SUBSTRATE_PORTS.temporal}`,
  TEMPORAL_NAMESPACE: (i: SubstrateFieldInput) => `cogni-${i.env}`,
  TEMPORAL_TASK_QUEUE: () => "scheduler-tasks",
  REDIS_URL: (i: SubstrateFieldInput) =>
    `redis://${i.host}:${SUBSTRATE_PORTS.redis}`,
  LITELLM_BASE_URL: (i: SubstrateFieldInput) =>
    `http://${i.host}:${SUBSTRATE_PORTS["ai-gateway"]}`,
  SCHEDULER_WORKER_HEALTH_URL: (i: SubstrateFieldInput) =>
    `http://${i.host}:${SUBSTRATE_PORTS["scheduler-worker-health"]}`,
};
const DOLTGRES_URL = "DOLTGRES_URL";
/** Postgres DSN keys that may name the shared env VM Postgres. */
const SHARED_POSTGRES_DSN_KEYS = [
  "DATABASE_URL",
  "DATABASE_SERVICE_URL",
  "DATABASE_MIGRATION_URL",
] as const;
const POOL_FIELDS = {
  DB_POOL_MAX: (i: NodeAppPoolLimits) => String(i.app),
  DB_SERVICE_POOL_MAX: (i: NodeAppPoolLimits) => String(i.service),
  DB_READ_POOL_MAX: (i: NodeAppPoolLimits) => String(i.read),
};
const LOKI_FIELDS = {
  LOKI_PUSH_URL: (i: NodeAppLokiPush) => i.url,
  LOKI_PUSH_USER: (i: NodeAppLokiPush) => i.user,
  LOKI_PUSH_PASSWORD: (i: NodeAppLokiPush) => i.password,
  LOKI_PUSH_SOURCE: () => "lease",
};
/** The operator-derived scrape credential (bug.5641). The key stays reserved: no node declares or sets it. */
const METRICS_FIELDS = {
  METRICS_TOKEN: (token: string) => token,
};
interface NodeAppMetricsRead {
  readonly domain: string;
  readonly nodeId: string;
  readonly token: string;
}
/**
 * The node's own-series metrics READ credentials (story.5169): the `MimirMetricsAdapter` env, pointed at the releasing
 * operator's node-scoped proxy with the same per-lane token (basic auth: node UUID and token). Reserved like the token.
 */
const METRICS_READ_FIELDS = {
  PROMETHEUS_QUERY_URL: (i: NodeAppMetricsRead) =>
    `https://${i.domain}${NODE_METRICS_READ_PREFIX}`,
  PROMETHEUS_READ_USERNAME: (i: NodeAppMetricsRead) => i.nodeId,
  PROMETHEUS_READ_PASSWORD: (i: NodeAppMetricsRead) => i.token,
};
/** The operator-minted identity of an opted-in attempt (task.5539). Reserved: no node declares or sets these keys. */
const SELECTION_FIELDS = {
  COGNI_WORKLOAD_TOKEN: (i: NodeAppWorkloadSelection) => i.token,
  COGNI_ATTEMPT_ID: (i: NodeAppWorkloadSelection) => i.attemptId,
  COGNI_SELECTION_URL: (i: NodeAppWorkloadSelection) =>
    workloadSelectionUrl(i.domain),
};
const APP_IDENTITY_FIELDS = {
  DOMAIN: (i: NodeAppEnvInput) => i.operatorDomain,
  COGNI_NODE_ID: (i: NodeAppEnvInput) => i.nodeId,
  NODE_NAME: (i: NodeAppEnvInput) => i.slug,
  COGNI_REPO_PATH: () => "/app",
  AUTH_TRUST_HOST: () => "true",
  NEXTAUTH_URL: (i: NodeAppEnvInput) => `https://${i.publicHost}`,
  APP_BASE_URL: (i: NodeAppEnvInput) => `https://${i.publicHost}`,
};
/**
 * Operator-owned env-derived alias hosts of a primary app workload (CD2). Reserved for apps: a node may name it only as
 * a route binding to its route's `aliasHosts` output (task.5560).
 */
export const APP_ALIAS_HOST_KEY = "APP_ALIAS_HOSTS";
const APP_ALIAS_FIELDS = {
  APP_ALIAS_HOSTS: (aliasHosts: readonly string[]) => aliasHosts.join(","),
};
const RELEASE_FIELDS = { RELEASE_SHA: (sourceSha: string) => sourceSha };
/** The one lane that resets (story.5036): the single-slot, disposable candidate database. */
const MIGRATION_RESET_ENV = "candidate-a";
/**
 * Migrator keys no node may declare or bucket-override, though no binding sets them (EXPLICIT_ONLY): a node
 * that could set `MIGRATION_DIVERGENCE` could turn automatic reset back on for itself.
 */
const MIGRATION_RESERVED_KEYS = [
  "MIGRATION_DIVERGENCE",
  "MIGRATION_RESET_ABANDON_ALLOCATIONS",
] as const;
const MIGRATION_REQUEST_FIELDS = {
  MIGRATION_RESET_REQUEST_ID: (requestId: string) => requestId,
};
/** Every migrator key the operator owns; a state binding may not name one either (sequencer). */
export const MIGRATION_OWNED_KEYS: ReadonlySet<string> = new Set([
  ...MIGRATION_RESERVED_KEYS,
  ...Object.keys(MIGRATION_REQUEST_FIELDS),
]);

/**
 * Operator-injected exclusive-handover env for one attempt of an `exclusive: true` workload
 * (task.5519). Returns an empty map when `exclusiveEpoch` is undefined.
 */
export function exclusiveRuntimeEnv(
  exclusiveEpoch: number | undefined
): Record<string, string> {
  if (exclusiveEpoch === undefined) return {};
  if (!Number.isInteger(exclusiveEpoch) || exclusiveEpoch <= 0) {
    throw new Error("exclusiveEpoch must be a positive integer");
  }
  return {
    COGNI_EXCLUSIVE_MODE: "true",
    COGNI_EXCLUSIVE_EPOCH: String(exclusiveEpoch),
  };
}

function fieldValues<T>(
  fields: Readonly<Record<string, (input: T) => string>>,
  input: T
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, value(input)])
  );
}

const appSecretDestination = (key: string): string =>
  key === LITELLM_VIRTUAL_KEY ? LITELLM_MASTER_KEY : key;

/** Sequencer-owned release identity has the same owner as the rest of the runtime namespace. */
export function releaseIdentityEnv(sourceSha: string): Record<string, string> {
  return fieldValues(RELEASE_FIELDS, sourceSha);
}

/**
 * Keys the operator writes into a test env's declared env (story.5159). `COGNI_TEST_ENV_LABEL` is
 * `test-env.ts` TEST_ENV_LABEL_ENV (spelled here to avoid an import cycle; a test pins the two equal).
 */
const TEST_ENV_OWNED_KEYS: readonly string[] = [
  TEST_ENV_MARKER_ENV,
  "COGNI_TEST_ENV_LABEL",
];

/**
 * ROUTE_BINDINGS (task.5560): why a node app's route binding may not target `binding.env`, or undefined when it may.
 * Refused: every runtime-owned key (`runtimeOwnedEnvKeys("app", secretKeys)`: identity, migrator, exclusive, metrics,
 * selection, Loki, release and declared secret keys; absent keys = the profile keys), the test-env markers, and `APP_ALIAS_HOSTS` bound to anything
 * but `aliasHosts`. The message names the key only, never a value.
 */
export function routeBindingRefusal(
  binding: NodeAppRouteBinding,
  secretKeys: readonly string[] | undefined
): string | undefined {
  if (binding.env === APP_ALIAS_HOST_KEY)
    return binding.output === "aliasHosts"
      ? undefined
      : `${APP_ALIAS_HOST_KEY} may bind only \${resources.<route>.aliasHosts}`;
  if (
    runtimeOwnedEnvKeys("app", nodeAppSecretKeys(secretKeys)).has(
      binding.env
    ) ||
    TEST_ENV_OWNED_KEYS.includes(binding.env)
  )
    return `${binding.env} is operator-owned; a route binding may not target it`;
  return undefined;
}

/** Reject only keys the consumer's runtime can overwrite; keep ordinary declared-env precedence. */
export function runtimeOwnedEnvKeys(
  profile: "app" | "worker",
  secretKeys: readonly string[]
): ReadonlySet<string> {
  const fields =
    profile === "app"
      ? [
          COMMON_FIELDS,
          APP_BASE_FIELDS,
          SUBSTRATE_FIELDS,
          POOL_FIELDS,
          LOKI_FIELDS,
          METRICS_FIELDS,
          METRICS_READ_FIELDS,
          SELECTION_FIELDS,
          APP_IDENTITY_FIELDS,
          APP_ALIAS_FIELDS,
          RELEASE_FIELDS,
          MIGRATION_REQUEST_FIELDS,
        ]
      : [COMMON_FIELDS];
  return new Set([
    ...fields.flatMap(Object.keys),
    ...EXCLUSIVE_OWNED_KEYS,
    ...(profile === "app" ? MIGRATION_RESERVED_KEYS : []),
    ...(profile === "app"
      ? nodeAppSecretKeys(secretKeys).map(appSecretDestination)
      : secretKeys),
  ]);
}

/** The shared services the node app's substrate block names. */
const NODE_APP_SUBSTRATE_TYPES: readonly SubstrateType[] = [
  "temporal",
  "redis",
  "ai-gateway",
  "scheduler-worker-health",
];

export interface NodeAppSubstrateBindingInput {
  readonly transport?: SubstrateTransport | undefined;
  /** The env VM alias (`NODE_DEPLOY_SUBSTRATE_HOST[S]`). Used by `egress` only. */
  readonly substrateHost?: string | undefined;
  /**
   * The resolved IPv4/IPv6 addresses of `substrateHost`. A bucket Postgres DSN that names one of them is
   * on the shared VM. Absent or empty: only the name matches, so nothing is rebound (fail safe).
   */
  readonly substrateAddresses?: readonly string[] | undefined;
  readonly secretKeys?: readonly string[] | undefined;
  readonly boundEnvNames?: readonly string[] | undefined;
  /** The bucket values. Read only to find which DSNs name the lane VM; never copied into the binding. */
  readonly secrets?: Readonly<Record<string, string>> | undefined;
}

/** What a mesh attempt rebinds from the bucket. Empty for egress. */
interface MeshRebinds {
  readonly doltgres: boolean;
  readonly postgres: readonly string[];
}

const refuse = (why: string): never => {
  throw new Error(`node app env refused: ${why}`);
};

/** Is this bucket DSN on the lane VM? Refuses (throws) an unparseable or endpoint-overriding DSN. */
function onLaneVm(
  key: string,
  dsn: string,
  input: NodeAppSubstrateBindingInput
): boolean {
  let host: string;
  try {
    host = parsePostgresDsn(dsn).host;
  } catch (error) {
    if (error instanceof DsnShapeError)
      return refuse(`${key}: ${error.message}`);
    throw error;
  }
  return isSubstrateVmHost(host, input.substrateHost, input.substrateAddresses);
}

/**
 * DOLTGRES_ON_THE_VM + SHARED_POSTGRES_ONLY: decide which bucket DSNs a mesh attempt rebinds, or refuse.
 * The one decision both the grant (`nodeAppSubstrateBinding`) and the env (`nodeAppEnv`) read.
 */
function meshRebinds(input: NodeAppSubstrateBindingInput): MeshRebinds {
  if ((input.transport ?? "egress") !== "mesh")
    return { doltgres: false, postgres: [] };
  const keys = nodeAppSecretKeys(input.secretKeys, input.boundEnvNames);
  const injectable = injectableSecrets(keys, input.secrets ?? {});
  const doltgres = injectable[DOLTGRES_URL];
  if (doltgres !== undefined && !onLaneVm(DOLTGRES_URL, doltgres, input))
    refuse(
      "DOLTGRES_URL is not on the lane VM (name or substrateAddresses); its credential is not redirected"
    );
  const present = SHARED_POSTGRES_DSN_KEYS.filter(
    (k) => injectable[k] !== undefined
  );
  const onVm = present.filter((k) =>
    onLaneVm(k, injectable[k] as string, input)
  );
  if (onVm.length > 0 && onVm.length < present.length)
    refuse(
      `Postgres DSNs disagree on the endpoint: ${onVm.join(", ")} on the lane VM, ${present
        .filter((k) => !onVm.includes(k))
        .join(", ")} elsewhere`
    );
  return { doltgres: doltgres !== undefined, postgres: onVm };
}

/**
 * THE substrate binding of one node app attempt (task.5432, CD2). The sequencer passes the SAME input it
 * gives `nodeAppEnv`, INCLUDING `secrets` and `substrateAddresses`; `ports` is the attempt's mesh grant
 * (`NodeSubstrateGrant.ports`) and the `cogni-substrate` listener set, and `nodeAppEnv` derives its
 * substrate env from this same output. On mesh, Doltgres and Postgres are granted only when their bucket
 * DSN is rebound (it names the lane VM); a refusal throws here too, before anything is paid.
 */
export function nodeAppSubstrateBinding(
  input: NodeAppSubstrateBindingInput
): SubstrateBinding | undefined {
  const transport = input.transport ?? "egress";
  const keys = nodeAppSecretKeys(input.secretKeys, input.boundEnvNames);
  const rebinds = meshRebinds(input);
  const doltgres =
    transport === "mesh" ? rebinds.doltgres : keys.includes(DOLTGRES_URL);
  return resolveSubstrateBinding({
    transport,
    vmHost: input.substrateHost,
    types: [
      ...NODE_APP_SUBSTRATE_TYPES,
      ...(doltgres ? (["doltgres"] as const) : []),
      ...(rebinds.postgres.length > 0 ? (["postgres"] as const) : []),
    ],
  });
}

export function nodeAppEnv(input: NodeAppEnvInput): Record<string, string> {
  const keys = nodeAppSecretKeys(input.secretKeys, input.boundEnvNames);
  const refused = keys.filter((k) => !isOffClusterWorkloadSecretKey(k));
  if (refused.length > 0)
    throw new Error(
      `node app env refused: operator/fleet credentials may not be injected: ${refused.join(", ")}`
    );
  const injectable = injectableSecrets(keys, input.secrets);
  const missing = keys.filter((k) => injectable[k] === undefined);
  if (missing.length > 0)
    throw new Error(
      `node app env refused: required secret keys missing or not injectable: ${missing.join(", ")}`
    );
  if (input.databasePoolLimits && input.databasePoolLimits.replicaCount !== 1)
    throw new Error("database pools require exactly one app replica");

  const e = {
    ...fieldValues(COMMON_FIELDS, input),
    ...fieldValues(APP_BASE_FIELDS, input),
  };
  const binding = nodeAppSubstrateBinding(input);
  if (binding)
    Object.assign(
      e,
      fieldValues(SUBSTRATE_FIELDS, { host: binding.host, env: input.env })
    );
  for (const [key, value] of Object.entries(injectable))
    e[appSecretDestination(key)] = value;
  // DOLTGRES_ON_THE_VM + SHARED_POSTGRES_ONLY: the bucket keeps the credential; the binding owns the
  // endpoint of a DSN on the lane VM. A dedicated cell keeps its endpoint.
  if (binding?.transport === "mesh") {
    const rebinds = meshRebinds(input);
    const doltgres = injectable[DOLTGRES_URL];
    if (rebinds.doltgres && doltgres !== undefined)
      e[DOLTGRES_URL] = rebindDsnEndpoint(
        doltgres,
        binding.host,
        SUBSTRATE_PORTS.doltgres
      );
    for (const key of rebinds.postgres)
      e[key] = rebindDsnEndpoint(
        injectable[key] as string,
        binding.host,
        SUBSTRATE_PORTS.postgres
      );
  }
  // Platform identity and optional catalog/push outputs retain precedence over secrets.
  if (input.databasePoolLimits)
    Object.assign(e, fieldValues(POOL_FIELDS, input.databasePoolLimits));
  if (input.lokiPush)
    Object.assign(e, fieldValues(LOKI_FIELDS, input.lokiPush));
  if (input.metricsToken)
    Object.assign(e, fieldValues(METRICS_FIELDS, input.metricsToken));
  if (input.metricsToken && input.metricsReadDomain)
    Object.assign(
      e,
      fieldValues(METRICS_READ_FIELDS, {
        domain: input.metricsReadDomain,
        nodeId: input.nodeId,
        token: input.metricsToken,
      })
    );
  // task.5539: the identity keys are operator-owned. Strip a forged bucket value, then inject only for an attempt of
  // an opted-in app (the caller passes `workloadSelection` for no other).
  for (const key of Object.keys(SELECTION_FIELDS)) delete e[key];
  if (input.workloadSelection)
    Object.assign(e, fieldValues(SELECTION_FIELDS, input.workloadSelection));
  // CANDIDATE_DATA_FOLLOWS_BUILD (explicit-only): after the bucket, drop every migrator key a bucket may carry
  // (a declared secret named MIGRATION_DIVERGENCE would turn automatic reset back on; a forged request id would
  // wipe without a request). Then only a reset release on candidate-a carries its own request id.
  for (const key of MIGRATION_OWNED_KEYS) delete e[key];
  if (
    input.env === MIGRATION_RESET_ENV &&
    !input.testEnv &&
    input.resetRequestId
  )
    Object.assign(
      e,
      fieldValues(MIGRATION_REQUEST_FIELDS, input.resetRequestId)
    );
  // The operator issuer (sign-in origin binding, #3029) is platform identity: it wins over every key above.
  if (!input.operatorDomain)
    throw new Error("operator issuer domain is required");
  Object.assign(e, fieldValues(APP_IDENTITY_FIELDS, input));
  const routeBindings = input.routeBindings ?? [];
  const aliasHosts = input.aliasHosts ?? [];
  // Operator-owned alias hosts (CD2): strip any forged bucket value, then emit only when declared aliases exist.
  for (const key of Object.keys(APP_ALIAS_FIELDS)) delete e[key];
  /**
   * @deprecated task.5558 implicit `APP_ALIAS_HOSTS`, kept so a live release that does not yet bind
   * `${resources.<route>.aliasHosts}` keeps its aliases across a lease recycle. Remove in Track 4 once every node
   * binds the route output.
   */
  if (
    aliasHosts.length > 0 &&
    !routeBindings.some((b) => b.env === APP_ALIAS_HOST_KEY)
  )
    Object.assign(e, fieldValues(APP_ALIAS_FIELDS, aliasHosts));
  // ROUTE_BINDINGS (task.5560): the node's own names for its route outputs. Refuse an owned target (the declaration
  // check refused it first), drop any bucket value, then write the value from the same hosts the payer routes (CD2).
  const bound = new Set(input.boundEnvNames ?? []);
  const seen = new Set<string>();
  for (const b of routeBindings) {
    const refusal =
      routeBindingRefusal(b, input.secretKeys) ??
      (bound.has(b.env) || seen.has(b.env)
        ? `${b.env} is bound twice; a route binding needs its own env name`
        : undefined);
    if (refusal) throw new Error(`route binding refused: ${refusal}`);
    seen.add(b.env);
    delete e[b.env];
    const value = b.output === "host" ? input.publicHost : aliasHosts.join(",");
    if (value) e[b.env] = value;
  }
  // Exclusive handover keys are strictly operator-owned: strip any forged bucket value, then inject
  // only when the attempt belongs to an `exclusive: true` workload.
  for (const key of EXCLUSIVE_OWNED_KEYS) delete e[key];
  Object.assign(e, exclusiveRuntimeEnv(input.exclusiveEpoch));
  return e;
}

export interface WorkerEnvInput {
  /** Deployment environment (`candidate-a` | `preview` | `production`). */
  readonly env: string;
  /** The release's source sha (`COGNI_REPO_SHA`, what `/version` must serve). */
  readonly sourceSha: string;
  /** The container port. */
  readonly port: number;
  /** The worker's own declared secret KEY names (`NodeWorkloadSpec.secretKeys`). */
  readonly secretKeys: readonly string[];
  /** The values read for those keys. Filtered to the declared set here; never trusted. */
  readonly secrets: Readonly<Record<string, string>>;
  /**
   * Monotonic per-workload fencing epoch (task.5519) for an `exclusive: true` worker attempt.
   * Never passed to private companions.
   */
  readonly exclusiveEpoch?: number | undefined;
}

/**
 * The runtime env of a node WORKER workload (task.5272): a sibling service of the node app, such as a
 * code-execution sandbox. WORKER_GETS_ITS_OWN_SECRETS_ONLY: exactly the keys its own repo-spec service
 * declares, never the `cogni-node-app-v1` profile, so no database, auth, LLM or substrate credential and
 * no substrate topology ever reaches it. Fails closed on a missing or refused key (`isWorkerSecretKey`), like
 * `nodeAppEnv`; the sequencer reads that refusal as `DependencyNotReady`: the release waits, no create is sent.
 */
export function workerEnv(input: WorkerEnvInput): Record<string, string> {
  const keys = [...new Set(input.secretKeys)];
  const refused = keys.filter((k) => !isWorkerSecretKey(k));
  if (refused.length > 0)
    throw new Error(
      `worker env refused: operator/fleet credentials may not be injected: ${refused.join(", ")}`
    );
  const injectable = injectableSecrets(keys, input.secrets);
  const missing = keys.filter((k) => injectable[k] === undefined);
  if (missing.length > 0)
    throw new Error(
      `worker env refused: required secret keys missing or not injectable: ${missing.join(", ")}`
    );
  const out: Record<string, string> = {
    ...fieldValues(COMMON_FIELDS, input),
    ...injectable,
  };
  for (const key of EXCLUSIVE_OWNED_KEYS) delete out[key];
  Object.assign(out, exclusiveRuntimeEnv(input.exclusiveEpoch));
  return out;
}
