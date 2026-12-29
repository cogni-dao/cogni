// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/sequencer`
 * Purpose: The ONE blue/green deploy verb for declared workloads (task.5400, story.5127, design hub
 *   `node-service-delivery`). It sequences; the payer pays. Recovery of a lost app lease is the SAME
 *   verb: a new attempt of the same release.
 * Scope: Orchestration over ports (store, payer, edge, probes, secrets, chain, clock). Contains no IO
 *   of its own, so the REAL state machine runs unchanged over fakes in tests, over the Akash Console
 *   in local dev and over the private actuator in production.
 * Invariants:
 *   - ATTEMPT_ROW_BEFORE_CREATE: the attempt row (phase `planned`) is durable BEFORE the paid create.
 *     A dispatch marker is durable before native IO; resumed keys are observed before admission waits.
 *   - KEY_IS_NEVER_REUSED: every create takes the next attempt ordinal; a failed attempt's key is dead.
 *     An ambiguous create is RESOLVED through `observe(cogniKey)`, never blindly repeated.
 *   - PARK_AFTER_3: after 3 consecutive failed attempts of one release no further paid create happens
 *     until a new release arrives. No clock resets that count.
 *   - WALLET_WAIT_IS_NOT_AN_ATTEMPT (bug.5585): a create refused `wallet_allocation_blocked` claimed nothing.
 *     Its attempt stays `planned` and unpaid and retries every tick: it never fails or parks, so a wait
 *     never advances PARK_AFTER_3, and it lands on the same attempt once the wallet frees. The wait is
 *     timed from the FIRST busy reply, stamped durably in the marker (`unpaid: wallet_busy@<ms>`); past
 *     `walletWaitMs` it raises a throttled `alert/wallet_wait_exceeded` and keeps waiting. A newer
 *     release still supersedes the waiting attempt.
 *   - ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): a create refused `account_unfunded` (the Console account
 *     cannot fund a deployment: HTTP 402 at the deployment POST, with the payer's `nothingBilling` proof)
 *     opened nothing and is the same for every node. It takes the same wait as a busy wallet: the attempt
 *     stays `planned` and unpaid (marker `unpaid: account_unfunded@<since>;last@<ms>`: the first refusal and the latest check), emits
 *     `create/account_unfunded`, never fails, strikes or parks, and lands on the same attempt after the
 *     top-up. ONE fleet latch pages `alert/account_unfunded` on the FIRST refusal (with the affected
 *     workloads, repeated every 10 min) and, while set, lets only one create per 60 s probe the account;
 *     the rest wait without paying a call. Only a returned lease clears the latch; a busy wallet or a network
 *     or ledger error keeps it. Without that page the fix would remove the only one
 *     (`release_parked`). A refusal without the proof is ambiguous and is resolved through observe.
 *   - SELF_HOLD_IS_NOT_AN_ATTEMPT (bug.5653): on a placement-constrained lane (the release declares
 *     placement countries for this env), a new app create would exclude the lane's OWN holds (blue by
 *     HAIRPIN and every retiring lease by HOST_HOLDERS), which can be most of the in-country pool: the
 *     actuator finds no bidder and three attempts burn in minutes. While a retiring lease holds the host,
 *     the release therefore WAITS before any attempt row exists (`waiting_old_close`), so PARK_AFTER_3
 *     and `consecutiveFailures` are untouched. The janitor stays the ONLY closer (CD4): while a release
 *     waits it closes that retiring lease after `selfHoldDrainMs` instead of `retainMs`, through the same
 *     `closeAndConfirm`. The wait is bounded by `release.createdAt + holdWaitMs` (durable: a restart
 *     cannot reset it); then it alerts `close_unconfirmed` and falls through to today's create path.
 *     A close is never assumed. An open-market lane (no declared countries) keeps today's behavior.
 *   - TERMINAL_ADMISSION: refusal fences every resumed phase before proof/cutover. Old paid effects
 *     keep observation/adoption and confirmed stateless cleanup; retained state keeps custody.
 *   - PROVE_BEFORE_CUTOVER: the edge never moves until the green lease serves the exact sha
 *     (`/version.buildSha`) and `/readyz` 200 through its provider ingress with the public Host header,
 *     within `proofMs` of lease creation; otherwise the NEW lease is closed and blue keeps serving.
 *     HOST_NOT_ROUTED (bug.5569): `/version` 404 on every probe for `hostNotRoutedMs` (the provider
 *     does not route our custom host) fails the proof at once (`host_not_routed`), the same close path.
 *   - DEFINITIVE_REFUSAL (bug.5569): a create refusal the payer marks `definitive` proves the create is
 *     no longer in flight. It only skips the in-flight grace; the attempt still runs the ONE cleanup
 *     chain (ORPHAN_GUARD: observe, then bind + close + confirm a found lease, else failed) in that tick.
 *   - NOT_BLUES_PROVIDER: a green lease that lands on blue's provider is a failed proof and is closed.
 *   - BLUE_KEEPS_SERVING (bug.5582): no create path closes the serving blue first. When blue's provider is
 *     the only bidder screening could pass, every green create is refused and the release parks after
 *     `maxFailedAttempts` like any other; blue and the edge stay as they were.
 *   - CUTOVER_IS_READ_BACK: a cutover counts only after the edge record reads back AND 8 consecutive
 *     public reads (host resolved at its zone's authoritative nameservers) return the exact sha.
 *   - CLOSE_IS_CONFIRMED: a lease counts as closed only after observe says closed AND chain truth
 *     (when wired) agrees. An unconfirmed close is retried by the janitor and alerted, never assumed.
 *   - STATE_IS_NEVER_AUTO_REPLACED: a `state` workload that ever went live is never recreated; loss
 *     only alerts.
 *   - LOST_MEANS_CHAIN_TRUTH: a lease is lost only when chain/observe say closed or insufficient_funds,
 *     or it fails its proof for `unhealthyLostMs` (15 min) straight. A single miss is not a loss.
 *   - ONE_RUNNER_PER_WORKLOAD: `step` and `reconcile` never overlap for one workload key.
 *   - STEP_NEVER_WAITS (bug.5587): a step makes ONE bounded lease observe, proof round, public
 *     readback or close confirm read and returns; the next tick resumes it. Every bound is read from
 *     durable state (`leasedAt`, the phase timestamp) or kept in memory per attempt, where a restart can
 *     only delay a verdict, never bring it early. So one slow proof, readback or close never holds the
 *     tick for another workload. A proven attempt stays `proven` until its readback streak completes
 *     (activate) or fails (edge restored to blue, green closed), exactly as before.
 *   - IMAGE_PINNED_BEFORE_PAY (story.5137): a release recorded before node CI published its image
 *     (`spec.imagePending`) waits as `DependencyNotReady` (no attempt row, nothing paid) until the registry
 *     has `sha-<sha>`; the digest is then pinned WRITE-ONCE on the release, so every attempt deploys one
 *     image. After `imageAlertMs` unpublished it raises `alert/image_not_published`.
 *   - LATEST_RELEASE_WINS: the desired row points at the newest release of a workload, so an older release
 *     that never started (e.g. its image never appeared) is superseded and is never given an attempt.
 *   - ONE_EMIT_HELPER: every event (step, provider strike, alert) is written by `record`, which logs the
 *     Loki line AND appends the same step to the attempt's durable timeline; a failed append is logged
 *     and never fails a deploy decision.
 *   - TRANSPORT_PER_ATTEMPT (task.5431, HR 18): each node-app attempt's transport is derived once, before
 *     its row exists, by `attemptTransport` and written in the same insert; a lane switch never leaves a
 *     node without a serving path.
 *   - KEY_STORED_BEFORE_PAY (HR 5): a mesh attempt gets ONE reusable, ephemeral key after its row is
 *     durable and the policy readback matches. Its Headscale key id is written to the row FIRST, then the
 *     value goes into a create-once Secret, then the paid create. A lost mint response or a restart at
 *     any point makes no second usable key and no second paid create; a row key id with no Secret is
 *     expired before a fresh mint. While no key can be minted the attempt waits (`mesh_key_pending`),
 *     unpaid, and is never observed or failed for it.
 *   - NO_GATEWAY_NO_PAY (HR 23): the mint is refused unless the tailnet has exactly one online
 *     `tag:substrate` device in the current coordinator epoch (`MeshPlane` GATEWAY_BEFORE_MINT). The
 *     attempt then waits unpaid and `node_mesh_mint_refused` names the reason, so a release with no
 *     gateway never pays for a lease that cannot reach its substrate.
 *   - MESH_PASS_UNDER_THE_LOCK (HR 4, 5, 6, 8): each reconcile pass, under the leader lock, first runs the
 *     env mesh pass: reconcile the derived policy (fail closed), recompute the one gateway (stateless:
 *     an offline older gateway goes once a newer one is online; surplus online ones go as a mismatch),
 *     approve the published `substrate-gw` (fresh verified auth id; exactly `[tag:substrate]`, else deleted),
 *     revoke every terminal attempt's key (expire, then delete its devices; a retiring blue only after it
 *     retires), delete a revoked attempt's Secret one pass later, sweep unstored keys, then the device
 *     check. A failed Headscale call stops every mesh write for that pass and resets the device window.
 *   - STOPPED_HAS_NO_LEASE (task.5491): a `stopped` desired row is never driven or recreated, and every open
 *     lease of it is closed and read back from the chain (`stoppedStep`). A retained (`state`) lease closes
 *     only under a stored, dseq-matched destroy whose audit step was saved first; the janitor never sends
 *     an unflagged close for retained storage.
 * Side-effects: IO via injected ports
 * @internal
 */

import { EXCLUSIVE_OWNED_KEYS } from "@cogni/repo-spec";
import type {
  AttemptMesh,
  BuiltImageResolverPort,
  ChainTruthPort,
  DesiredRow,
  HeadscaleKeyId,
  MeshDevice,
  MeshKeyStorePort,
  NodeCatalogPort,
  NodeRuntimeSecretsPort,
  PayerPort,
  ProbePort,
  SecretsPort,
  SequencerClock,
  SequencerLog,
  StoredMeshKey,
  StorePort,
  SubstrateRequestSourcePort,
  SubstrateTransport,
} from "@/ports";
import {
  type AttemptPatch,
  type AttemptPhase,
  type AttemptRow,
  type AttemptStep,
  BuiltImageRegistryError,
  buildCogniKey,
  buildIdentity,
  consecutiveFailures,
  headscaleKeyId,
  IN_FLIGHT_PHASES,
  isTestEnvKey,
  keyString,
  NodeRuntimeSecretsError,
  PayerError,
  type ReleaseRow,
  type WorkloadKey,
} from "@/ports";
import { isFleetOwnedRow } from "@/shared/node-registry/fleet-ownership";
import { selectReleaseBundle } from "./artifact-selection";
import { consumersOf, forwardedTcpEndpoint, resolveBinding } from "./bindings";
import {
  aliasHostRefusal,
  type EdgeRouter,
  HOST_ENVS,
  hostOwnedBy,
  isInZone,
  sameHostname,
  siblingLabel,
  workerHostRefusal,
} from "./edge";
import { deriveLeaseMetricsToken } from "./lease-metrics";
import {
  attemptTransport,
  type DeviceWatchEntry,
  deviceRollsInFlight,
  MAX_DEVICE_ROLLS_PER_ENV,
  MESH_COMPANION_IMAGES,
  MESH_DEVICE_ABSENT,
  MESH_LIVE_PHASES,
  MESH_TERMINAL_PHASES,
  type MeshCompanionService,
  meshCompanionServices,
  meshDeviceName,
  readAttemptDevices,
  substrateGateway,
} from "./mesh-attempt";
import { type MeshPlane, meshSecretName } from "./mesh-plane";
import type { NodeSubstrateGrant } from "./mesh-policy";
import {
  APP_ALIAS_HOST_KEY,
  exclusiveRuntimeEnv,
  MIGRATION_OWNED_KEYS,
  type NodeAppWorkloadSelection,
  nodeAppEnv,
  nodeAppSecretKeys,
  nodeAppSubstrateBinding,
  releaseIdentityEnv,
  workerEnv,
} from "./node-app-env";
import {
  catalogDeclaresPlacement,
  nodeCatalogPolicy,
  placementConflictMessage,
} from "./node-catalog-policy";
import {
  appErrorCode,
  asQualificationFailure,
  checkQualification,
  QualificationFailure,
  qualificationChallenge,
  savedQualification,
  validationCode,
} from "./qualification";
import {
  aliasHostsOf,
  hasCompanionsOrQualification,
  httpEndpointsExcluding,
  ingressHostOf,
  publicHostOf,
  publicHostsOf,
  toPayerSpec,
} from "./spec";
import { TERMINAL_ATTEMPT_PHASES } from "./stop-plan";
import { expiredTestEnvs, TEST_ENV_ENV } from "./test-env";
import { mintWorkloadToken } from "./workload-identity";

export interface SequencerConfig {
  /** The Kubernetes namespace the sequencer runs in; part of every cogniKey. */
  readonly namespace: string;
  /**
   * The ONE deployment environment this sequencer serves (its DEPLOY_ENVIRONMENT). It lists and acts
   * only on desired rows of this env, so a row written for another env can never spend from this
   * wallet (CD4).
   */
  readonly environment: string;
  /** Lease must report active + an endpoint within this of lease creation. */
  readonly leaseReadyMs: number;
  /**
   * WALLET_WAIT_IS_NOT_AN_ATTEMPT (bug.5585): after one attempt has waited this long (from its first busy
   * reply), unpaid, for a busy wallet slot, it raises `alert/wallet_wait_exceeded` (throttled) and keeps
   * waiting, like `imageAlertMs`. 30 min: longer than one slot can legitimately be held (the payer's
   * 10 min create timeout plus the 15 min `inflightGraceMs` before a lost create is settled).
   */
  readonly walletWaitMs: number;
  /** Proof deadline, counted from lease creation (design: 10 min). */
  readonly proofMs: number;
  /**
   * HOST_NOT_ROUTED (bug.5569): when EVERY proof probe of `/version` through the provider ingress with
   * our Host answers HTTP 404 for this long, the provider does not route the custom domain. The attempt
   * fails `host_not_routed` at once instead of waiting out `proofMs`; any other proof failure keeps
   * the full `proofMs` window.
   */
  readonly hostNotRoutedMs: number;
  /** Bound on the public cutover readback, from the edge move (one read per tick). */
  readonly publicMs: number;
  /** Consecutive exact-sha public reads, one per tick, that make a cutover (design: 8). */
  readonly publicStreak: number;
  /** How long blue is retained after cutover (design: 10 min; 2 min in tests). */
  readonly retainMs: number;
  /** How long an `exclusive: true` retiring blue lease is retained after cutover (task.5519). */
  readonly exclusiveRetainMs: number;
  /**
   * SELF_HOLD_IS_NOT_AN_ATTEMPT (bug.5653): while a release waits for the lane's own retiring lease, the
   * janitor closes that lease after this long (from its `updatedAt`) instead of `retainMs`. Never longer
   * than `retainMs`.
   */
  readonly selfHoldDrainMs: number;
  /**
   * SELF_HOLD_IS_NOT_AN_ATTEMPT: the wait ends this long after the RELEASE was recorded (durable, so a
   * restart cannot reset it): `close_unconfirmed` is alerted and the create path runs as before.
   */
  readonly holdWaitMs: number;
  /** A close is re-sent this often while unconfirmed; unconfirmed this long = `close_unconfirmed`. */
  readonly closeConfirmMs: number;
  /** After this long unconfirmed, a close raises an alert. */
  readonly closeAlertMs: number;
  readonly maxFailedAttempts: number;
  /**
   * After a create whose HTTP call died in transit (`network`), the actuator may STILL be executing it.
   * `observe` reports only found / not found, and for a key whose receipt is still `preparing` with no new
   * deployment it SETTLES the receipt as rolled back (resolveUncertain -> settleRollback), so observing a
   * create that is still in flight can settle it just before its POST lands and orphan the lease. The
   * attempt is therefore treated as UNRESOLVED (never failed, superseded or observed) for this long.
   */
  readonly inflightGraceMs: number;
  /** A live lease failing its proof this long is treated as lost (design: 15 min). */
  readonly unhealthyLostMs: number;
  /**
   * An unbound attempt whose `observe` keeps failing is left alone only this long (default 15 min since the
   * first `observe_unavailable`). Then it is failed `orphan_suspect:` with an alert, so the release can
   * park or retry. The lease is NOT claimed closed: nothing re-observes a `failed` unbound attempt, so a human acts on the
   * `orphan_suspect` alert (it carries the cogniKey).
   */
  readonly observeUnavailableMs: number;
  readonly pollMs: number;
  /**
   * A release whose image is still not in the registry this long after it was recorded raises
   * `alert/image_not_published` (once per throttle window). Nothing is paid while it waits (story.5137).
   */
  readonly imageAlertMs: number;
  /**
   * INTERIM provider allowlist for node APP creates (task.5405): the providers whose egress is
   * measured AND admitted to the shared substrate. Sent as `allowProviders` on every app create; the
   * actuator intersects it with its own allowlist and refuses on an empty intersection. State
   * workloads are never constrained by it. Absent/empty = no caller allowlist.
   */
  readonly appProviders?: readonly string[];
}

export const DEFAULT_SEQUENCER_CONFIG: Omit<
  SequencerConfig,
  "namespace" | "environment"
> = {
  leaseReadyMs: 240_000,
  walletWaitMs: 1_800_000,
  proofMs: 600_000,
  hostNotRoutedMs: 60_000,
  publicMs: 300_000,
  publicStreak: 8,
  retainMs: 600_000,
  exclusiveRetainMs: 5_000,
  selfHoldDrainMs: 300_000,
  holdWaitMs: 600_000,
  closeConfirmMs: 90_000,
  closeAlertMs: 900_000,
  maxFailedAttempts: 3,
  inflightGraceMs: 900_000,
  unhealthyLostMs: 900_000,
  observeUnavailableMs: 900_000,
  pollMs: 3_000,
  imageAlertMs: 1_800_000,
};

/**
 * What a node APP needs beyond its declaration to run like it did on the Crossplane lane (task.5405).
 * Absent (dev harness, unit tests of the state machine) = apps get only `RELEASE_SHA` and bindings.
 */
export interface NodeAppRuntimeDeps {
  readonly secrets: NodeRuntimeSecretsPort;
  readonly catalog: NodeCatalogPort;
  /** Trusted public operator issuer host for this lane (`DOMAIN`, #3029). */
  readonly operatorDomain: string;
  /** `vm_host_for_env` of the environment VM; absent omits the substrate env block. */
  readonly substrateHost?: string | undefined;
  /**
   * The operator's own `METRICS_TOKEN` (bug.5641): the root every lane's scrape token derives from. Absent = apps
   * get no `METRICS_TOKEN` (their `/api/metrics` answers 500) and nothing else changes.
   */
  readonly metricsTokenRoot?: string | undefined;
  /**
   * The public host of the operator this process IS (its own `DEPLOY_ENVIRONMENT` issuer), the one holding
   * `metricsTokenRoot` (story.5169). Nodes read their own metrics there. NOT `operatorDomain`, which for a lane in
   * another env is that env's operator and cannot verify a token derived from this root.
   */
  readonly metricsReadDomain?: string | undefined;
  /**
   * The operator's own `WORKLOAD_IDENTITY_ROOT` (task.5539): the dedicated HMAC root of every workload identity
   * token. Never `METRICS_TOKEN` and never a fallback. Absent = an opted-in (`cogni.dev/selection`) create is refused
   * with `selection_root_missing`; a workload that did not opt in is unaffected.
   */
  readonly workloadIdentityRoot?: string | undefined;
  /**
   * The public host of the operator this process IS: `COGNI_SELECTION_URL` points there, because it holds the root
   * and the attempt store (same issuer rule as `metricsReadDomain`). NOT `operatorDomain`.
   */
  readonly selectionDomain?: string | undefined;
}

/**
 * The env tailnet of ONE lane (task.5431). Present only when the lane's transport is `mesh`
 * (`NODE_DEPLOY_SUBSTRATE_TRANSPORTS`); absent = every attempt of the lane uses egress.
 */
export interface SequencerMeshDeps {
  /**
   * `mint`: the lane's transport is mesh. `drain` (the lane was switched back to egress): the pass still
   * reconciles the policy, approves the gateway, revokes and sweeps, and deletes Secrets until no mesh
   * attempt is left to clean; it never mints and never rolls (HR 6 for a lane switch-back).
   */
  readonly mode: "mint" | "drain";
  /** The env Headscale's seed-and-approval loop over its pod-local socket (task.5429). */
  readonly plane: MeshPlane;
  /** Attempt-key Secrets in the lane's `cogni-node-deploy-<env>` namespace. */
  readonly keys: MeshKeyStorePort;
  /** The env VM's published `substrate-gw` request, read over verified HTTPS. */
  readonly substrateRequests: SubstrateRequestSourcePort;
  /** `https://mesh-<tailnet>.<zone>`: the tailnet Headscale's `server_url` (TLS on 443 only, HR 22). */
  readonly controlUrl: string;
}

export interface SequencerDeps {
  readonly store: StorePort;
  readonly payer: PayerPort;
  /** Undefined when no edge credentials are configured: http apps are then refused BEFORE paying. */
  readonly edge: EdgeRouter | undefined;
  /**
   * Set when the lane's fleet binding (owner + workload zone) is missing or invalid. A fresh app then
   * waits before any attempt or payment, and a proven green waits at cutover. It never revokes
   * paid-effect recovery ownership (observe, adopt, close).
   */
  readonly httpAdmissionRefusal?: "workload_zone_not_configured";
  readonly probe: ProbePort;
  readonly secrets: SecretsPort;
  readonly runtime?: NodeAppRuntimeDeps;
  readonly mesh?: SequencerMeshDeps;
  readonly chain?: ChainTruthPort;
  /**
   * Resolves a pending release image (`<repo>:sha-<sha>`) to its digest (story.5137). Absent (dev harness):
   * a release with a pending image waits as `DependencyNotReady` and is never created.
   */
  readonly images?: BuiltImageResolverPort;
  readonly clock: SequencerClock;
  readonly log: SequencerLog;
  readonly config: SequencerConfig;
}

export type StepOutcome =
  | "idle"
  | "converged"
  | "driven"
  | "parked"
  | "superseded"
  | "state_protected"
  | "waiting_dependency"
  | "waiting_old_close"
  | "close_pending"
  | "stopped"
  | "busy";

export type ReconcileOutcome =
  | "none"
  | "healthy"
  | "unhealthy_waiting"
  | "lost_state_alert"
  | "lost_app"
  | "busy";

/** task.5491: a destroy older than this is not started. A call renews it; a started close runs to the end. */
const DESTROY_INTENT_TTL_MS = 3_600_000;
const ALERT_THROTTLE_MS = 600_000;
const GRACE_LOG_THROTTLE_MS = 60_000;
/** The operator's own workloads (the canary) take no node-app env: they are not a node app. */
const OPERATOR_NODE_SLUG = "operator";
/** The actuator wire accepts at most 16 `excludeProviders`. */
const MAX_EXCLUDED_PROVIDERS = 16;
/** LANE_MEMORY (story.5137): strikes on one lane within this window, across releases, are remembered. */
const STRIKE_MEMORY_MS = 24 * 60 * 60_000;
/** LANE_MEMORY: a provider is excluded by memory after this many remembered strikes. */
const STRIKE_MEMORY_MIN = 2;
/**
 * LANE_MEMORY: the per-lane struck-after-bind failures (`strike` + `failAttempt` write this error prefix).
 * A CONFIRMED `host_not_routed` also counts fleet-wide after one strike (FLEET_HOST_MEMORY, bug.5586).
 */
const STRIKE_MEMORY_ERROR = /^(proof_timeout|host_not_routed):/;
/** LANE_MEMORY: phases of an attempt that served the lane. Memory never names such a provider (no lockout). */
const SERVED_PHASES: readonly AttemptPhase[] = [
  "active",
  "retiring",
  "retired",
  "lost",
];
/**
 * HOST_HOLDERS (story.5174): providers of this workload's RETIRING attempts other than blue. A retiring
 * lease keeps its claim on the public host until `old_closed`, so a green on the same provider ingress
 * serves the old build, then 404s once the old lease closes, and was misread as `host_not_routed`.
 */
function holdingAttempts(
  attempts: readonly AttemptRow[],
  blue: AttemptRow | undefined
): AttemptRow[] {
  return attempts.filter(
    (a) => a.phase === "retiring" && a.id !== blue?.id && a.provider
  );
}

function hostHolders(
  attempts: readonly AttemptRow[],
  blue: AttemptRow | undefined
): string[] {
  return holdingAttempts(attempts, blue).map((a) => a.provider as string);
}

/** The release wait reason a self-hold wait writes; also how a later tick knows the gate really held. */
const SELF_HOLD_WAIT_PREFIX = "waiting for this lane's retiring lease";

/** SELF_HOLD_IS_NOT_AN_ATTEMPT (bug.5653): the one predicate the gate and the janitor share. */
interface SelfHold {
  /** `wait`: hold and drain early. `expired`: the bound passed, fall through. `none`: today's behavior. */
  readonly state: "none" | "wait" | "expired";
  readonly holders: readonly AttemptRow[];
}

/** The actuator wire accepts at most 16 `allowProviders`. */
const MAX_ALLOWED_PROVIDERS = 16;

/** One desired workload of the env with every attempt (newest first). */
interface MeshRow {
  readonly key: WorkloadKey;
  readonly attempts: readonly AttemptRow[];
}

/** One proven attempt's public readback after THIS runner moved the edge to it (bug.5587). */
interface CutoverWatch {
  readonly movedAt: number;
  streak: number;
  firstAt: string;
  last: string;
  fallbackLogged: Set<string>;
}

/**
 * bug.5587: a decided cutover rollback, written to the attempt's `error` BEFORE the edge restore (green
 * stays `proven`). Every tick and every restarted runner then retries only the restore, never the cutover.
 */
const ROLLBACK_PENDING = "rollback_pending: ";

class DependencyNotReady extends Error {}

/**
 * The dependency-wait reason for a node runtime secrets read (bug.5682). The adapter's message names keys
 * or ESO's own reason and never a value (NO_VALUES_IN_ERRORS), so it is safe to log and to show on the
 * release; the bare code alone hid which key a release was waiting on.
 */
function nodeRuntimeSecretsWait(error: NodeRuntimeSecretsError): string {
  return `node runtime secrets ${error.code}: ${error.message}`.slice(0, 300);
}
class InvalidArtifactSet extends Error {}

interface ResolvedRuntime {
  readonly env: Record<string, string>;
  readonly companionEnvs?: Record<string, Record<string, string>>;
  /** The release's manifest set, else catalog `required_placement_countries[<env>]`; empty = unconstrained. */
  readonly requiredCountryCodes: readonly string[];
  /** True when the env is a non-operator node app's full runtime env (`nodeAppEnv`). */
  readonly nodeApp: boolean;
  /** A node app's substrate binding ports (`nodeAppSubstrateBinding`): its mesh grant and listeners. */
  readonly substratePorts?: readonly number[];
}

export class NodeDeploySequencer {
  private readonly running = new Set<string>();
  private readonly lastAlertAt = new Map<string, number>();
  /**
   * ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): the ONE fleet-scope latch (the Console account is one
   * wallet for every workload this sequencer drives). Set by the first funding refusal; cleared ONLY by a
   * create the account accepted (a returned lease). Any other answer (a busy wallet, a network or ledger
   * error, another refusal) proves nothing about funds, so it keeps the latch: no probe burst, no new
   * first-refusal page. In memory: a restart re-latches on the next refusal and pages again, which only
   * repeats a page. The durable truth is each attempt's own marker.
   */
  private accountUnfunded:
    | {
        readonly since: number;
        /** The last time a create was let through (the probe), or refused. */
        lastProbeAt: number;
        /** The last time the account itself refused a create (shown as `last checked`). */
        lastRefusedAt: number;
        lastAlertAt: number | undefined;
        /** workload -> last tick it waited on the account. */
        readonly workloads: Map<string, number>;
      }
    | undefined;
  private readonly lastGraceLogAt = new Map<string, number>();
  /** Last persisted step signature per attempt, so a poll loop writes one timeline row, not hundreds. */
  private readonly lastStep = new Map<string, string>();
  /** releaseId -> the last persisted pre-attempt wait reason (bug.5682). */
  private readonly lastWait = new Map<string, string>();
  /**
   * bug.5587 STEP_NEVER_WAITS: per proving attempt id, the start of its unbroken `/version` 404 run and
   * its last progress note. In memory: a restart restarts both, which only delays a strike or a note.
   */
  private readonly proofWatch = new Map<
    string,
    { notRoutedSince?: number | undefined; lastNote: number }
  >();
  /** bug.5587: per proven attempt id, its public readback once this runner moved the edge. */
  private readonly cutoverWatch = new Map<string, CutoverWatch>();
  /**
   * bug.5587: per attempt id, when this runner first and last sent its close (`delete`). It is re-sent
   * once per `closeConfirmMs`, as the old in-step window did; a restart re-sends at once (idempotent)
   * and restarts `closeOverdue`, which only delays an alert.
   */
  private readonly closeSentAt = new Map<
    string,
    { firstAt: number; lastAt: number }
  >();
  /** Latest unconfirmed close diagnostics per attempt id (cleared on confirmation). */
  private readonly closeDiag = new Map<
    string,
    { observeState: string; chainState: string; error?: string }
  >();
  /** HR 8 device window per live mesh attempt id: in memory, so a restart rolls nothing. */
  private readonly deviceWatch = new Map<string, DeviceWatchEntry>();
  /** MESH_WRITES_SERIALIZED: the tail of this lane's Headscale write queue. */
  private meshLock: Promise<void> = Promise.resolve();
  /** The lane VM host's resolved addresses, read once per mesh pass (task.5432 SHARED_POSTGRES_ONLY). */
  private vmAddresses: readonly string[] | undefined;

  constructor(private readonly d: SequencerDeps) {}

  // -------------------------------------------------------------------------------------------
  // Loops
  // -------------------------------------------------------------------------------------------

  /** One pass over every desired workload; runs workloads concurrently, never one twice. */
  async tick(): Promise<void> {
    const desired = await this.d.store.listDesired(this.d.config.environment);
    // Test envs exist on candidate-a only: no other env's rows are read for a TTL.
    if (this.d.config.environment === TEST_ENV_ENV)
      await this.expireTestEnvs(desired);
    await Promise.all(
      desired.map((row) =>
        this.step(row).catch((error: unknown) =>
          this.loopError(row, "step", error)
        )
      )
    );
  }

  /**
   * TTL_STOPS_ONLY_TEST_ENVS (story.5159): a test env closes `TEST_ENV_TTL_MS` after it was requested. The stop
   * goes through the ONE writer of `stopped` (`requestStop`, CD4); the `step` below then closes the lease
   * (`stoppedStep`). `expiredTestEnvs` selects only te key rows whose spec carries the test env marker, and
   * `tick` calls it on candidate-a only, so no other row is touched.
   */
  private async expireTestEnvs(rows: readonly DesiredRow[]): Promise<void> {
    await Promise.all(
      (await expiredTestEnvs(this.d.store, rows, this.d.clock.now())).map(
        async (row) => {
          try {
            const stopped = await this.d.store.requestStop(row, {
              by: "system:test-env-ttl",
              releaseId: row.releaseId,
            });
            if (stopped.ok)
              this.d.log.info(
                {
                  nodeId: row.nodeId,
                  env: row.env,
                  workload: row.workload,
                  reason: "ttl",
                },
                "test_env_ttl_stop"
              );
          } catch (error) {
            this.loopError(row, "step", error);
          }
        }
      )
    );
  }

  /** One reconcile pass (design: every 60 s). The env mesh pass runs first (MESH_PASS_UNDER_THE_LOCK). */
  async reconcileAll(): Promise<void> {
    if (this.d.mesh)
      await this.meshPass().catch((error: unknown) => {
        this.deviceWatch.clear(); // a skipped pass breaks the consecutive-read window
        return this.meshEvent(
          "error",
          "node_mesh_coordinator_health",
          undefined,
          undefined,
          { outcome: "threw", reason: errText(error).slice(0, 300) }
        );
      });
    const desired = await this.d.store.listDesired(this.d.config.environment);
    await Promise.all(
      desired.map((row) =>
        this.reconcile(row).catch((error: unknown) =>
          this.loopError(row, "reconcile", error)
        )
      )
    );
  }

  // -------------------------------------------------------------------------------------------
  // step: converge the workload to its desired release
  // -------------------------------------------------------------------------------------------

  async step(key: WorkloadKey): Promise<StepOutcome> {
    return (await this.exclusive(key, () => this.stepLocked(key))) ?? "busy";
  }

  private async stepLocked(key: WorkloadKey): Promise<StepOutcome> {
    if (key.env !== this.d.config.environment) return "idle";
    const desired = await this.d.store.getDesired(key);
    if (!desired) return "idle";
    // task.5491 STOPPED_HAS_NO_LEASE: a stopped workload is never driven, but every open lease of it is
    // closed and read back from the chain. The branch also holds new creates by never creating one.
    if (desired.state === "stopped") return this.stoppedStep(key, desired);
    if (desired.state !== "running") return "idle";
    const release = await this.d.store.getRelease(desired.releaseId);
    if (!release) {
      await this.alert(key, undefined, undefined, "desired_release_missing");
      return "idle";
    }

    await this.janitor(key);
    let all = await this.d.store.attemptsFor(key);

    let inflight = all.find((a) => IN_FLIGHT_PHASES.includes(a.phase));
    // Legacy planned creates may still be running in the actuator. Fence them before
    // either supersession or normal recovery can observe and settle their receipt.
    if (
      inflight?.phase === "planned" &&
      !inflight.externalName &&
      !inflight.error
    ) {
      inflight = await this.d.store.updateAttempt(inflight.id, {
        error: ambiguousMarker("network", this.d.clock.now()),
      });
    }
    const active = all.find((a) => a.phase === "active");
    if (desired.gameDayRequestedAt)
      await this.gameDayKill(key, release, active, inflight);
    if (inflight) {
      const inflightRelease =
        inflight.releaseId === release.id
          ? release
          : await this.d.store.getRelease(inflight.releaseId);
      if (!inflightRelease) return "idle";
      // A newer release replaces anything not yet at the edge; a `proven` attempt finishes its cutover.
      if (inflight.releaseId !== release.id && inflight.phase !== "proven") {
        await this.failAttempt(key, inflightRelease, inflight, "superseded");
        return "superseded";
      }
      await this.drive(key, inflightRelease, inflight, active);
      return "driven";
    }

    if (active && active.releaseId === release.id) return "converged";
    // Existing paid attempts above retain recovery authority, never activation authority after
    // terminal refusal. Every tick/restart reads the authoritative release.
    if (release.admissionRefusal) return "parked";

    if (release.spec.kind === "state") {
      const everLive = all.some((a) =>
        ["active", "lost", "retiring", "retired"].includes(a.phase)
      );
      if (everLive) {
        // STATE_IS_NEVER_AUTO_REPLACED: a live state lease that is gone is an alert, not a create.
        return "state_protected";
      }
    }

    if (all.some((a) => a.phase === "closing")) {
      // Never launch another paid lease over one we cannot prove closed.
      return "close_pending";
    }

    const ofRelease = all.filter((a) => a.releaseId === release.id);
    if (ofRelease.some((a) => a.error?.startsWith("artifact_bundle_invalid")))
      return "parked";
    const failures = consecutiveFailures(ofRelease);
    if (failures >= this.d.config.maxFailedAttempts) {
      // Attached to the release's newest attempt so the park is a durable step on its timeline:
      // `release-view` reads `alert/release_parked` as the sequencer's own verdict.
      const newest = ofRelease[0];
      // Write-once park instant (task.5442): the alert repeats and its first step can fall off the
      // 100-step timeline; delivery KPIs read this column instead.
      if (newest && !newest.parkedAt)
        await this.d.store.updateAttempt(newest.id, {
          parkedAt: new Date(this.d.clock.now()),
        });
      await this.alert(key, release, newest, "release_parked", {
        failedAttempts: failures,
      });
      return "parked";
    }

    // SELF_HOLD_IS_NOT_AN_ATTEMPT (bug.5653): before the pin and before any attempt row, so a wait for
    // the lane's own retiring lease never advances PARK_AFTER_3. Only here (not parked, not refused, no
    // attempt in flight) does the janitor drain a retiring lease early: its only closer, same path.
    let hold = await this.selfHold(key, release, all);
    if (hold.state === "wait") {
      await this.janitor(key, release);
      all = await this.d.store.attemptsFor(key);
      hold = await this.selfHold(key, release, all);
    }
    if (hold.state === "wait") {
      const reason = `${SELF_HOLD_WAIT_PREFIX} ${hold.holders
        .map((a) => a.externalName ?? a.cogniKey)
        .join(
          ","
        )} to close: its provider is excluded and the placement set is small`;
      await this.emit(key, release, undefined, "dependency", "waiting", {
        reason,
      });
      await this.noteWait(key, release, reason);
      return "waiting_old_close";
    }
    if (hold.state === "expired") {
      // Never assume the lease closed: say so, then create as before (never worse than today). Only a
      // release that really waited (the gate held it, or a close was sent) raises it: one that reached
      // here already past the bound after another wait falls through silently.
      const noted =
        this.lastWait.get(release.id) ?? release.dependencyWait?.reason;
      const held =
        noted?.startsWith(SELF_HOLD_WAIT_PREFIX) === true ||
        hold.holders.some((a) => this.closeSentAt.has(a.id));
      if (held)
        await this.alert(key, release, hold.holders[0], "close_unconfirmed", {
          reason: "self_hold_wait_exceeded",
          waitedMs: this.d.clock.now() - release.createdAt.getTime(),
          holdWaitMs: this.d.config.holdWaitMs,
        });
    }

    let deployable: ReleaseRow;
    let nodeApp = false;
    try {
      // The image first: a pending image (`<repo>:sha-<sha>`) is resolved to a digest ONCE, pinned
      // write-once on the release, and only then can an attempt exist (ALWAYS_DEFER, story.5137).
      deployable = await this.pinImage(key, release);
      if (deployable.admissionRefusal) return "parked";
      nodeApp = (await this.resolveEnv(key, deployable)).nodeApp;
    } catch (error) {
      if (error instanceof InvalidArtifactSet) {
        // Admission failed: attribute the refusal to the existing release intent. An attempt
        // identity is allocated only after the entire selected artifact set is admitted.
        await this.persistAdmissionRefusal(release, error);
        await this.alert(key, release, undefined, "release_parked", {
          reason: "artifact_bundle_invalid",
          detail: error.message,
        });
        return "parked";
      }
      if (error instanceof DependencyNotReady) {
        await this.emit(key, release, undefined, "dependency", "waiting", {
          reason: error.message,
        });
        await this.noteWait(key, release, error.message);
        return "waiting_dependency";
      }
      throw error;
    }

    // task.5491: the pin and env reads above take time. A stop recorded meanwhile must win before any
    // attempt row exists: re-read the desired row and allocate only for the same running release.
    const allocateAttempt = async (
      transport?: SubstrateTransport
    ): Promise<AttemptRow | undefined> => {
      const fresh = await this.d.store.getDesired(key);
      if (!fresh || fresh.state !== "running" || fresh.releaseId !== release.id)
        return undefined;
      return this.d.store.insertAttempt(
        release.id,
        (n) =>
          buildCogniKey({
            namespace: this.d.config.namespace,
            nodeId: key.nodeId,
            workload: key.workload,
            releaseId: release.id,
            attempt: n,
          }),
        {
          ...(transport ? { transport } : {}),
          ...(deployable.spec.exclusive ? { exclusive: true } : {}),
        }
      );
    };
    try {
      await this.assertNewAppHost(key, deployable);
    } catch (error) {
      const refused = await allocateAttempt();
      if (!refused) return "idle";
      await this.emit(key, release, refused, "attempt_planned", "ok", {
        blue: active?.externalName,
      });
      await this.failAttempt(key, deployable, refused, errText(error), {
        createEnded: true,
      });
      return "driven";
    }
    // HR 18: a create never closes blue first (BLUE_KEEPS_SERVING), so a serving blue is retained.
    const transport =
      this.d.mesh?.mode === "mint" && nodeApp && deployable.spec.kind === "app"
        ? attemptTransport({
            lane: "mesh",
            blueRetained: active !== undefined,
            releaseId: release.id,
            workloadAttempts: all,
            nodeAttempts: await this.nodeAttempts(key),
          })
        : "egress";
    if (transport === "mesh" && !this.d.mesh?.plane.mintAllowed) {
      // No key can be minted (no matched policy readback or no sweep since the last failed call): blue
      // keeps serving, no attempt starts and nothing is paid until the mesh pass opens minting (HR 4, 5).
      await this.emit(key, release, undefined, "dependency", "waiting", {
        reason: "mesh_not_ready",
      });
      await this.noteWait(key, release, "mesh_not_ready");
      return "waiting_dependency";
    }
    if (transport === "mesh") {
      try {
        await this.resolveEnv(key, deployable, "mesh");
      } catch (error) {
        if (error instanceof DependencyNotReady) {
          await this.emit(key, release, undefined, "dependency", "waiting", {
            reason: error.message,
          });
          await this.noteWait(key, release, error.message);
          return "waiting_dependency";
        }
        throw error;
      }
    }

    const attempt = await allocateAttempt(transport);
    if (!attempt) return "idle";
    await this.emit(key, release, attempt, "attempt_planned", "ok", {
      blue: active?.externalName,
    });
    await this.drive(key, deployable, attempt, active, true);
    return "driven";
  }

  private async persistAdmissionRefusal(
    release: ReleaseRow,
    error: InvalidArtifactSet
  ): Promise<void> {
    try {
      const refused = await this.d.store.refuseAdmission(release.id, {
        reason: `artifact_bundle_invalid: ${error.message}`.slice(0, 600),
        at: new Date(this.d.clock.now()).toISOString(),
      });
      if (refused.admissionRefusal) return;
    } catch {
      // A lost write response grants no authority. Only durable readback confirms the verdict.
    }
    const readback = await this.d.store.getRelease(release.id);
    if (!readback?.admissionRefusal)
      throw new Error(
        "admission refusal outcome unknown; awaiting durable readback"
      );
  }

  /**
   * ALWAYS_DEFER (story.5137): a release recorded before node CI published its image carries
   * `<repo>:sha-<sha>` with `imagePending`. This resolves the digest through the registry port and pins it
   * write-once on the release (`pinResolvedImage`), so every attempt of the release deploys ONE image and a
   * mutable tag never reaches a paid create. Until the image exists it is `DependencyNotReady`: no attempt
   * row, nothing paid, retried next tick; past `imageAlertMs` it also raises `alert/image_not_published`.
   * A release whose image is already pinned (the store returns it normalized) passes through untouched.
   */
  private async pinImage(
    key: WorkloadKey,
    release: ReleaseRow
  ): Promise<ReleaseRow> {
    const w = release.spec;
    if (hasCompanionsOrQualification(w) && !w.artifactPlan)
      throw new InvalidArtifactSet(
        "qualified service set has no frozen artifact plan"
      );
    if (w.artifactPlan) {
      if (w.artifactPlan.bundleDigest && release.resolvedImage) {
        await this.checkSelectedImages(release.spec);
        return release;
      }
      if (!this.d.images?.resolveArtifactBundle)
        throw new DependencyNotReady("no bundle resolver configured");
      const acceptedDigest = await this.d.store.acceptedBundle(release);
      try {
        const publication = await this.d.images.resolveArtifactBundle({
          imageRepository: w.artifactPlan.imageRepository,
          sourceSha: release.sourceSha,
          ...(acceptedDigest ? { acceptedDigest } : {}),
        });
        if (!publication)
          throw new DependencyNotReady(
            "complete CI bundle is not published yet"
          );
        let spec: ReleaseRow["spec"];
        try {
          spec = selectReleaseBundle(release, publication);
        } catch {
          throw new InvalidArtifactSet(
            "bundle identity or service coverage refused"
          );
        }
        await this.checkSelectedImages(spec);
        let sealed: ReleaseRow | undefined;
        try {
          sealed = await this.d.store.pinResolvedBundle(release.id, spec);
        } catch {
          // A lost COMMIT reply is unknown, not permission to resolve tags or create another set.
          try {
            sealed = await this.d.store.getRelease(release.id);
          } catch {
            /* next tick reads durable intent */
          }
          if (
            !sealed?.resolvedImage ||
            !sealed.spec.artifactPlan?.bundleDigest ||
            !sealed.spec.artifactPlan.selectedImages
          )
            throw new DependencyNotReady(
              "bundle seal outcome unknown; awaiting durable readback"
            );
        }
        if (!sealed)
          throw new DependencyNotReady(
            "another environment accepted a bundle; retry its digest"
          );
        // CAS can return a concurrently accepted winner. Check the actual set we will create.
        if (
          JSON.stringify(sealed.spec.artifactPlan?.selectedImages) !==
          JSON.stringify(spec.artifactPlan?.selectedImages)
        )
          await this.checkSelectedImages(sealed.spec);
        return sealed;
      } catch (e) {
        if (e instanceof BuiltImageRegistryError) {
          if (e.invalid) throw new InvalidArtifactSet(e.message);
          throw new DependencyNotReady("bundle registry unavailable");
        }
        throw e;
      }
    }
    if (!w.imagePending) return release;
    const m = /^(.+):sha-([0-9a-f]{40})$/u.exec(w.image);
    if (!m?.[1] || !m[2])
      throw new DependencyNotReady(`pending image ${w.image} is malformed`);
    if (!this.d.images)
      throw new DependencyNotReady("no image resolver is configured");
    let digest: string | null;
    try {
      digest = await this.d.images.resolveBuiltImage({
        imageRepository: m[1],
        sourceSha: m[2],
      });
    } catch (error) {
      if (error instanceof BuiltImageRegistryError)
        throw new DependencyNotReady(
          `image registry unavailable: ${error.message.slice(0, 200)}`
        );
      throw error;
    }
    if (digest === null) {
      const waitedMs = this.d.clock.now() - release.createdAt.getTime();
      if (waitedMs >= this.d.config.imageAlertMs)
        await this.alert(key, release, undefined, "image_not_published", {
          waitedMs,
          image: w.image,
        });
      throw new DependencyNotReady(`image ${w.image} is not published yet`);
    }
    return this.d.store.pinResolvedImage(release.id, digest);
  }

  private async checkSelectedImages(spec: ReleaseRow["spec"]): Promise<void> {
    const images = spec.artifactPlan?.selectedImages;
    if (!images || !this.d.images?.checkImageManifests)
      throw new DependencyNotReady(
        "selected image manifest reader unavailable"
      );
    try {
      if (!(await this.d.images.checkImageManifests(Object.values(images))))
        throw new DependencyNotReady(
          "selected image digest is not published or readable"
        );
    } catch (e) {
      if (e instanceof BuiltImageRegistryError) {
        if (e.invalid) throw new InvalidArtifactSet(e.message);
        throw new DependencyNotReady("selected image registry unavailable");
      }
      throw e;
    }
  }

  /**
   * GAME DAY (design: the weekly kill that proves unattended recovery). Consumes the durable intent an
   * operator verb recorded: close the ACTIVE app lease through the payer (the actuator pays), leave
   * desired state and the release untouched, and do NOT mark the attempt. Recovery is the ordinary
   * path: reconcile observes the chain-confirmed close, marks the lease lost, and `step` redeploys the
   * same release. A state workload is never killed. While another attempt is in flight (a cutover may
   * be moving the edge) the intent waits.
   */
  private async gameDayKill(
    key: WorkloadKey,
    release: ReleaseRow,
    active: AttemptRow | undefined,
    inflight: AttemptRow | undefined
  ): Promise<void> {
    if (release.spec.kind === "state") {
      await this.alert(key, release, active, "game_day_refused_state");
      await this.d.store.clearGameDay(key);
      return;
    }
    if (inflight) return; // not mid-release: the intent stays durable and is retried next tick
    if (!active?.externalName) {
      await this.emit(key, release, active, "game_day_kill", "no_active_lease");
      await this.d.store.clearGameDay(key);
      return;
    }
    try {
      await this.d.payer.delete({
        cogniKey: active.cogniKey,
        externalName: active.externalName,
      });
    } catch (error) {
      // Keep the intent: the delete may not have happened; the next tick retries.
      await this.emit(key, release, active, "game_day_kill", "delete_failed", {
        error: errText(error),
      });
      return;
    }
    await this.record("warn", "node_deploy_game_day_kill", active, {
      component: "node-deploy-sequencer",
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      releaseId: release.id,
      attempt: active.attempt,
      dseq: active.externalName,
      provider: active.provider,
      step: "game_day_kill",
      outcome: "deleted",
      sourceSha: release.sourceSha,
    });
    await this.d.store.clearGameDay(key);
  }

  /** Run one attempt forward as far as it can go in this call. */
  private async drive(
    key: WorkloadKey,
    release: ReleaseRow,
    start: AttemptRow,
    blue: AttemptRow | undefined,
    freshAttempt = false
  ): Promise<void> {
    if (release.admissionRefusal) {
      if (!freshAttempt && this.createMayStillBeInFlight(start)) return;
      if (release.spec.kind === "app") {
        // The existing orphan guard observes, adopts and confirms closure under the original key.
        // It also preserves the grace window while a paid create may still be running.
        await this.failAttempt(
          key,
          release,
          start,
          release.admissionRefusal.reason
        );
      } else {
        // Retained state cannot be destroyed by an admission verdict. Keep observation/custody,
        // but grant neither proof nor activation. No new create or replacement is authorized.
        if (this.createMayStillBeInFlight(start)) return;
        try {
          const obs = await this.d.payer.observe({
            cogniKey: start.cogniKey,
            ...(start.externalName ? { externalName: start.externalName } : {}),
          });
          if (obs.found && obs.resource && !start.externalName)
            await this.bindLease(key, release, start, obs.resource);
        } catch (error) {
          await this.emit(
            key,
            release,
            start,
            "admission_refused",
            "observe_unavailable",
            {
              error: errText(error),
            }
          );
        }
        await this.alert(
          key,
          release,
          start,
          "admission_refused_state_retained",
          {
            reason: release.admissionRefusal.reason,
          }
        );
      }
      return;
    }
    let a = start;
    let recoveryPending = false;
    if (a.phase === "planned") {
      if (a.error?.startsWith(REFUSED_PREFIX)) {
        await this.failAttempt(key, release, a, a.error);
        return;
      }
      // KEY_STORED_BEFORE_PAY: a mesh attempt still waiting for its key was never dispatched (the dispatch
      // marker replaces this one durably before any paid call), so it goes straight back to `doCreate`.
      const meshPending = a.error?.startsWith(MESH_KEY_PENDING) ?? false;
      // A dispatch marker survives loss before bindLease or the catch handler. Legacy
      // unmarked rows get the same grace: their previous runner may still be paying.
      if (!freshAttempt && !meshPending && this.createMayStillBeInFlight(a)) {
        await this.emitGrace(key, release, a, "create", "inflight_grace", {
          graceMs: this.d.config.inflightGraceMs,
        });
        recoveryPending = true;
      }
      if (!freshAttempt && !recoveryPending && !meshPending) {
        try {
          const obs = await this.d.payer.observe({ cogniKey: a.cogniKey });
          if (obs.found && obs.resource) {
            await this.emit(
              key,
              release,
              a,
              "create",
              "adopted_after_ambiguity",
              {
                dseq: obs.resource.externalName,
              }
            );
            a = await this.bindLease(key, release, a, obs.resource);
          } else if (obs.found) {
            // An effect exists under this key but names no resource yet: never re-create, never
            // settle it as absent. observeUnavailable bounds the wait (orphan_suspect).
            a = await this.observeUnavailable(
              key,
              release,
              a,
              "create",
              "planned create unresolved",
              new Error("existing effect has no resource")
            );
            recoveryPending = true;
          } else if (a.error?.startsWith("ambiguous")) {
            await this.failAttempt(
              key,
              release,
              a,
              "ambiguous create resolved to nothing; next ordinal"
            );
            return;
          } else if (a.unhealthySince) {
            // A healthy observe ends an `observe_unavailable` run: a later blip starts a new one, so
            // blips spread over a long unpaid wait never add up to `orphan_suspect` (bug.5585).
            a = await this.d.store.updateAttempt(a.id, {
              unhealthySince: null,
            });
          }
        } catch (error) {
          a = await this.observeUnavailable(
            key,
            release,
            a,
            "create",
            "planned create unresolved",
            error
          );
          recoveryPending = true;
        }
      }
    }
    // New admission cannot suppress native recovery. Missing publication holds the
    // owned allocation without qualification, traffic or another attempt.
    if (release.spec.artifactPlan) {
      try {
        await this.checkSelectedImages(release.spec);
      } catch (error) {
        if (error instanceof DependencyNotReady) {
          await this.emit(key, release, a, "dependency", "waiting", {
            reason: error.message,
          });
          return;
        }
        if (error instanceof InvalidArtifactSet) {
          await this.persistAdmissionRefusal(release, error);
          const refused = await this.d.store.getRelease(release.id);
          if (!refused?.admissionRefusal)
            throw new Error("admission refusal readback missing");
          await this.drive(key, refused, a, blue, freshAttempt);
          return;
        }
        throw error;
      }
    }
    if (recoveryPending) return;
    if (a.phase === "planned") a = await this.doCreate(key, release, a, blue);
    if (a.phase === "created") a = await this.awaitLease(key, release, a, blue);
    if (a.phase === "proving") a = await this.prove(key, release, a);
    if (a.phase === "proven") await this.cutover(key, release, a, blue);
  }

  // ---- create ---------------------------------------------------------------------------------

  /**
   * The env (and placement policy) one create needs. A node APP of a non-operator node gets the SAME env
   * the Crossplane lane rendered, with OpenBao as custodian (`nodeAppEnv`); then `RELEASE_SHA`; then
   * its declared state bindings, which win (CD2). Anything that cannot be resolved is
   * `DependencyNotReady`: no attempt row, no paid create, retried next tick (NO_HALF_ENV).
   */
  private async resolveEnv(
    key: WorkloadKey,
    release: ReleaseRow,
    transport: SubstrateTransport = "egress",
    exclusiveEpoch?: number | undefined,
    /** The attempt being created (`doCreate` only). Absent for a pre-attempt probe: no identity env then. */
    attemptId?: string | undefined
  ): Promise<ResolvedRuntime> {
    const w = release.spec;
    const refusal = this.d.httpAdmissionRefusal;
    if (w.kind === "app" && refusal) throw new DependencyNotReady(refusal);
    const env: Record<string, string> = {};
    // The release pins the node's manifest set (CD3); a non-node app (the operator's own) uses it as is.
    let requiredCountryCodes: readonly string[] =
      w.kind === "app" ? (w.placement?.requiredCountryCodes ?? []) : [];
    let nodeApp = false;
    let companionEnvs: Record<string, Record<string, string>> = {};
    let substratePorts: readonly number[] = [];
    const scopedEpoch = w.exclusive ? exclusiveEpoch : undefined;
    if (w.kind === "app") {
      const node = await this.nodeAppRuntime(
        key,
        release,
        transport,
        scopedEpoch,
        attemptId
      );
      if (node) {
        Object.assign(env, node.env);
        requiredCountryCodes = node.requiredCountryCodes;
        nodeApp = node.nodeApp;
        companionEnvs = node.companionEnvs ?? {};
        substratePorts = node.substratePorts ?? [];
      }
      Object.assign(env, releaseIdentityEnv(release.sourceSha));
    }
    if (w.kind === "state") {
      env.POSTGRES_PASSWORD = await this.d.secrets.ensureStatePassword(key);
    }
    if (nodeApp && w.bindings.some((b) => b.env === "DOMAIN"))
      throw new DependencyNotReady(
        "DOMAIN is reserved for the operator issuer"
      );
    if (nodeApp && w.bindings.some((b) => b.env === APP_ALIAS_HOST_KEY))
      throw new DependencyNotReady(
        `${APP_ALIAS_HOST_KEY} is reserved for the operator's alias host identity`
      );
    // story.5036: a state binding is applied after nodeAppEnv, so it must not name a migrator key either.
    const ownedBinding = nodeApp
      ? w.bindings.find((b) => MIGRATION_OWNED_KEYS.has(b.env))
      : undefined;
    if (ownedBinding)
      throw new DependencyNotReady(
        `${ownedBinding.env} is reserved for the operator's database reset control`
      );
    // task.5519: exclusive handover keys are reserved across every workload (app, worker, operator).
    const exclusiveBinding = w.bindings.find((b) =>
      EXCLUSIVE_OWNED_KEYS.has(b.env)
    );
    if (exclusiveBinding)
      throw new DependencyNotReady(
        `${exclusiveBinding.env} is reserved for the operator's exclusive handover`
      );
    const states = [...new Set(w.bindings.map((b) => b.workload))];
    for (const stateName of states) {
      const stateKey = { ...key, workload: stateName };
      const desired = await this.d.store.getDesired(stateKey);
      const stateRelease = desired
        ? await this.d.store.getRelease(desired.releaseId)
        : undefined;
      const stateAttempts = await this.d.store.attemptsFor(stateKey);
      const live = stateAttempts.find((a) => a.phase === "active");
      const password = await this.d.secrets.getStatePassword(stateKey);
      if (!stateRelease || !live || !password)
        throw new DependencyNotReady(
          `state workload ${stateName} has no active lease or no password yet`
        );
      for (const b of resolveBinding(w, {
        name: stateName,
        endpoints: live.endpoints,
        password,
      }))
        env[b.env] = b.value;
    }
    for (const k of EXCLUSIVE_OWNED_KEYS) delete env[k];
    if (w.kind === "app" && scopedEpoch !== undefined) {
      Object.assign(env, exclusiveRuntimeEnv(scopedEpoch));
    }
    return {
      env,
      requiredCountryCodes,
      nodeApp,
      companionEnvs,
      substratePorts,
    };
  }

  private async nodeAppRuntime(
    key: WorkloadKey,
    release: ReleaseRow,
    transport: SubstrateTransport = "egress",
    exclusiveEpoch?: number | undefined,
    attemptId?: string | undefined
  ): Promise<
    | {
        env: Record<string, string>;
        requiredCountryCodes: string[];
        nodeApp: boolean;
        companionEnvs?: Record<string, Record<string, string>>;
        substratePorts?: readonly number[];
      }
    | undefined
  > {
    const rt = this.d.runtime;
    // ROUTE_BINDINGS (task.5560): only the node-app env resolves route bindings; a lane without it waits, never drops them.
    const unresolvedRouteBindings = release.spec.routeBindings?.length
      ? new DependencyNotReady(
          "route bindings need the node-app runtime; this lane has none"
        )
      : undefined;
    if (!rt) {
      if (release.spec.companions?.length)
        throw new DependencyNotReady(
          "private companions require scoped runtime secrets"
        );
      if (unresolvedRouteBindings) throw unresolvedRouteBindings;
      return undefined;
    }
    const w = release.spec;
    const entry = await rt.catalog.entryFor(key.nodeId);
    if (!entry)
      throw new DependencyNotReady(
        `node ${key.nodeId} is not in this operator image's catalog; its runtime env and placement cannot be resolved`
      );
    if (entry.slug === OPERATOR_NODE_SLUG) {
      if (unresolvedRouteBindings) throw unresolvedRouteBindings;
      return undefined;
    }
    const publicHost = publicHostOf(w);
    if (!publicHost)
      throw new DependencyNotReady(
        `app workload ${w.name} declares no public host`
      );
    let policy: ReturnType<typeof nodeCatalogPolicy>;
    try {
      policy = nodeCatalogPolicy(entry.row, key.env);
    } catch (error) {
      throw new DependencyNotReady(`catalog policy: ${errText(error)}`);
    }
    // ONE_PLACEMENT_WRITER (CD4, story.5141): the record refuses both sources; this backstop covers a
    // catalog cell an operator deploy added after the record. Wait unpaid and say why.
    const declaredCountries = w.placement?.requiredCountryCodes;
    if (declaredCountries && catalogDeclaresPlacement(entry.row, key.env))
      throw new DependencyNotReady(placementConflictMessage(key.env));
    const requiredCountryCodes = [
      ...(declaredCountries ?? policy.requiredCountryCodes),
    ];
    if (w.runtimeProfile === "worker") {
      if (unresolvedRouteBindings) throw unresolvedRouteBindings;
      // WORKER_GETS_ITS_OWN_SECRETS_ONLY (task.5272): no node-app profile, no substrate, no database.
      let workerBucket: Readonly<Record<string, string>>;
      try {
        workerBucket = await rt.secrets.read(
          key.env,
          entry.slug,
          w.secretKeys ?? []
        );
      } catch (error) {
        if (error instanceof NodeRuntimeSecretsError)
          throw new DependencyNotReady(nodeRuntimeSecretsWait(error));
        throw error;
      }
      try {
        return {
          env: workerEnv({
            env: key.env,
            sourceSha: release.sourceSha,
            port: w.port,
            secretKeys: w.secretKeys ?? [],
            secrets: workerBucket,
            ...(w.exclusive && exclusiveEpoch !== undefined
              ? { exclusiveEpoch }
              : {}),
          }),
          requiredCountryCodes,
          nodeApp: false,
        };
      } catch (error) {
        throw new DependencyNotReady(errText(error));
      }
    }
    const boundEnvNames = w.bindings.map((b) => b.env);
    let bucket: Readonly<Record<string, string>>;
    try {
      bucket = await rt.secrets.read(key.env, entry.slug, [
        ...new Set([
          ...nodeAppSecretKeys(w.secretKeys, boundEnvNames),
          ...(w.companions ?? []).flatMap((c) => c.secretKeys ?? []),
        ]),
      ]);
    } catch (error) {
      if (error instanceof NodeRuntimeSecretsError)
        throw new DependencyNotReady(nodeRuntimeSecretsWait(error));
      throw error;
    }
    // ONE derivation (CD2, task.5432): the SAME input gives the env and the substrate binding, so the mesh
    // grant and the `cogni-substrate` listeners are exactly the ports the env reaches (HR 3).
    const substrate = {
      transport,
      substrateHost: rt.substrateHost,
      substrateAddresses:
        transport === "mesh" ? await this.substrateAddresses() : [],
      secretKeys: w.secretKeys,
      secrets: bucket,
      boundEnvNames,
    };
    // task.5539: an attempt of an opted-in app gets its identity. A missing root or issuer refuses the create
    // (`selection_root_missing`), never a half env; an app that did not opt in is untouched.
    let workloadSelection: NodeAppWorkloadSelection | undefined;
    if (w.selection) {
      // Checked by the pre-attempt probe too (no attempt id yet): the release waits unpaid, with no attempt row.
      if (!rt.workloadIdentityRoot || !rt.selectionDomain)
        throw new DependencyNotReady("selection_root_missing");
    }
    if (
      w.selection &&
      attemptId &&
      rt.workloadIdentityRoot &&
      rt.selectionDomain
    ) {
      workloadSelection = {
        attemptId,
        domain: rt.selectionDomain,
        token: mintWorkloadToken(rt.workloadIdentityRoot, {
          nodeId: key.nodeId,
          env: key.env,
          workload: key.workload,
          attemptId,
        }),
      };
    }
    try {
      return {
        env: nodeAppEnv({
          env: key.env,
          slug: entry.slug,
          nodeId: key.nodeId,
          sourceSha: release.sourceSha,
          publicHost,
          aliasHosts: aliasHostsOf(w),
          routeBindings: w.routeBindings,
          operatorDomain: rt.operatorDomain,
          port: w.port,
          // story.5036: an explicit reset request is the release itself; the migrator resets once per id.
          ...(w.resetRequested ? { resetRequestId: release.id } : {}),
          // A test env shares the node's candidate database: it never carries a reset binding.
          ...(isTestEnvKey(key.workload) ? { testEnv: true } : {}),
          databasePoolLimits: policy.databasePoolLimits,
          ...(rt.metricsTokenRoot
            ? {
                metricsToken: deriveLeaseMetricsToken(
                  rt.metricsTokenRoot,
                  key.nodeId,
                  key.env
                ),
              }
            : {}),
          ...(rt.metricsReadDomain
            ? { metricsReadDomain: rt.metricsReadDomain }
            : {}),
          ...(workloadSelection ? { workloadSelection } : {}),
          ...(w.exclusive && exclusiveEpoch !== undefined
            ? { exclusiveEpoch }
            : {}),
          ...substrate,
        }),
        substratePorts: nodeAppSubstrateBinding(substrate)?.ports ?? [],
        requiredCountryCodes,
        nodeApp: true,
        companionEnvs: Object.fromEntries(
          (w.companions ?? []).map((c) => [
            c.name,
            workerEnv({
              env: key.env,
              sourceSha: release.sourceSha,
              port: c.port,
              secretKeys: c.secretKeys ?? [],
              secrets: bucket,
            }),
          ])
        ),
      };
    } catch (error) {
      throw new DependencyNotReady(errText(error));
    }
  }

  /**
   * HAIRPIN_RULE: providers a new app attempt must NOT land on — blue's provider and every RETIRING
   * attempt's provider (two leases on one ingress cannot both claim a host; a retiring lease keeps its
   * claim until `old_closed`, story.5174) and the provider of every BOUND state workload's active lease (an
   * app cannot reach a state lease's public forwarded port on its own provider: production canary v2
   * served /version but /readyz was 503 db_unreachable). With `withFailedTries` (a new create only), also
   * the provider of every earlier attempt of THIS release that failed or was lost AFTER binding a lease
   * (proof_timeout, failed proof, lease lost): a provider whose egress is not admitted must not be
   * retried (bug.5569). A refused create bound no provider, so it adds none. Also with `withFailedTries`,
   * the FLEET_HOST_MEMORY (bug.5586) and the LANE MEMORY (story.5137): see `rememberedStrikes`. Deduped,
   * blue first, capped at the wire's 16. `fleet` and `remembered` name which entries came from each memory
   * and `fleetConfirmedBy` maps each fleet entry to the release that confirmed it (for the one log line).
   */
  private async exclusion(
    key: WorkloadKey,
    release: ReleaseRow,
    blue: AttemptRow | undefined,
    withFailedTries: boolean
  ): Promise<{
    providers: string[];
    remembered: string[];
    fleet: string[];
    fleetConfirmedBy: Record<string, string>;
  }> {
    const w = release.spec;
    const laneAll = await this.d.store.attemptsFor(key);
    const providers: (string | undefined)[] = [
      blue?.provider,
      ...hostHolders(laneAll, blue),
    ];
    for (const stateName of new Set(w.bindings.map((b) => b.workload))) {
      const stateAttempts = await this.d.store.attemptsFor({
        ...key,
        workload: stateName,
      });
      providers.push(stateAttempts.find((a) => a.phase === "active")?.provider);
    }
    const lane = withFailedTries ? laneAll : [];
    for (const a of lane)
      if (
        a.releaseId === release.id &&
        (a.phase === "failed" || a.phase === "lost") &&
        a.provider
      )
        providers.push(a.provider);
    const base = [
      ...new Set(providers.filter((p): p is string => Boolean(p))),
    ].slice(0, MAX_EXCLUDED_PROVIDERS);
    if (!withFailedTries)
      return {
        providers: base,
        remembered: [],
        fleet: [],
        fleetConfirmedBy: {},
      };
    const admitted =
      w.kind === "app"
        ? (this.d.config.appProviders ?? []).slice(0, MAX_ALLOWED_PROVIDERS)
        : [];
    const since = this.d.clock.now() - STRIKE_MEMORY_MS;
    // A state workload is reached by forwarded port, never by host: host routing says nothing about it.
    const fleetStruck =
      w.kind === "app"
        ? await this.d.store.hostNotRoutedProviders(
            new Date(since),
            MAX_EXCLUDED_PROVIDERS
          )
        : [];
    // Fleet first (a host the provider does not route can never prove), newest strike first; the lane's
    // memory only fills what is left under the wire's 16.
    const { fleet, remembered } = this.rememberedStrikes(
      lane,
      base,
      admitted,
      since,
      fleetStruck.map((s) => s.provider),
      MAX_EXCLUDED_PROVIDERS - base.length
    );
    const fleetConfirmedBy: Record<string, string> = {};
    for (const s of fleetStruck)
      if (fleet.includes(s.provider))
        fleetConfirmedBy[s.provider] = s.confirmingReleaseId;
    return {
      providers: [...base, ...fleet, ...remembered],
      remembered,
      fleet,
      fleetConfirmedBy,
    };
  }

  /**
   * Provider memory for a new create. Two sources, read from the attempts store (a struck attempt keeps
   * its provider and its error):
   *  - FLEET_HOST_MEMORY (bug.5586): `fleetStruck`, every provider that failed `host_not_routed` on ANY
   *    lane of this store (every node, env and workload) since `since`, after ONE strike, but only when
   *    the strike is CONFIRMED: the same release served on a different provider, so the app serves its
   *    host and the 404 was that provider's ingress (2026-11-06: one provider won the auction and burned
   *    attempt 1 on every node). An unconfirmed strike (a broken build 404s on every provider) never
   *    leaves its lane.
   *  - LANE_MEMORY (story.5137): a provider struck `proof_timeout` or `host_not_routed` on THIS lane
   *    (node + env + workload) at least `STRIKE_MEMORY_MIN` times since `since`, across releases. Without
   *    it every release re-tries the same dead provider (candidate-a 2026-11-05).
   * NO LOCKOUT: neither memory ever names
   *  - the lane's most recent served provider (newest active, retiring, retired or lost attempt: blue, or
   *    the blue a lost lease left behind), so HAIRPIN_RULE alone decides blue;
   *  - any provider that served this lane (same phases) in the window;
   *  - the last admitted provider (`appProviders`) not already excluded: with an allowlist, memory alone
   *    never empties it. With NO allowlist (production today: open market) there is no such floor; memory
   *    cannot see bids, so that case rests on the two rules above and, for the fleet, on confirmation.
   * Entries already excluded are not repeated. At most `room` entries, fleet first in the order given.
   */
  private rememberedStrikes(
    lane: readonly AttemptRow[],
    already: readonly string[],
    admitted: readonly string[],
    since: number,
    fleetStruck: readonly string[],
    room: number
  ): { fleet: string[]; remembered: string[] } {
    const servedPhase = (a: AttemptRow) => SERVED_PHASES.includes(a.phase);
    const served = new Set<string>();
    const newestServed = lane.find(servedPhase)?.provider;
    if (newestServed) served.add(newestServed);
    for (const a of lane)
      if (a.provider && servedPhase(a) && a.updatedAt.getTime() >= since)
        served.add(a.provider);
    const counts = new Map<string, number>();
    for (const a of lane)
      if (
        a.provider &&
        a.updatedAt.getTime() >= since &&
        STRIKE_MEMORY_ERROR.test(a.error ?? "")
      )
        counts.set(a.provider, (counts.get(a.provider) ?? 0) + 1);
    const open = new Set(admitted.filter((p) => !already.includes(p)));
    const taken = new Set<string>();
    const take = (p: string): boolean => {
      if (taken.size >= room || served.has(p) || already.includes(p))
        return false;
      if (taken.has(p)) return false;
      if (open.has(p)) {
        if (open.size === 1) return false; // the last admitted candidate stays open
        open.delete(p);
      }
      taken.add(p);
      return true;
    };
    const fleet = fleetStruck.filter(take);
    const remembered = [...counts]
      .filter(([, n]) => n >= STRIKE_MEMORY_MIN)
      .map(([p]) => p)
      .filter(take);
    return { fleet, remembered };
  }

  /** New effects use current fleet authority; recorded hosts are never retargeted. */
  private async assertNewAppHost(
    key: WorkloadKey,
    release: ReleaseRow
  ): Promise<void> {
    const w = release.spec;
    const hosts = publicHostsOf(w);
    const host = hosts[0];
    if (!host) return;
    const aliases = aliasHostsOf(w);
    const edge = this.d.edge;
    if (!edge)
      throw new Error(this.d.httpAdmissionRefusal ?? "edge_not_configured");
    try {
      if (
        hosts.some((h, i) => hosts.slice(i + 1).some((o) => sameHostname(h, o)))
      )
        throw new Error("public hosts must be unique");
      for (const h of hosts) edge.assertHost(h);
      if (aliases.length > 0 && w.runtimeProfile === "worker")
        throw new Error("worker workloads may not declare alias hosts");
      if (this.d.runtime) {
        const owner = await this.d.runtime.catalog.entryFor(key.nodeId);
        const worker = owner
          ? siblingLabel({
              binding: edge.binding,
              host,
              env: key.env,
              slug: owner.slug,
              workload: w.name,
              worker: w.runtimeProfile === "worker",
            })
          : undefined;
        if (
          !owner ||
          !isFleetOwnedRow(owner.row, edge.binding.fleetOwner) ||
          !hostOwnedBy(edge.binding, host, key.env, owner.slug, worker)
        )
          throw new Error(
            `${host} is not the host node ${owner?.slug ?? key.nodeId} may claim in ${key.env}`
          );
        const catalogSlugs = await this.d.runtime.catalog.slugs();
        const refusal =
          worker === undefined
            ? undefined
            : workerHostRefusal({
                binding: edge.binding,
                host,
                env: key.env,
                slug: owner.slug,
                workload: worker,
                catalogSlugs,
              });
        if (refusal) throw new Error(refusal);
        for (const other of catalogSlugs) {
          if (other === owner.slug) continue;
          for (const env of HOST_ENVS)
            if (hostOwnedBy(edge.binding, host, env, other))
              throw new Error(`${host} belongs to node ${other}`);
        }
        if (aliases.length > 0) {
          if (worker !== undefined)
            throw new Error(
              "only the node's primary app workload may declare alias hosts"
            );
          for (const alias of aliases) {
            const aliasRefusal = aliasHostRefusal({
              binding: edge.binding,
              host: alias,
              env: key.env,
              slug: owner.slug,
              catalogSlugs,
            });
            if (aliasRefusal) throw new Error(aliasRefusal);
          }
        }
      }
    } catch (error) {
      throw new Error(`edge_host_refused: ${errText(error)}`);
    }
    await edge.assertZoneIdentity();
    // Reuse the existing by-name read: protected or ambiguous native records refuse before payment.
    for (const h of hosts) await edge.current(h);
  }

  private async doCreate(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    blue: AttemptRow | undefined
  ): Promise<AttemptRow> {
    // WALLET_WAIT_IS_NOT_AN_ATTEMPT: read the wallet wait start before any writer (mesh prep, the
    // dispatch marker) replaces the error; the busy branch below writes it back.
    const busySince = walletBusySince(attempt);
    const unfundedSince = accountUnfundedSince(attempt);
    const refusal = this.d.httpAdmissionRefusal;
    if (release.spec.kind === "app" && refusal) {
      await this.emit(key, release, attempt, "dependency", "waiting", {
        reason: refusal,
      });
      return attempt;
    }
    const w = release.spec;
    if (release.admissionRefusal)
      return this.failAttempt(
        key,
        release,
        attempt,
        release.admissionRefusal.reason,
        { createEnded: true }
      );

    if (w.exclusive && attempt.exclusiveEpoch === undefined)
      return this.failAttempt(
        key,
        release,
        attempt,
        "exclusive_epoch_missing: exclusive workload attempt has no allocated exclusiveEpoch",
        { createEnded: true }
      );

    let runtime: ResolvedRuntime;
    try {
      await this.assertNewAppHost(key, release);
      runtime = await this.resolveEnv(
        key,
        release,
        attempt.transport ?? "egress",
        w.exclusive ? attempt.exclusiveEpoch : undefined,
        attempt.id
      );
    } catch (error) {
      return this.failAttempt(key, release, attempt, errText(error), {
        createEnded: true,
      });
    }
    let meshCompanions: MeshCompanionService[] | undefined;
    if (attempt.transport === "mesh") {
      const prepared = await this.prepareMeshAttempt(
        key,
        release,
        attempt,
        runtime
      );
      if (prepared.kind === "pending") return prepared.attempt;
      if (prepared.kind === "failed")
        return this.failAttempt(
          key,
          release,
          prepared.attempt,
          prepared.reason,
          {
            createEnded: true,
          }
        );
      attempt = prepared.attempt;
      meshCompanions = prepared.services;
    }

    const {
      providers: excludeProviders,
      remembered,
      fleet,
      fleetConfirmedBy,
    } = await this.exclusion(key, release, blue, true);
    // Repeated on every create retry (a busy wallet retries each tick): one line per minute per attempt.
    if (excludeProviders.length > 0)
      await this.emitGrace(key, release, attempt, "providers_excluded", "ok", {
        providers: excludeProviders,
        remembered,
        fleetExcluded: fleet,
        fleetConfirmedBy,
        reason:
          excludeProviders.join(",") +
          (fleet.length > 0
            ? ` (fleet host_not_routed: ${fleet
                .map((p) => `${p} confirmed by release ${fleetConfirmedBy[p]}`)
                .join(",")})`
            : "") +
          (remembered.length > 0 ? ` (memory: ${remembered.join(",")})` : ""),
      });
    // Placement for APPS only: the interim egress-admitted provider set and the node's catalog
    // country policy. A state workload is never constrained by either.
    const allowProviders =
      w.kind === "app"
        ? (this.d.config.appProviders ?? []).slice(0, MAX_ALLOWED_PROVIDERS)
        : [];
    const requiredCountryCodes =
      w.kind === "app" ? runtime.requiredCountryCodes : [];
    if (allowProviders.length > 0 || requiredCountryCodes.length > 0)
      await this.emitGrace(
        key,
        release,
        attempt,
        "placement_constrained",
        "ok",
        {
          providers: allowProviders,
          reason: `allow=${allowProviders.length} countries=${requiredCountryCodes.join(",") || "none"}`,
        }
      );
    // ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT: while the fleet latch is set, only one create per probe interval
    // reaches the payer. The rest wait unpaid, before the dispatch marker, and are never observed or failed.
    const latch = this.accountUnfunded;
    if (latch) {
      const now = this.d.clock.now();
      if (now - latch.lastProbeAt < ACCOUNT_UNFUNDED_PROBE_MS)
        return this.waitForFunds(
          key,
          release,
          attempt,
          unfundedSince ?? latch.since,
          "account unfunded: waiting for the next probe",
          latch.lastRefusedAt
        );
      latch.lastProbeAt = now; // this create is the probe: set before the await so peers wait
    }
    // Durable before native IO: runner loss cannot make a paid call look never-paid. The actuator can
    // outlive this sequencer process, so the marker opens the same in-flight grace as a transport failure.
    attempt = await this.d.store.updateAttempt(attempt.id, {
      error: ambiguousMarker("network", this.d.clock.now()),
    });
    try {
      const resource = await this.d.payer.create({
        cogniKey: attempt.cogniKey,
        environment: release.env,
        identity: buildIdentity({
          nodeId: key.nodeId,
          releaseId: release.id,
          attempt: attempt.attempt,
        }),
        spec: toPayerSpec(w, runtime.env, {
          requiredCountryCodes,
          nodeApp: runtime.nodeApp,
          companionEnvs: runtime.companionEnvs,
          meshCompanions,
        }),
        ...(excludeProviders.length > 0 ? { excludeProviders } : {}),
        ...(allowProviders.length > 0 ? { allowProviders } : {}),
      });
      this.accountUnfunded = undefined; // the account funded a deployment: the ONLY clear
      return this.bindLease(key, release, attempt, resource);
    } catch (error) {
      if (
        error instanceof PayerError &&
        error.code === "account_unfunded" &&
        error.definitive &&
        !error.ambiguous
      )
        return this.waitForFunds(
          key,
          release,
          attempt,
          unfundedSince ?? this.d.clock.now(),
          error.message,
          this.d.clock.now()
        );
      // Any other answer (a busy wallet, network, ledger, another refusal) proves nothing about funds:
      // the fleet latch stays, so a peer's reply cannot cause a probe burst or a fresh first-refusal page.
      if (error instanceof PayerError) {
        if (error.code === "wallet_allocation_blocked") {
          // WALLET_WAIT_IS_NOT_AN_ATTEMPT: the slot was busy and this key claimed nothing. The attempt
          // waits unpaid and retries next tick; a wait never fails or parks it. The wait start is the
          // first busy reply, kept in the marker so a restart does not reset it.
          const now = this.d.clock.now();
          const since = busySince ?? now;
          const waitedMs = now - since;
          const waiting = await this.d.store.updateAttempt(attempt.id, {
            error: `${WALLET_BUSY_PREFIX}${since}`,
          });
          await this.emitGrace(key, release, waiting, "create", "wallet_busy", {
            waitedMs,
          });
          if (waitedMs >= this.d.config.walletWaitMs)
            await this.alert(key, release, waiting, "wallet_wait_exceeded", {
              waitedMs,
              reason: error.message,
            });
          return waiting;
        }
        if (error.ambiguous) {
          const marked = await this.d.store.updateAttempt(attempt.id, {
            // A transport-level failure stamps WHEN it happened: the in-flight grace window is anchored
            // to that moment, not to the (possibly much older) attempt row.
            error: ambiguousMarker(error.code, this.d.clock.now()),
          });
          await this.emit(key, release, marked, "create", "ambiguous", {
            code: error.code,
          });
          // Resolve now; on a failed read the marker makes the next tick resolve first.
          await this.drive(key, release, marked, blue);
          return (
            (await this.d.store.attemptsFor(key)).find(
              (a) => a.id === marked.id
            ) ?? marked
          );
        }
        return this.refuseCreate(
          key,
          release,
          attempt,
          `${error.code}: ${error.message}`,
          error.definitive
        );
      }
      // Any other throw from create is also never replayed under this key (observe guards orphans).
      return this.refuseCreate(key, release, attempt, errText(error));
    }
  }

  /**
   * ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): park the attempt `planned` and unpaid with its durable
   * marker (`since` is its FIRST refusal, kept across restarts), latch the fleet, and page once on the first
   * refusal and then every 10 min. Never fails, strikes or parks; the next tick retries (one probe per 60 s).
   */
  private async waitForFunds(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    since: number,
    reason: string,
    /** When the account last refused a create: now for a probe's own refusal, else the latch's last one. */
    refusedAt: number
  ): Promise<AttemptRow> {
    const now = this.d.clock.now();
    // `last@` refreshes only when the account is actually asked (once per probe interval), never per tick.
    const marker = `${ACCOUNT_UNFUNDED_PREFIX}${since};last@${refusedAt}`;
    const waiting =
      attempt.error === marker
        ? attempt
        : await this.d.store.updateAttempt(attempt.id, { error: marker });
    let latch = this.accountUnfunded;
    const first = latch === undefined;
    if (!latch) {
      latch = {
        since: now,
        lastProbeAt: now,
        lastRefusedAt: now,
        lastAlertAt: undefined,
        workloads: new Map(),
      };
      this.accountUnfunded = latch;
    }
    latch.lastRefusedAt = Math.max(latch.lastRefusedAt, refusedAt);
    latch.workloads.set(`${key.nodeId}/${key.workload}`, now);
    const waitedMs = now - since;
    await this.emitGrace(key, release, waiting, "create", "account_unfunded", {
      waitedMs,
    });
    if (
      first ||
      latch.lastAlertAt === undefined ||
      now - latch.lastAlertAt >= ALERT_THROTTLE_MS
    ) {
      latch.lastAlertAt = now;
      const affected = [...latch.workloads]
        .filter(([, seen]) => now - seen < ALERT_THROTTLE_MS)
        .map(([w]) => w)
        .sort()
        .slice(0, 50);
      await this.record("error", "node_deploy_alert", waiting, {
        component: "node-deploy-sequencer",
        env: this.d.config.environment,
        nodeId: key.nodeId,
        workload: key.workload,
        releaseId: release.id,
        attempt: waiting.attempt,
        step: "alert",
        outcome: "account_unfunded",
        sourceSha: release.sourceSha,
        unfundedSince: new Date(latch.since).toISOString(),
        waitedMs,
        affectedWorkloads: affected,
        reason: reason.slice(0, 300),
      });
    }
    return waiting;
  }

  /**
   * Persist the refusal BEFORE failAttempt, so a deferred failAttempt is never followed by a replay.
   * Every refusal then runs the ONE cleanup chain (ORPHAN_GUARD in failAttempt): observe by key, a found
   * lease is bound, closed and confirmed, nothing found is `failed`. The payer's observe is also what
   * settles or releases the actuator's receipt, so skipping it would strand the wallet slot or leave a
   * phantom `allocated` record (bug.5569). DEFINITIVE_REFUSAL: `definitive` only proves the create is no
   * longer in flight, so the in-flight grace is skipped; the chain itself is never skipped.
   */
  private async refuseCreate(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    text: string,
    definitive = false
  ): Promise<AttemptRow> {
    // The native bounded excluded-bidder summary precedes diagnostic text and survives this cap.
    const error = `${REFUSED_PREFIX}${text}`.slice(0, ERROR_TEXT_MAX);
    const refused = await this.d.store.updateAttempt(attempt.id, { error });
    return this.failAttempt(key, release, refused, refused.error ?? "", {
      createEnded: definitive,
    });
  }

  /**
   * An unbound attempt's `observe` threw. Wait, but only `observeUnavailableMs` since the FIRST failure
   * (kept in `unhealthySince`, which has no other meaning on an attempt that never bound a lease). Past
   * the bound the attempt is failed `orphan_suspect:` and alerted, unblocking the release. We never claim
   * the lease is closed: the key may still own one, and the alert names it for a human.
   */
  private async observeUnavailable(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    step: string,
    context: string,
    error: unknown
  ): Promise<AttemptRow> {
    const now = this.d.clock.now();
    const since = attempt.unhealthySince;
    if (!since) {
      const marked = await this.d.store.updateAttempt(attempt.id, {
        unhealthySince: new Date(now),
      });
      await this.emit(key, release, marked, step, "observe_unavailable", {
        error: errText(error),
      });
      return marked;
    }
    if (now - since.getTime() < this.d.config.observeUnavailableMs) {
      await this.emit(key, release, attempt, step, "observe_unavailable", {
        error: errText(error),
      });
      return attempt;
    }
    // A refused create is not an orphan (bug.5567): it keeps its plain `create refused:` reason, so the
    // no-replay rail still sees it. The alert below still fires.
    const reason = (
      context.startsWith(REFUSED_PREFIX)
        ? `${context}; observe unavailable since ${since.toISOString()}: ${errText(error)}`
        : `orphan_suspect: ${context}; observe unavailable since ${since.toISOString()}: ${errText(error)}`
    ).slice(0, ERROR_TEXT_MAX);
    const failed = await this.d.store.updateAttempt(attempt.id, {
      phase: "failed",
      error: reason,
      unhealthySince: null,
    });
    await this.emit(key, release, failed, "attempt_failed", "failed", {
      reason,
    });
    await this.alert(key, release, failed, "orphan_suspect", {
      reason,
      cogniKey: failed.cogniKey,
    });
    return failed;
  }

  /**
   * A dispatched or unmarked legacy create may still be working. The window starts at dispatch or
   * transport failure; an unstamped marker or legacy planned row uses its creation time.
   */
  private createMayStillBeInFlight(attempt: AttemptRow): boolean {
    if (attempt.externalName) return false;
    const failedAt =
      networkFailureAt(attempt) ??
      (attempt.phase === "planned" && !attempt.error
        ? attempt.createdAt.getTime()
        : undefined);
    return (
      failedAt !== undefined &&
      this.d.clock.now() - failedAt < this.d.config.inflightGraceMs
    );
  }

  /** The grace-window logs repeat every tick, so they are written once per 60 s per attempt and kind. */
  private emitGrace(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    step: string,
    outcome: string,
    extra: Record<string, unknown>
  ): Promise<void> {
    const now = this.d.clock.now();
    const k = `${attempt.id}/${step}/${outcome}`;
    const last = this.lastGraceLogAt.get(k);
    if (last !== undefined && now - last < GRACE_LOG_THROTTLE_MS)
      return Promise.resolve();
    this.lastGraceLogAt.set(k, now);
    return this.emit(key, release, attempt, step, outcome, extra);
  }

  private async bindLease(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    resource: {
      externalName: string;
      endpoints: readonly string[];
      providerAccount: string | undefined;
    }
  ): Promise<AttemptRow> {
    const patch: AttemptPatch = {
      phase: "created",
      externalName: resource.externalName,
      endpoints: resource.endpoints,
      error: null,
      // An observe-unavailable clock (unbound attempt) must not read as an unhealthy-lease clock.
      unhealthySince: null,
      leasedAt: new Date(this.d.clock.now()),
      ...(resource.providerAccount
        ? { provider: resource.providerAccount }
        : {}),
    };
    const next = await this.d.store.updateAttempt(attempt.id, patch);
    await this.emit(key, release, next, "created", "ok", {
      dseq: resource.externalName,
      provider: resource.providerAccount,
    });
    return next;
  }

  // ---- lease ready ----------------------------------------------------------------------------

  /** ONE observe per tick (STEP_NEVER_WAITS): not ready yet = still `created`, observed again next tick. */
  private async awaitLease(
    key: WorkloadKey,
    release: ReleaseRow,
    a: AttemptRow,
    blue: AttemptRow | undefined
  ): Promise<AttemptRow> {
    const w = release.spec;
    const leasedAt = (a.leasedAt ?? a.createdAt).getTime();
    let obs: Awaited<ReturnType<PayerPort["observe"]>>;
    try {
      obs = await this.d.payer.observe({
        cogniKey: a.cogniKey,
        ...(a.externalName ? { externalName: a.externalName } : {}),
      });
    } catch (error) {
      await this.emit(key, release, a, "lease_ready", "observe_error", {
        error: errText(error),
      });
      obs = { found: true };
    }
    const r = obs.resource;
    if (obs.found === false || r?.state === "closed")
      return this.failAttempt(key, release, a, "lease_closed_before_ready");
    if (r) {
      if (
        r.providerAccount &&
        (r.providerAccount === blue?.provider ||
          hostHolders(await this.d.store.attemptsFor(key), blue).includes(
            r.providerAccount
          ))
      ) {
        // NOT_BLUES_PROVIDER: two leases on one provider ingress cannot both claim one host. A retiring
        // lease still claims it, so its provider counts as blue's (story.5174).
        await this.strike(key, release, a, "same_provider_as_blue");
        return this.failAttempt(key, release, a, "same_provider_as_blue");
      }
      const usable =
        w.kind === "app"
          ? ingressHostOf(r.endpoints, publicHostsOf(w)) !== undefined
          : tryForwarded(r.endpoints);
      if (r.state === "active" && usable) {
        const next = await this.d.store.updateAttempt(a.id, {
          phase: "proving",
          endpoints: r.endpoints,
          ...(r.providerAccount ? { provider: r.providerAccount } : {}),
        });
        await this.emit(key, release, next, "lease_active", "ok", {
          endpoints: r.endpoints,
          provider: r.providerAccount,
        });
        return next;
      }
    }
    if (this.d.clock.now() - leasedAt >= this.d.config.leaseReadyMs)
      return this.failAttempt(key, release, a, "lease_not_ready");
    return a;
  }

  // ---- prove ----------------------------------------------------------------------------------

  /** ONE proof round per tick (STEP_NEVER_WAITS); the in-memory watch is dropped once it leaves `proving`. */
  private async prove(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow
  ): Promise<AttemptRow> {
    const next = await this.proveOnce(key, release, attempt);
    if (next.phase !== "proving") this.proofWatch.delete(attempt.id);
    return next;
  }

  /**
   * `/version`, then `/readyz`, then qualify, each bounded by its own port timeout. Not passing yet and
   * inside its bounds = the attempt is returned still `proving` and the next tick probes again.
   */
  private async proveOnce(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow
  ): Promise<AttemptRow> {
    const w = release.spec;
    const deadline =
      (attempt.leasedAt ?? attempt.createdAt).getTime() + this.d.config.proofMs;
    let last = "no probe yet";
    // HOST_NOT_ROUTED: `notRoutedSince` starts an unbroken run of `/version` 404s from the provider ingress.
    let watch = this.proofWatch.get(attempt.id);
    if (!watch) {
      if (this.proofWatch.size > 500) this.proofWatch.clear(); // bounded; a reset only delays
      watch = { lastNote: this.d.clock.now() };
      this.proofWatch.set(attempt.id, watch);
    }
    if (w.kind === "app") {
      const hosts = publicHostsOf(w);
      const ingress = ingressHostOf(attempt.endpoints, hosts);
      const health = w.health;
      if (ingress && hosts.length > 0 && health) {
        const versions = await Promise.all(
          hosts.map(async (h) => ({
            host: h,
            res: await this.d.probe.hostRouted(ingress, h, health.version),
          }))
        );
        const versionFails = versions.filter(
          (x) =>
            x.res.status !== 200 || buildShaOf(x.res.body) !== release.sourceSha
        );
        const onlyNotRouted =
          versionFails.length > 0 &&
          versionFails.every((x) => x.res.status === 404);
        watch.notRoutedSince = onlyNotRouted
          ? (watch.notRoutedSince ?? this.d.clock.now())
          : undefined;
        if (versionFails.length === 0) {
          const readies = await Promise.all(
            hosts.map(async (h) => ({
              host: h,
              res: await this.d.probe.hostRouted(ingress, h, health.ready),
            }))
          );
          const readyFail = readies.find((x) => x.res.status !== 200);
          if (!readyFail) {
            try {
              attempt = await this.qualify(release, attempt, "qualify");
            } catch (error) {
              await this.qualificationDiagnostic(
                key,
                release,
                attempt,
                "qualify",
                error
              );
              return this.failAttempt(
                key,
                release,
                attempt,
                `qualification_failed: ${asQualificationFailure(error).message}`
              );
            }
            const next = await this.d.store.updateAttempt(attempt.id, {
              phase: "proven",
            });
            await this.emit(key, release, next, "proven", "ok", {
              ingress,
              version: release.sourceSha,
              readyz: 200,
            });
            return next;
          }
          last =
            hosts.length === 1
              ? `readyz ${readyFail.res.status} ${readyFail.res.error ?? readyFail.res.body.slice(0, 80)}`
              : `readyz ${readyFail.host} ${readyFail.res.status} ${readyFail.res.error ?? readyFail.res.body.slice(0, 80)}`;
        } else {
          const first = versionFails[0];
          if (first)
            last =
              hosts.length === 1
                ? `version ${first.res.status} sha=${buildShaOf(first.res.body) ?? "none"} ${first.res.error ?? ""}`
                : `version ${first.host} ${first.res.status} sha=${buildShaOf(first.res.body) ?? "none"} ${first.res.error ?? ""}`;
        }
      }
    } else {
      const t = tryForwarded(attempt.endpoints);
      if (t && (await this.d.probe.tcpTls(t.host, t.port))) {
        const next = await this.d.store.updateAttempt(attempt.id, {
          phase: "proven",
        });
        await this.emit(key, release, next, "proven", "ok", {
          endpoint: `${t.host}:${t.port}`,
        });
        return next;
      }
      last = "tcp tls handshake not answered";
    }
    // A closed lease cannot become healthy: stop waiting.
    const closed = await this.isClosed(attempt);
    if (closed)
      return this.failAttempt(
        key,
        release,
        attempt,
        "lease_closed_while_proving"
      );
    const notRoutedSince = watch.notRoutedSince;
    if (
      notRoutedSince !== undefined &&
      this.d.clock.now() - notRoutedSince >= this.d.config.hostNotRoutedMs
    ) {
      // The provider ingress does not route our host: it can never pass. Close green through the
      // normal path (blue and the edge are untouched); its provider is excluded for this release.
      await this.strike(key, release, attempt, "host_not_routed");
      return this.failAttempt(
        key,
        release,
        attempt,
        `host_not_routed: ${last.trim()} for ${Math.round((this.d.clock.now() - notRoutedSince) / 1000)}s`
      );
    }
    if (this.d.clock.now() >= deadline) {
      await this.strike(key, release, attempt, "proof_timeout");
      return this.failAttempt(key, release, attempt, `proof_timeout: ${last}`);
    }
    if (this.d.clock.now() - watch.lastNote >= 60_000) {
      watch.lastNote = this.d.clock.now();
      await this.emit(key, release, attempt, "proving", "waiting", { last });
    }
    return attempt;
  }

  // ---- cutover --------------------------------------------------------------------------------

  private async cutover(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    blue: AttemptRow | undefined
  ): Promise<void> {
    const w = release.spec;
    const hosts = publicHostsOf(w);
    const host = hosts[0];
    if (w.kind === "app" && host) {
      const edge = this.d.edge;
      const ingress = ingressHostOf(attempt.endpoints, hosts);
      const refusal = this.d.httpAdmissionRefusal;
      if (!edge || refusal) {
        await this.emit(key, release, attempt, "dependency", "waiting", {
          reason: refusal ?? "edge_not_configured",
        });
        return;
      }
      if (!ingress) {
        await this.failAttempt(key, release, attempt, "edge_not_configured");
        return;
      }
      // STEP_NEVER_WAITS: a watch means THIS runner already moved the edge to green; a restart has none,
      // so it qualifies and points again (idempotent) and restarts the readback window (only a delay).
      // Whether the edge points at green is never taken from this memory: `rollBack` reads the edge.
      if (attempt.error?.startsWith(ROLLBACK_PENDING)) {
        // A decided rollback (durable) whose restore failed: retry only the restore, never the cutover.
        await this.rollBack(
          key,
          release,
          attempt,
          blue,
          hosts,
          ingress,
          attempt.error.slice(ROLLBACK_PENDING.length)
        );
        return;
      }
      let watch = this.cutoverWatch.get(attempt.id);
      let qualified = watch !== undefined;
      try {
        if (!watch) {
          await this.qualify(release, attempt, "readback");
          qualified = true;
          for (const h of hosts) {
            const rec = await edge.point(h, ingress);
            await this.emit(key, release, attempt, "edge_moved", "ok", {
              host: h,
              record: rec.id,
              target: rec.content,
            });
          }
          watch = {
            movedAt: this.d.clock.now(),
            streak: 0,
            firstAt: "",
            last: "",
            fallbackLogged: new Set<string>(),
          };
          // Every exit below deletes it (a restart loses it: that only delays, see `rollBack`).
          this.cutoverWatch.set(attempt.id, watch);
          // A store error here is a cutover failure: the catch rolls back (fail-safe), edge to blue.
          if (await this.selectionHooked(key, release, blue))
            await this.select(key, release, attempt, attempt.id, "edge_moved");
        }
        const firstAt = await this.readPublicOnce(
          hosts,
          release.sourceSha,
          w.health?.version ?? "/version",
          {
            nodeId: key.nodeId,
            env: key.env,
            workload: key.workload,
            releaseId: release.id,
            attempt: attempt.id,
          },
          watch
        );
        if (firstAt === undefined) return; // not yet: the next tick reads again; activation waits
        this.cutoverWatch.delete(attempt.id);
        await this.emit(key, release, attempt, "public_readback", "ok", {
          host,
          ...(hosts.length > 1 ? { hosts } : {}),
          consecutive: this.d.config.publicStreak,
          firstAt,
        });
      } catch (error) {
        // A readback failure keeps only its bounded stage/code; edge and public failures keep theirs.
        const readback = qualified ? undefined : asQualificationFailure(error);
        if (readback)
          await this.qualificationDiagnostic(
            key,
            release,
            attempt,
            "readback",
            readback
          );
        await this.rollBack(
          key,
          release,
          attempt,
          blue,
          hosts,
          ingress,
          `cutover_failed: ${readback ? readback.message : errText(error)}`
        );
        return;
      }
    }

    const active = await this.d.store.updateAttempt(attempt.id, {
      phase: "active",
      unhealthySince: null,
      // Write-once activation instant (task.5442): lead time survives the 100-step timeline cap.
      activatedAt: new Date(this.d.clock.now()),
    });
    await this.emit(key, release, active, "activated", "ok", {
      dseq: active.externalName,
      // Lead time: intent recorded -> serving. The Grafana lead-time panel unwraps this field.
      leadTimeMs: Math.max(0, this.d.clock.now() - release.createdAt.getTime()),
    });
    if (blue && blue.id !== active.id && blue.phase === "active") {
      const retiring = await this.d.store.updateAttempt(blue.id, {
        phase: "retiring",
      });
      const blueRelease = await this.d.store.getRelease(retiring.releaseId);
      const effectiveRetainMs = this.retireRetentionMs(blueRelease);
      await this.emit(key, release, retiring, "blue_retiring", "ok", {
        dseq: retiring.externalName,
        retainMs: effectiveRetainMs,
      });
    }
  }

  /**
   * Close green after a failed cutover, but NEVER while the edge may still point at it (bug.5587).
   * Whether it does is read from the edge record itself, not runner memory, so a restarted runner sees
   * what its predecessor wrote; an unreadable edge counts as pointing at green. Such an edge is pointed
   * back to blue first (a re-point, NOT a withdrawal). The decision is written to the attempt first
   * (`ROLLBACK_PENDING`), so no runner re-points the edge at this green again. A failed restore raises
   * `edge_restore_failed` and keeps green `proven`; every later tick retries only the restore. With no
   * blue to return to, green is closed as before.
   */
  private async rollBack(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    blue: AttemptRow | undefined,
    hosts: readonly string[],
    ingress: string,
    reason: string
  ): Promise<void> {
    const edge = this.d.edge;
    let blueRelease: ReleaseRow | undefined;
    let blueLookupError: unknown;
    if (blue) {
      try {
        blueRelease = await this.d.store.getRelease(blue.releaseId);
      } catch (error) {
        blueLookupError = error;
      }
    }
    let blueIngress: string | undefined;
    if (blue) {
      if (blueRelease) {
        blueIngress = ingressHostOf(blue.endpoints, [
          ...hosts,
          ...publicHostsOf(blueRelease.spec),
        ]);
      } else {
        const candidates = httpEndpointsExcluding(blue.endpoints, hosts);
        if (
          candidates.length === 1 &&
          edge &&
          !isInZone(candidates[0] as string, edge.binding.zoneName)
        ) {
          // Unambiguous single non-zone endpoint: safe fallback preserving task.5539 NEVER_THROWS.
          blueIngress = candidates[0];
        } else if (candidates.length > 0) {
          // Ambiguous or in-zone candidate may be a removed blue alias: persist rollback decision and retry.
          if (!attempt.error?.startsWith(ROLLBACK_PENDING))
            attempt = await this.d.store.updateAttempt(attempt.id, {
              error: `${ROLLBACK_PENDING}${reason}`.slice(0, ERROR_TEXT_MAX),
            });
          this.cutoverWatch.delete(attempt.id);
          throw new Error(
            "blue release lookup failed while resolving ambiguous blue ingress"
          );
        }
      }
    }
    let hooked: boolean;
    if (release.spec.selection) hooked = true;
    else if (!blue) hooked = false;
    else if (blueLookupError !== undefined) {
      await this.record("warn", "node_deploy_selection_lookup_failed", blue, {
        component: "node-deploy-sequencer",
        nodeId: key.nodeId,
        env: key.env,
        workload: key.workload,
        releaseId: release.id,
        step: "selection_lookup",
        outcome: "failed",
        error: errText(blueLookupError).slice(0, 300),
      }).catch(() => undefined);
      hooked = false;
    } else hooked = blueRelease?.spec.selection === true;
    if (edge && !blueIngress && hooked) {
      // Nothing to return the edge to: clear the designation. Best effort, for there is no pending-rollback
      // marker on this path, so a throw would send the next tick back through cutover.
      await this.select(key, release, attempt, null, "rollback_no_blue").catch(
        (e) =>
          this.record("warn", "node_deploy_selection_clear_failed", attempt, {
            component: "node-deploy-sequencer",
            nodeId: key.nodeId,
            env: key.env,
            workload: key.workload,
            releaseId: release.id,
            attempt: attempt.attempt,
            step: "selection_clear",
            outcome: "failed",
            error: errText(e).slice(0, 300),
          })
      );
    }
    if (edge && blueIngress) {
      // The durable decision first; only then drop the in-memory readback (a failed write keeps it).
      if (!attempt.error?.startsWith(ROLLBACK_PENDING))
        attempt = await this.d.store.updateAttempt(attempt.id, {
          error: `${ROLLBACK_PENDING}${reason}`.slice(0, ERROR_TEXT_MAX),
        });
      this.cutoverWatch.delete(attempt.id);
      for (const h of hosts) {
        const onGreen = await edge.current(h).then(
          (rec) => rec !== undefined && sameHostname(rec.content, ingress),
          () => true
        );
        if (onGreen) {
          try {
            await edge.point(h, blueIngress);
          } catch (e) {
            await this.alert(key, release, attempt, "edge_restore_failed", {
              host: h,
              error: errText(e),
              reason,
            });
            return;
          }
          await this.emit(key, release, attempt, "edge_restored", "ok", {
            host: h,
            target: blueIngress,
          });
        }
      }
      // The edge is on blue (restored, or it never moved). Runs even when `edge_restored` was skipped, before
      // `failAttempt` (an attempt is never driven again after it). It throws: the pending-rollback marker is
      // stored, so the next tick repeats the rollback and this write.
      if (hooked && blue)
        await this.select(key, release, attempt, blue.id, "edge_restored");
    }
    await this.failAttempt(key, release, attempt, reason);
  }

  /**
   * Edge selection (task.5539, hub `edge-selection-read`). Hooks run only when the new release or the old
   * blue opted in (`spec.selection`); a workload that opted in on neither runs none of this code.
   */
  private async selectionHooked(
    key: WorkloadKey,
    release: ReleaseRow,
    blue: AttemptRow | undefined
  ): Promise<boolean> {
    if (release.spec.selection) return true;
    if (!blue) return false;
    // NEVER_THROWS: a workload that did not opt in must behave as before, so a failed blue lookup means
    // "not hooked" (one recorded warning), never a new failure inside cutover or ahead of the edge restore.
    try {
      const blueRelease = await this.d.store.getRelease(blue.releaseId);
      return blueRelease?.spec.selection === true;
    } catch (e) {
      await this.record("warn", "node_deploy_selection_lookup_failed", blue, {
        component: "node-deploy-sequencer",
        nodeId: key.nodeId,
        env: key.env,
        workload: key.workload,
        releaseId: release.id,
        step: "selection_lookup",
        outcome: "failed",
        error: errText(e).slice(0, 300),
      }).catch(() => undefined);
      return false;
    }
  }

  /** Designate `attemptId` (null clears) as selected; log once per change. Throws on a store error. */
  private async select(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    attemptId: string | null,
    cause: string
  ): Promise<void> {
    const { row, changed } = await this.d.store.selectAttempt(
      key,
      attemptId,
      this.d.clock.now()
    );
    if (!changed) return;
    await this.record("info", "node_deploy_selection_changed", attempt, {
      component: "node-deploy-sequencer",
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      releaseId: release.id,
      attempt: attempt.attempt,
      step: "selection_changed",
      outcome: "ok",
      selectedAttemptId: row.selectedAttemptId,
      seq: row.seq,
      cause,
    });
  }

  /** Persist before proven; read the current subject again before any edge mutation. */
  private async qualify(
    release: ReleaseRow,
    attempt: AttemptRow,
    mode: "qualify" | "readback"
  ): Promise<AttemptRow> {
    try {
      return await this.qualifyBounded(release, attempt, mode);
    } catch (error) {
      // BOUNDED_DIAGNOSTIC: schema, jose, store and dependency errors leave only a stage and code.
      throw asQualificationFailure(error);
    }
  }

  private async qualifyBounded(
    release: ReleaseRow,
    attempt: AttemptRow,
    mode: "qualify" | "readback"
  ): Promise<AttemptRow> {
    const capability = release.spec.health?.qualification;
    if (!capability)
      return this.qualifyWithin(release, attempt, mode, () => false);
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new QualificationFailure("deadline", "expired"));
      }, capability.timeoutMs);
    });
    try {
      return await Promise.race([
        this.qualifyWithin(release, attempt, mode, () => expired),
        deadline,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async qualifyWithin(
    release: ReleaseRow,
    attempt: AttemptRow,
    mode: "qualify" | "readback",
    expired: () => boolean
  ): Promise<AttemptRow> {
    const capability = release.spec.health?.qualification;
    if (!capability) {
      if (release.spec.companions?.length)
        throw new QualificationFailure("precondition", "capability_missing");
      return attempt;
    }
    const startedAt = this.d.clock.now();
    const deadline = startedAt + capability.timeoutMs;
    const ingress = ingressHostOf(
      attempt.endpoints,
      publicHostsOf(release.spec)
    );
    const host = publicHostOf(release.spec);
    const post = this.d.probe.qualification?.bind(this.d.probe);
    if (!ingress || !host || !post)
      throw new QualificationFailure("precondition", "transport_missing");
    const current = (await this.d.store.attemptsFor(release)).find(
      (a) => a.id === attempt.id
    );
    if (!current || current.externalName !== attempt.externalName)
      throw new QualificationFailure("precondition", "attempt_changed");
    const prior = savedQualification(current);
    if (mode === "qualify" && prior)
      return this.qualifyWithin(release, current, "readback", expired);
    if (mode === "readback" && !prior)
      throw new QualificationFailure("precondition", "evidence_missing");
    if (
      mode === "qualify" &&
      current.steps.some((s) => s.step === "qualification_started")
    )
      throw new QualificationFailure("reserve", "already_reserved");
    const runtime = await this.nodeAppRuntime(release, release);
    const authSecret = runtime?.env.AUTH_SECRET;
    if (!authSecret)
      throw new QualificationFailure("precondition", "auth_unavailable");
    if (expired() || this.d.clock.now() >= deadline)
      throw new QualificationFailure("deadline", "expired");
    const challenge = await qualificationChallenge({
      release,
      attempt: current,
      authSecret,
      now: this.d.clock.now(),
      mode,
      ...(prior ? { prior } : {}),
    });
    if (mode === "qualify") {
      // This is a required durable write, not best-effort telemetry. A lost write response never dispatches.
      try {
        await this.emit(
          release,
          release,
          current,
          "qualification_started",
          "reserved",
          {},
          true
        );
      } catch {
        throw new QualificationFailure("reserve", "write_failed");
      }
      const reserved = (await this.d.store.attemptsFor(release)).find(
        (a) => a.id === current.id
      );
      if (!reserved?.steps.some((s) => s.step === "qualification_started"))
        throw new QualificationFailure("reserve", "not_persisted");
    }
    const remaining = deadline - this.d.clock.now();
    if (expired() || remaining <= 0)
      throw new QualificationFailure("deadline", "expired");
    // ONE_AUTHORITY (bug.5568): the static ingress is Host and SNI; the port takes no other host.
    const result = await post({
      ingressHost: ingress,
      path: capability.path,
      token: challenge.token,
      mode,
      timeoutMs: remaining,
    });
    const sent = { ms: result.ms };
    if (result.status === 0)
      throw new QualificationFailure(
        "transport",
        result.error ?? "transport_failed",
        sent
      );
    if (result.status < 200 || result.status >= 300)
      throw new QualificationFailure("http", appErrorCode(result.body), {
        ...sent,
        status: result.status,
      });
    if (expired() || this.d.clock.now() > deadline)
      throw new QualificationFailure("deadline", "expired", {
        ...sent,
        status: result.status,
      });
    let evidence: ReturnType<typeof checkQualification>;
    try {
      evidence = checkQualification({
        body: result.body,
        release,
        attempt: current,
        nonce: challenge.nonce,
        startedAt,
        now: this.d.clock.now(),
        ...(prior ? { prior } : {}),
      });
    } catch (error) {
      throw new QualificationFailure("validate", validationCode(error), {
        ...sent,
        status: result.status,
      });
    }
    // A late result grants no authority: re-check the deadline right before the durable write.
    if (expired() || this.d.clock.now() > deadline)
      throw new QualificationFailure("deadline", "expired", {
        ...sent,
        status: result.status,
      });
    const step = {
      step: mode === "qualify" ? "qualification" : "qualification_readback",
      outcome: "ok",
      reason: JSON.stringify(evidence),
      at: new Date(this.d.clock.now()).toISOString(),
    };
    try {
      await this.emit(
        release,
        release,
        current,
        step.step,
        step.outcome,
        { reason: step.reason },
        true
      );
    } catch {
      throw new QualificationFailure("persist", "write_failed");
    }
    const saved = (await this.d.store.attemptsFor(release)).find(
      (a) => a.id === current.id
    );
    if (
      !saved ||
      saved.externalName !== current.externalName ||
      JSON.stringify(saved.endpoints) !== JSON.stringify(current.endpoints) ||
      !saved.steps.some((s) => s.step === step.step && s.reason === step.reason)
    )
      throw new QualificationFailure("persist", "not_persisted");
    return saved;
  }

  /**
   * BOUNDED_DIAGNOSTIC (bug.5568): one correlated event for a failed qualification or readback. It
   * carries mode, stage, allowlisted code, HTTP status, elapsed time, attempt, allocation and the
   * ingress used as Host and SNI. Never the bearer, headers, body or a raw error. Best-effort: it does
   * not change the failure and cleanup decision that follows.
   */
  private async qualificationDiagnostic(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    mode: "qualify" | "readback",
    error: unknown
  ): Promise<void> {
    const f = asQualificationFailure(error);
    const ingress = ingressHostOf(
      attempt.endpoints,
      publicHostsOf(release.spec)
    );
    try {
      await this.emit(
        key,
        release,
        attempt,
        "qualification_diagnostic",
        f.stage,
        {
          reason: `${mode} ${f.message}`,
          mode,
          stage: f.stage,
          code: f.code,
          ...(f.status === undefined ? {} : { httpStatus: f.status }),
          ...(f.ms === undefined ? {} : { qualificationMs: f.ms }),
          attemptId: attempt.id,
          allocation: attempt.externalName,
          ...(ingress ? { ingress, host: ingress } : {}),
        }
      );
    } catch {
      // Telemetry never changes the verdict.
    }
  }

  /**
   * ONE read of the PUBLIC host (STEP_NEVER_WAITS). Returns the first exact-sha read's time once
   * `publicStreak` consecutive reads (one per tick) returned the exact sha; `undefined` = not yet.
   * Throws once no streak is running and `publicMs` has passed since this runner moved the edge.
   */
  private async readPublicOnce(
    hosts: readonly string[],
    sha: string,
    versionPath: string,
    fields: Record<string, unknown>,
    watch: CutoverWatch
  ): Promise<string | undefined> {
    const { clock, probe, config } = this.d;
    const reads = await Promise.all(
      hosts.map(async (host) => ({
        host,
        res: await probe.publicRead(host, `${versionPath}?cb=${clock.now()}`),
      }))
    );
    for (const { host, res: v } of reads) {
      // Once per host per release: the authoritative path failed and this read used DoH.
      if (v.fallback && !watch.fallbackLogged.has(host)) {
        watch.fallbackLogged.add(host);
        this.d.log.warn(
          {
            component: "node-deploy-sequencer",
            ...fields,
            host,
            reason: v.fallback,
          },
          "node_deploy_public_read_fallback"
        );
      }
    }
    const failing = reads.find(
      ({ res: v }) => v.status !== 200 || buildShaOf(v.body) !== sha
    );
    if (!failing) {
      if (watch.streak === 0)
        watch.firstAt = new Date(clock.now()).toISOString();
      watch.streak++;
      return watch.streak >= config.publicStreak ? watch.firstAt : undefined;
    }
    watch.streak = 0;
    watch.last = `${failing.res.status} ${failing.res.error ?? failing.res.body.slice(0, 80)}`;
    if (clock.now() - watch.movedAt >= config.publicMs)
      throw new Error(
        `public host ${failing.host} never served ${sha} for ${config.publicStreak} consecutive reads (last ${watch.last})`
      );
    return undefined;
  }

  // ---- failure / close ------------------------------------------------------------------------

  /**
   * Mark failed (counting toward the park), close the lease if one exists, confirm it.
   * `createEnded` (bug.5569): the payer proved the create is no longer in flight (a definitive
   * refusal), so the in-flight grace is skipped. The observe and close below still run.
   */
  private async failAttempt(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    reason: string,
    opts: { createEnded?: boolean } = {}
  ): Promise<AttemptRow> {
    this.proofWatch.delete(attempt.id); // a superseded proving attempt never reaches `prove` again
    this.cutoverWatch.delete(attempt.id);
    const trimmed = reason.slice(0, ERROR_TEXT_MAX);
    // ORPHAN_GUARD (CD8): an attempt with no bound handle may still own a PAID lease (the create
    // succeeded and its response was lost, or we crashed before binding). Ask the payer by key BEFORE
    // writing any terminal state. A lease that exists is bound and then closed + confirmed; if the
    // question cannot be answered the attempt is left exactly as it is and retried on the next tick.
    if (!attempt.externalName) {
      if (!opts.createEnded && this.createMayStillBeInFlight(attempt)) {
        // Never fail/supersede (and never observe) while the actuator may still be creating.
        await this.emitGrace(
          key,
          release,
          attempt,
          "attempt_failed",
          "deferred",
          {
            reason: trimmed,
            inflightGraceMs: this.d.config.inflightGraceMs,
          }
        );
        return attempt;
      }
      let obs: Awaited<ReturnType<PayerPort["observe"]>>;
      try {
        obs = await this.d.payer.observe({ cogniKey: attempt.cogniKey });
      } catch (error) {
        await this.emit(key, release, attempt, "attempt_failed", "deferred", {
          reason: trimmed,
          observeError: errText(error),
        });
        return this.observeUnavailable(
          key,
          release,
          attempt,
          "attempt_failed",
          trimmed,
          error
        );
      }
      if (obs.found && obs.resource) {
        const bound = await this.d.store.updateAttempt(attempt.id, {
          unhealthySince: null,
          externalName: obs.resource.externalName,
          endpoints: obs.resource.endpoints,
          ...(obs.resource.providerAccount
            ? { provider: obs.resource.providerAccount }
            : {}),
        });
        await this.emit(
          key,
          release,
          bound,
          "orphan_lease",
          "adopted_to_close",
          {
            dseq: bound.externalName,
          }
        );
        return this.failAttempt(key, release, bound, trimmed);
      }
      const next = await this.d.store.updateAttempt(attempt.id, {
        phase: "failed",
        error: trimmed,
        unhealthySince: null,
      });
      await this.emit(key, release, next, "attempt_failed", "failed", {
        reason: trimmed,
      });
      return next;
    }
    const closing = await this.d.store.updateAttempt(attempt.id, {
      phase: "closing",
      error: trimmed,
    });
    await this.emit(key, release, closing, "attempt_failed", "closing", {
      reason: trimmed,
      dseq: closing.externalName,
    });
    const confirmed = await this.closeAndConfirm(closing);
    if (!confirmed) {
      // The janitor re-reads it on a later tick (STEP_NEVER_WAITS); `close_pending` holds new creates.
      if (this.closeOverdue(closing))
        await this.alert(key, release, closing, "close_unconfirmed", {
          reason: trimmed,
          ...this.closeDiagFields(closing),
        });
      return closing;
    }
    const failed = await this.d.store.updateAttempt(attempt.id, {
      phase: "failed",
    });
    await this.emit(key, release, failed, "new_closed", "ok", {
      dseq: failed.externalName,
    });
    return failed;
  }

  /**
   * Observe before re-sending `delete` (at most once per `closeConfirmMs`): skips `delete` when
   * observe already reports `closed`/`not_found`, and confirms closure when observe AND chain truth
   * (when wired, `expectClosed: true`) agree (STEP_NEVER_WAITS). On a retry `delete` that succeeds,
   * re-checks once so same-tick confirmation is preserved. `false` = not confirmed yet: the caller
   * retries on a later tick and alerts only once `closeOverdue`.
   */
  private async closeAndConfirm(a: AttemptRow): Promise<boolean> {
    const externalName = a.externalName;
    if (!externalName) return true;
    const now = this.d.clock.now();
    const sent = this.closeSentAt.get(a.id);
    if (sent) {
      const check = await this.checkClose(a, true);
      if (check.closed) {
        this.closeSentAt.delete(a.id);
        this.closeDiag.delete(a.id);
        return true;
      }
      this.setCloseDiag(a.id, check);
      if (now - sent.lastAt >= this.d.config.closeConfirmMs) {
        sent.lastAt = now;
        if (
          check.observeState !== "closed" &&
          check.observeState !== "not_found" &&
          (await this.sendClose(a.cogniKey, externalName))
        ) {
          const after = await this.checkClose(a, true);
          if (after.closed) {
            this.closeSentAt.delete(a.id);
            this.closeDiag.delete(a.id);
            return true;
          }
          this.setCloseDiag(a.id, after);
        }
      }
      return false;
    }
    if (this.closeSentAt.size > 500) {
      this.closeSentAt.clear(); // bounded; a reset only delays
      this.closeDiag.clear();
    }
    this.closeSentAt.set(a.id, { firstAt: now, lastAt: now });
    await this.sendClose(a.cogniKey, externalName);
    const check = await this.checkClose(a, true);
    if (check.closed) {
      this.closeSentAt.delete(a.id);
      this.closeDiag.delete(a.id);
      return true;
    }
    this.setCloseDiag(a.id, check);
    return false;
  }

  /** True once this runner sent `a`'s close at least `closeConfirmMs` ago and it is still unconfirmed. */
  private closeOverdue(a: AttemptRow): boolean {
    const sent = this.closeSentAt.get(a.id);
    return (
      sent !== undefined &&
      this.d.clock.now() - sent.firstAt >= this.d.config.closeConfirmMs
    );
  }

  private async sendClose(
    cogniKey: string,
    externalName: string
  ): Promise<boolean> {
    try {
      await this.d.payer.delete({ cogniKey, externalName });
      return true;
    } catch (error) {
      if (error instanceof PayerError && error.code === "not_found")
        return true;
      this.d.log.warn(
        {
          component: "node-deploy-sequencer",
          cogniKey,
          dseq: externalName,
          error: errText(error),
        },
        "node_deploy_close_delete_failed"
      );
      return false;
    }
  }

  private async checkClose(
    a: AttemptRow,
    strict = false
  ): Promise<{
    closed: boolean;
    observeState: string;
    chainState: string;
    error?: string;
  }> {
    if (!a.externalName)
      return { closed: true, observeState: "none", chainState: "skipped" };
    let observeState = "unknown";
    try {
      const obs = await this.d.payer.observe({
        cogniKey: a.cogniKey,
        externalName: a.externalName,
      });
      observeState = obs.found
        ? (obs.resource?.state ?? "unknown")
        : "not_found";
    } catch (error) {
      return {
        closed: false,
        observeState: "error",
        chainState: "skipped",
        error: errText(error),
      };
    }
    const closedByObserve =
      observeState === "not_found" || observeState === "closed";
    if (!closedByObserve)
      return { closed: false, observeState, chainState: "skipped" };
    if (!strict || !this.d.chain)
      return { closed: true, observeState, chainState: "skipped" };
    try {
      const truth = await this.d.chain.deploymentState(a.externalName, {
        expectClosed: true,
      });
      return {
        closed: truth === "closed" || truth === "insufficient_funds",
        observeState,
        chainState: truth,
      };
    } catch (error) {
      return {
        closed: false,
        observeState,
        chainState: "error",
        error: errText(error),
      };
    }
  }

  private setCloseDiag(
    attemptId: string,
    check: { observeState: string; chainState: string; error?: string }
  ): void {
    if (!this.closeDiag.has(attemptId) && this.closeDiag.size > 500)
      this.closeDiag.clear();
    this.closeDiag.set(attemptId, {
      observeState: check.observeState,
      chainState: check.chainState,
      ...(check.error !== undefined ? { error: check.error } : {}),
    });
  }

  private closeDiagFields(a: AttemptRow): Record<string, unknown> {
    const diag = this.closeDiag.get(a.id);
    if (!diag) return {};
    return {
      observeState: diag.observeState,
      chainState: diag.chainState,
      ...(diag.error !== undefined ? { closeError: diag.error } : {}),
    };
  }

  /** observe says closed (or unknown handle) AND, when `strict`, chain truth agrees. */
  private async isClosed(a: AttemptRow, strict = false): Promise<boolean> {
    return (await this.checkClose(a, strict)).closed;
  }

  // ---- janitor: retention + unconfirmed closes ------------------------------------------------

  /**
   * SELF_HOLD_IS_NOT_AN_ATTEMPT (bug.5653). Does the desired `release` have to wait for this lane's own
   * retiring lease? Yes when it is an app not yet active, a retiring lease holds a provider its create
   * would exclude (HOST_HOLDERS) and the lane is placement-constrained (the release's declared countries
   * for this env, else the node's catalog cell: the set `placement_constrained` logs). The bound is
   * anchored on the durable `release.createdAt`, never on a runner's memory.
   */
  private async selfHold(
    key: WorkloadKey,
    release: ReleaseRow,
    all: readonly AttemptRow[]
  ): Promise<SelfHold> {
    const none: SelfHold = { state: "none", holders: [] };
    if (release.spec.kind !== "app") return none;
    const active = all.find((a) => a.phase === "active");
    if (active?.releaseId === release.id) return none;
    const holders = holdingAttempts(all, active);
    if (holders.length === 0) return none;
    if ((await this.declaredCountries(key, release)).length === 0) return none;
    const expired =
      this.d.clock.now() >=
      release.createdAt.getTime() + this.d.config.holdWaitMs;
    return { state: expired ? "expired" : "wait", holders };
  }

  /** The placement countries `release` will create under: its manifest set, else the node's catalog cell. */
  private async declaredCountries(
    key: WorkloadKey,
    release: ReleaseRow
  ): Promise<readonly string[]> {
    const declared = release.spec.placement?.requiredCountryCodes;
    if (declared) return declared;
    const rt = this.d.runtime;
    if (!rt) return [];
    try {
      const entry = await rt.catalog.entryFor(key.nodeId);
      if (!entry || entry.slug === OPERATOR_NODE_SLUG) return [];
      return nodeCatalogPolicy(entry.row, key.env).requiredCountryCodes;
    } catch {
      return []; // the create path reports an unreadable catalog; the gate never blocks on it
    }
  }

  /**
   * Effective retention for a retiring lease (task.5519): read from the retiring attempt's OWN
   * release (`exclusiveRetainMs` when `exclusive: true`, `retainMs` otherwise).
   */
  private retireRetentionMs(release: ReleaseRow | undefined): number {
    if (release?.spec.kind === "app" && release.spec.exclusive) {
      return Math.min(this.d.config.exclusiveRetainMs, this.d.config.retainMs);
    }
    return this.d.config.retainMs;
  }

  /**
   * `waiting` is the desired release a step is converging: while it waits for the lane's own retiring
   * lease (`selfHold`), that lease is closed after `selfHoldDrainMs` instead of `retainMs`. Absent (the
   * stopped branch) = today's behavior.
   */
  private async janitor(key: WorkloadKey, waiting?: ReleaseRow): Promise<void> {
    const all = await this.d.store.attemptsFor(key);
    let hold: SelfHold | undefined;
    for (const a of all) {
      if (a.phase === "retiring" || a.phase === "closing") {
        // task.5491: an unflagged close of retained storage is always refused by the actuator, so the
        // janitor never sends one for a state attempt. It still reads closure and still alerts.
        const owner = await this.d.store.getRelease(a.releaseId);
        if (owner?.spec.kind === "state") {
          await this.settleRetainedClosing(key, owner, a);
          continue;
        }
        if (a.phase === "retiring") {
          const effectiveRetainMs = this.retireRetentionMs(owner);
          const age = this.d.clock.now() - a.updatedAt.getTime();
          if (age < effectiveRetainMs) {
            const floor = Math.min(
              this.d.config.selfHoldDrainMs,
              effectiveRetainMs
            );
            if (!waiting || age < floor) continue;
            hold ??= await this.selfHold(key, waiting, all);
            if (hold.state !== "wait") continue;
          }
          if (await this.closeAndConfirm(a)) {
            const retired = await this.d.store.updateAttempt(a.id, {
              phase: "retired",
            });
            if (owner)
              await this.emit(key, owner, retired, "old_closed", "ok", {
                dseq: retired.externalName,
                verified: true,
              });
          } else if (
            owner &&
            age >= effectiveRetainMs + this.d.config.closeAlertMs
          ) {
            await this.alert(
              key,
              owner,
              a,
              "close_unconfirmed",
              this.closeDiagFields(a)
            );
          }
          continue;
        }
        if (await this.closeAndConfirm(a)) {
          const failed = await this.d.store.updateAttempt(a.id, {
            phase: "failed",
          });
          if (owner)
            await this.emit(key, owner, failed, "new_closed", "ok", {
              dseq: failed.externalName,
              verified: true,
            });
        } else if (owner && this.closeOverdue(a)) {
          await this.alert(
            key,
            owner,
            a,
            "close_unconfirmed",
            this.closeDiagFields(a)
          );
        }
      }
    }
  }

  // ---- stop: STOPPED_HAS_NO_LEASE (task.5491) --------------------------------------------------

  /**
   * A retained (`state`) attempt in `retiring`/`closing`: read closure, never send a close. The janitor
   * cannot destroy retained data; only `stopStateAttempt` can, under a stored destroy.
   */
  private async settleRetainedClosing(
    key: WorkloadKey,
    release: ReleaseRow,
    a: AttemptRow
  ): Promise<void> {
    if (await this.isClosed(a, true)) {
      const done = await this.d.store.updateAttempt(a.id, {
        phase: a.phase === "retiring" ? "retired" : "failed",
      });
      await this.emit(key, release, done, "old_closed", "ok", {
        dseq: done.externalName,
        verified: true,
      });
      return;
    }
    if (
      this.d.clock.now() - a.updatedAt.getTime() >=
      this.d.config.closeAlertMs
    )
      await this.alert(key, release, a, "state_close_not_sent_retained", {
        phase: a.phase,
      });
  }

  /**
   * The stopped branch: close every open lease of a stopped workload and read each close from the chain.
   * The intent is the desired row, so a restart replays it. It never creates and never alerts for being
   * stopped. An app lease closes by the ordinary path; a retained lease closes only under a stored,
   * dseq-matched, audited destroy.
   */
  private async stoppedStep(
    key: WorkloadKey,
    desired: DesiredRow
  ): Promise<StepOutcome> {
    await this.janitor(key);
    const all = await this.d.store.attemptsFor(key);
    let pending = false;
    for (const a of all) {
      if (TERMINAL_ATTEMPT_PHASES.includes(a.phase)) continue;
      // The attempt's OWN release decides its kind, never the desired release.
      const release = await this.d.store.getRelease(a.releaseId);
      if (!release) {
        await this.alert(key, undefined, a, "desired_release_missing");
        pending = true;
        continue;
      }
      const settled =
        release.spec.kind === "state"
          ? await this.stopStateAttempt(key, release, a, desired)
          : await this.stopAppAttempt(key, release, a);
      if (!settled) pending = true;
    }
    return pending ? "close_pending" : "stopped";
  }

  private async stopAppAttempt(
    key: WorkloadKey,
    release: ReleaseRow,
    a: AttemptRow
  ): Promise<boolean> {
    if (a.phase === "closing") return false; // the janitor above owns it
    if (IN_FLIGHT_PHASES.includes(a.phase)) {
      // ORPHAN_GUARD, close and chain-confirm all live in failAttempt.
      const next = await this.failAttempt(key, release, a, "stopped");
      return next.phase === "failed";
    }
    if (await this.closeAndConfirm(a)) {
      const retired = await this.d.store.updateAttempt(a.id, {
        phase: "retired",
      });
      await this.emit(key, release, retired, "workload_stopped", "ok", {
        dseq: retired.externalName,
        verified: true,
      });
      return true;
    }
    if (this.closeOverdue(a))
      await this.alert(key, release, a, "close_unconfirmed", {
        reason: "stopped",
        ...this.closeDiagFields(a),
      });
    return false;
  }

  private async stopStateAttempt(
    key: WorkloadKey,
    release: ReleaseRow,
    a: AttemptRow,
    desired: DesiredRow
  ): Promise<boolean> {
    const dseq = a.externalName;
    if (!dseq) {
      // No lease id yet: the create may still land. Bind it if it exists. Never send a close from here.
      try {
        const obs = await this.d.payer.observe({ cogniKey: a.cogniKey });
        if (obs.found && obs.resource) {
          const bound = await this.d.store.updateAttempt(a.id, {
            unhealthySince: null,
            externalName: obs.resource.externalName,
            endpoints: obs.resource.endpoints,
            ...(obs.resource.providerAccount
              ? { provider: obs.resource.providerAccount }
              : {}),
          });
          await this.emit(key, release, bound, "orphan_lease", "adopted", {
            dseq: bound.externalName,
          });
          return false; // the next pass destroys it or alerts
        }
      } catch {
        return false;
      }
      if (this.createMayStillBeInFlight(a)) return false;
      const failed = await this.d.store.updateAttempt(a.id, {
        phase: "failed",
        error: "stopped",
        unhealthySince: null,
      });
      await this.emit(key, release, failed, "workload_stopped", "no_lease");
      return true;
    }
    if (await this.isClosed(a, true)) {
      const retired = await this.d.store.updateAttempt(a.id, {
        phase: "retired",
      });
      await this.emit(
        key,
        release,
        retired,
        "workload_stopped",
        "already_closed",
        {
          dseq,
          verified: true,
        }
      );
      return true;
    }
    const destroy = desired.stop?.destroy;
    if (destroy?.dseq !== dseq) {
      await this.alert(key, release, a, "state_stop_without_destroy");
      return false;
    }
    // Each destroy call (a new `by`/`at`) is its own audit unit. The step text names it exactly, so a
    // renewed destroy by another caller writes a new step, and a refusal of one destroy never hides
    // the refusal of the next (the step dedupe compares text).
    const mark = `by ${destroy.by} at ${destroy.at}`;
    const destroyedAt = Date.parse(destroy.at);
    if (!Number.isFinite(destroyedAt)) {
      // An unreadable time cannot prove the destroy is recent: treat it as expired.
      await this.alert(key, release, a, "state_destroy_expired", {
        destroyedAt: destroy.at,
      });
      return false;
    }
    const stepFor = (outcome: string) =>
      a.steps.some(
        (x) =>
          x.step === "retained_destroy" &&
          x.outcome === outcome &&
          x.reason?.startsWith(mark)
      );
    if (stepFor("refused")) {
      // The actuator refused this destroy. A newer call renews it; nothing is resent until then.
      await this.alert(key, release, a, "state_destroy_refused");
      return false;
    }
    const authorized = stepFor("authorized");
    if (!authorized) {
      // The gate before the first send of THIS destroy: fresh and not in use.
      if (this.d.clock.now() - destroyedAt > DESTROY_INTENT_TTL_MS) {
        await this.alert(key, release, a, "state_destroy_expired", {
          destroyedAt: destroy.at,
        });
        return false;
      }
      const consumers = await this.retainedConsumers(key, release.workload);
      if (consumers.length > 0) {
        await this.alert(key, release, a, "state_in_use_at_destroy", {
          consumers,
        });
        return false;
      }
      // DURABLE_AUDIT_BEFORE_EFFECT: the step is saved first. If it cannot be saved this throws and no
      // close is sent. The actor is in `reason`: AttemptStep has no other field for it.
      await this.emit(
        key,
        release,
        a,
        "retained_destroy",
        "authorized",
        { dseq, reason: mark },
        true
      );
      await this.record("warn", "node_deploy_retained_destroy", undefined, {
        component: "node-deploy-sequencer",
        nodeId: key.nodeId,
        env: key.env,
        workload: key.workload,
        releaseId: release.id,
        attempt: a.attempt,
        dseq,
        requestedBy: destroy.by,
        requestedAt: destroy.at,
      });
    }
    const result = await this.destroyAndConfirm(a);
    if (result === "refused") {
      await this.emit(
        key,
        release,
        a,
        "retained_destroy",
        "refused",
        { dseq, reason: `${mark}: the actuator refused the destroy` },
        true
      );
      await this.alert(key, release, a, "state_destroy_refused");
      return false;
    }
    if (result === "closed") {
      const retired = await this.d.store.updateAttempt(a.id, {
        phase: "retired",
      });
      await this.emit(key, release, retired, "workload_stopped", "ok", {
        dseq,
        destroyed: true,
        verified: true,
      });
      return true;
    }
    if (this.closeOverdue(a))
      await this.alert(key, release, a, "close_unconfirmed", {
        reason: "destroy",
        ...this.closeDiagFields(a),
      });
    return false;
  }

  /** The running workloads of this node and env that bind `stateName` (the same helper the route uses). */
  private async retainedConsumers(
    key: WorkloadKey,
    stateName: string
  ): Promise<readonly string[]> {
    const rows = (await this.d.store.listDesired(key.env)).filter(
      (d) => d.nodeId === key.nodeId && d.workload !== stateName
    );
    const specs = await Promise.all(
      rows.map(async (d) => ({
        workload: d.workload,
        state: d.state,
        bindings:
          (await this.d.store.getRelease(d.releaseId))?.spec.bindings ?? [],
      }))
    );
    return consumersOf(stateName, specs);
  }

  /**
   * Like `closeAndConfirm`, for a destroy of retained storage: the close carries `destroyRetainedData`,
   * a refusal (`invalid_request`: an applied database cell, or an actuator that predates the field) is
   * returned instead of swallowed, and closure still needs observe AND chain truth.
   */
  private async destroyAndConfirm(
    a: AttemptRow
  ): Promise<"closed" | "pending" | "refused"> {
    const externalName = a.externalName;
    if (!externalName) return "pending";
    const now = this.d.clock.now();
    const sent = this.closeSentAt.get(a.id);
    if (sent) {
      const check = await this.checkClose(a, true);
      if (check.closed) {
        this.closeSentAt.delete(a.id);
        this.closeDiag.delete(a.id);
        return "closed";
      }
      this.setCloseDiag(a.id, check);
      if (now - sent.lastAt >= this.d.config.closeConfirmMs) {
        sent.lastAt = now;
        if (
          check.observeState !== "closed" &&
          check.observeState !== "not_found"
        ) {
          const outcome = await this.sendDestroy(a, externalName);
          if (outcome === "refused") return "refused";
          if (outcome === "sent") {
            const after = await this.checkClose(a, true);
            if (after.closed) {
              this.closeSentAt.delete(a.id);
              this.closeDiag.delete(a.id);
              return "closed";
            }
            this.setCloseDiag(a.id, after);
          }
        }
      }
      return "pending";
    }
    if (this.closeSentAt.size > 500) {
      this.closeSentAt.clear();
      this.closeDiag.clear();
    }
    this.closeSentAt.set(a.id, { firstAt: now, lastAt: now });
    const outcome = await this.sendDestroy(a, externalName);
    if (outcome === "refused") return "refused";
    const check = await this.checkClose(a, true);
    if (check.closed) {
      this.closeSentAt.delete(a.id);
      this.closeDiag.delete(a.id);
      return "closed";
    }
    this.setCloseDiag(a.id, check);
    return "pending";
  }

  private async sendDestroy(
    a: AttemptRow,
    externalName: string
  ): Promise<"sent" | "failed" | "refused"> {
    try {
      await this.d.payer.delete({
        cogniKey: a.cogniKey,
        externalName,
        destroyRetainedData: true,
      });
      return "sent";
    } catch (error) {
      if (error instanceof PayerError && error.code === "invalid_request") {
        this.closeSentAt.delete(a.id);
        this.closeDiag.delete(a.id);
        return "refused";
      }
      if (error instanceof PayerError && error.code === "not_found")
        return "sent";
      this.d.log.warn(
        {
          component: "node-deploy-sequencer",
          cogniKey: a.cogniKey,
          dseq: externalName,
          error: errText(error),
        },
        "node_deploy_close_delete_failed"
      );
      return "failed";
    }
  }

  // -------------------------------------------------------------------------------------------
  // mesh: one key per attempt, the env pass, the device check (task.5431)
  // -------------------------------------------------------------------------------------------

  /** Every attempt of the node in this env, all workloads, newest first (HR 18 reads node history). */
  private async nodeAttempts(key: WorkloadKey): Promise<AttemptRow[]> {
    const desired = await this.d.store.listDesired(this.d.config.environment);
    const lists = await Promise.all(
      desired
        .filter((d) => d.nodeId === key.nodeId)
        .map((d) => this.d.store.attemptsFor(d))
    );
    return lists
      .flat()
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * The lane VM host's addresses through the probe's DNS path, read once per mesh pass and on first use.
   * Never overwrites non-empty last-known-good addresses and never caches `[]` (fail safe on boot and refresh).
   */
  private async substrateAddresses(
    refresh = false
  ): Promise<readonly string[]> {
    if (this.vmAddresses && !refresh) return this.vmAddresses;
    const host = this.d.runtime?.substrateHost;
    const resolve = this.d.probe.resolveAddresses?.bind(this.d.probe);
    if (!host || !resolve) return this.vmAddresses ?? [];
    try {
      const addresses = await resolve(host);
      if (addresses.length > 0) {
        this.vmAddresses = addresses;
        return addresses;
      }
      await this.meshEvent(
        "warn",
        "node_mesh_substrate_dns_failed",
        undefined,
        undefined,
        {
          outcome: "empty",
          host,
          retainedCount: this.vmAddresses?.length ?? 0,
        }
      );
      return this.vmAddresses ?? [];
    } catch (error) {
      await this.meshEvent(
        "warn",
        "node_mesh_substrate_dns_failed",
        undefined,
        undefined,
        {
          outcome: "error",
          host,
          retainedCount: this.vmAddresses?.length ?? 0,
          error: errText(error),
        }
      );
      return this.vmAddresses ?? [];
    }
  }

  /** A drain lane has work while any mesh attempt is live or still holds a Secret. */
  private async meshLeftToDrain(): Promise<boolean> {
    return (await this.meshRows()).some(({ attempts }) =>
      attempts.some(
        (a) =>
          a.transport === "mesh" &&
          !!a.mesh &&
          (MESH_LIVE_PHASES.includes(a.phase) ||
            (!!a.mesh.headscaleKeyId && !a.mesh.secretDeletedAt))
      )
    );
  }

  /** Every desired workload of the env with all its attempts (newest first). */
  private async meshRows(): Promise<MeshRow[]> {
    const desired = await this.d.store.listDesired(this.d.config.environment);
    return Promise.all(
      desired.map(async (d) => ({
        key: { nodeId: d.nodeId, env: d.env, workload: d.workload },
        attempts: await this.d.store.attemptsFor(d),
      }))
    );
  }

  /**
   * The resolver output the policy is derived from (HR 3, HR 4): one grant per live mesh attempt, its
   * recorded ports; and the key ids live attempts store (the sweep and the mint never expire them).
   */
  private meshView(rows: readonly MeshRow[]): {
    grants: NodeSubstrateGrant[];
    liveKeyIds: Set<HeadscaleKeyId>;
  } {
    const grants: NodeSubstrateGrant[] = [];
    const liveKeyIds = new Set<HeadscaleKeyId>();
    for (const { key, attempts } of rows)
      for (const a of attempts) {
        if (a.transport !== "mesh" || !a.mesh) continue;
        if (!MESH_LIVE_PHASES.includes(a.phase)) continue;
        grants.push({ nodeId: key.nodeId, ports: a.mesh.ports });
        // HR 23: only a key of the current coordinator epoch protects an id from the sweep.
        if (a.mesh.headscaleKeyId && this.keyIsCurrent(a.mesh))
          liveKeyIds.add(headscaleKeyId(a.mesh.headscaleKeyId));
      }
    return { grants, liveKeyIds };
  }

  /**
   * HR 23 (COORDINATOR_EPOCH): a stored key id names a key only in the Headscale database generation it
   * was minted in. After a wipe the ids restart, so an older-epoch id is void: it never revokes, never
   * protects a key from the sweep and never counts a device.
   */
  private keyIsCurrent(m: AttemptMesh): boolean {
    const epoch = this.d.mesh?.plane.epoch;
    return (
      !!m.headscaleKeyId && !!m.headscaleEpoch && m.headscaleEpoch === epoch
    );
  }

  private generationOf(m: AttemptMesh) {
    return {
      epoch: m.headscaleEpoch ?? "",
      keyCreatedAt: m.headscaleKeyCreatedAt ?? null,
    };
  }

  /** MESH_WRITES_SERIALIZED (CD4): one Headscale writer per lane; the tick's mint and the pass queue here. */
  private withMeshLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.meshLock.then(fn, fn);
    this.meshLock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** Clear a void or lost key from the row (and its Secret, which no lease ever used). */
  private withoutKey(m: AttemptMesh): AttemptMesh {
    const {
      headscaleKeyId: _id,
      headscaleEpoch: _epoch,
      headscaleKeyCreatedAt: _created,
      ...rest
    } = m;
    return rest;
  }

  /** CD3: the release's first mesh attempt fixes its companion digests; a first attempt takes today's. */
  private async releaseCompanionImages(
    key: WorkloadKey,
    release: ReleaseRow
  ): Promise<AttemptMesh["images"]> {
    const pinned = (await this.d.store.attemptsFor(key))
      .filter((a) => a.releaseId === release.id && a.mesh?.images)
      .sort((a, b) => a.attempt - b.attempt)[0]?.mesh?.images;
    return pinned ?? { ...MESH_COMPANION_IMAGES };
  }

  /**
   * Everything a mesh attempt needs before its paid create: the derived ports (HR 3), the device name,
   * the release's companion digests (CD3), and its ONE key, stored (HR 5). `pending` leaves the attempt
   * `planned` and unpaid with a `mesh_key_pending` marker; the next tick resumes it here.
   */
  private async prepareMeshAttempt(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    runtime: ResolvedRuntime
  ): Promise<
    | {
        readonly kind: "ready";
        readonly attempt: AttemptRow;
        readonly services: MeshCompanionService[];
      }
    | { readonly kind: "pending"; readonly attempt: AttemptRow }
    | {
        readonly kind: "failed";
        readonly attempt: AttemptRow;
        readonly reason: string;
      }
  > {
    const mesh = this.d.mesh;
    if (!mesh || mesh.mode !== "mint")
      return {
        kind: "failed",
        attempt,
        reason: "mesh_lane_unavailable: this lane no longer runs the mesh",
      };
    // HR 3: the binding's ports (`nodeAppSubstrateBinding`) are the grant AND the listeners.
    const ports = [...(runtime.substratePorts ?? [])];
    if (ports.length === 0)
      return {
        kind: "failed",
        attempt,
        reason: "mesh_no_substrate_port: the env names no substrate port",
      };
    const slug =
      (await this.d.runtime?.catalog.entryFor(key.nodeId))?.slug ??
      key.nodeId.slice(0, 8);
    const record: AttemptMesh = {
      ...attempt.mesh,
      ports,
      deviceName: meshDeviceName({
        slug,
        workload: key.workload,
        releaseId: release.id,
        attempt: attempt.attempt,
      }),
      images:
        attempt.mesh?.images ??
        (await this.releaseCompanionImages(key, release)),
    };
    let a = await this.d.store.updateAttempt(attempt.id, {
      error: `${MESH_KEY_PENDING}preparing`,
      mesh: record,
    });
    const got = await this.withMeshLock(() =>
      this.ensureAttemptKey(key, release, a, mesh)
    );
    a = got.attempt;
    if (!got.stored) {
      const reason = got.pending ?? "unknown";
      a = await this.d.store.updateAttempt(a.id, {
        error: `${MESH_KEY_PENDING}${reason}`,
      });
      await this.meshEvent("warn", "node_mesh_key_pending", a, key, {
        outcome: "pending",
        reason,
      });
      return { kind: "pending", attempt: a };
    }
    try {
      return {
        kind: "ready",
        attempt: a,
        services: meshCompanionServices({
          authKey: got.stored.key,
          controlUrl: mesh.controlUrl,
          deviceName: record.deviceName,
          ports: record.ports,
          images: record.images,
        }),
      };
    } catch (error) {
      return { kind: "failed", attempt: a, reason: errText(error) };
    }
  }

  /**
   * HR 5: the attempt's ONE usable key. A stored Secret is reused (a restart between store and create).
   * A row key id with no Secret never reached a lease: it is expired first. Otherwise the policy is
   * reconciled with this attempt's grant, one key is minted, its id is written to the row, and only then
   * is the value stored create-once. Every failure is `pending`, never a retry inside the call.
   */
  private async ensureAttemptKey(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    mesh: SequencerMeshDeps
  ): Promise<{
    readonly attempt: AttemptRow;
    readonly stored?: StoredMeshKey;
    readonly pending?: string;
  }> {
    const ref = {
      nodeId: key.nodeId,
      workload: key.workload,
      releaseId: release.id,
      attempt: attempt.attempt,
    };
    const secretName = meshSecretName(ref);
    const now = this.d.clock.now();
    let a = attempt;
    const recordOf = (row: AttemptRow): AttemptMesh => {
      if (!row.mesh) throw new Error("mesh attempt has no mesh record");
      return row.mesh;
    };
    // Reconcile first: it reads the coordinator epoch (HR 23) and opens the mint (HR 4).
    const view = this.meshView(await this.meshRows());
    const policy = await mesh.plane.reconcilePolicy(view.grants);
    if (!policy.ready)
      return { attempt: a, pending: `policy_${policy.outcome}` };
    let stored: StoredMeshKey | undefined;
    try {
      stored = await mesh.keys.get(secretName);
    } catch {
      return { attempt: a, pending: "key_store_unavailable" };
    }
    const row = recordOf(a);
    if (
      stored &&
      row.headscaleKeyId === stored.headscaleKeyId &&
      this.keyIsCurrent(row)
    )
      return { attempt: a, stored };
    if (stored) {
      // The stored key is of an older epoch (a wipe between store and create) or does not match the row:
      // it never reached a lease (KEY_STORED_BEFORE_PAY). Delete it so the create-once name is free.
      try {
        await mesh.keys.delete(secretName);
      } catch {
        return { attempt: a, pending: "key_store_unavailable" };
      }
      await this.meshEvent("info", "node_mesh_key_void", a, key, {
        outcome: "stored_key_void",
        headscaleKeyId: stored.headscaleKeyId,
      });
    }
    if (row.headscaleKeyId) {
      // A row key id with no usable Secret never reached a lease: expire it if it is ours, then forget it.
      if (this.keyIsCurrent(row)) {
        const revoked = await mesh.plane.revokeAttempt(
          headscaleKeyId(row.headscaleKeyId),
          now,
          this.generationOf(row)
        );
        if (revoked.outcome !== "revoked" && revoked.outcome !== "void")
          return {
            attempt: a,
            pending: `unstored_key_not_revoked:${revoked.reason}`,
          };
      }
      a = await this.d.store.updateAttempt(a.id, {
        mesh: this.withoutKey(row),
      });
      await this.meshEvent("info", "node_mesh_key_revoked", a, key, {
        outcome: "unstored",
        headscaleKeyId: row.headscaleKeyId,
      });
    }
    const live = this.meshView(await this.meshRows()).liveKeyIds;
    const minted = await mesh.plane.mintAttemptKey(ref, live, now);
    if (minted.outcome !== "minted") {
      if (
        minted.outcome === "refused" &&
        (minted.reason.startsWith("gateway_") ||
          minted.reason === "epoch_changed") &&
        this.throttle(`mint_refused/${a.id}/${minted.reason}`)
      )
        // NO_GATEWAY_NO_PAY: the attempt waits unpaid; its lease would not reach the substrate.
        await this.meshEvent("warn", "node_mesh_mint_refused", a, key, {
          outcome: "refused",
          reason: minted.reason,
        });
      return { attempt: a, pending: `mint_${minted.reason}` };
    }
    a = await this.d.store.updateAttempt(a.id, {
      mesh: {
        ...recordOf(a),
        headscaleKeyId: minted.headscaleKeyId,
        headscaleEpoch: minted.epoch,
        ...(minted.keyCreatedAt
          ? { headscaleKeyCreatedAt: minted.keyCreatedAt }
          : {}),
      },
    });
    let saved: StoredMeshKey;
    try {
      saved = await mesh.keys.createOnce(secretName, {
        key: minted.key,
        headscaleKeyId: minted.headscaleKeyId,
      });
    } catch {
      // The row names the key and no Secret holds it: the next try expires it, then mints again.
      return { attempt: a, pending: "key_store_unavailable" };
    }
    if (saved.headscaleKeyId !== minted.headscaleKeyId) {
      // Not expected (one runner per workload): the winner's key has no generation on this row. Void
      // ours and wait; the next try deletes the foreign Secret and mints again.
      await mesh.plane.revokeAttempt(minted.headscaleKeyId, now);
      return { attempt: a, pending: "key_store_conflict" };
    }
    await this.meshEvent("info", "node_mesh_key_minted", a, key, {
      outcome: "stored",
      headscaleKeyId: saved.headscaleKeyId,
      expiredOrphans: minted.expiredOrphans.length,
    });
    return { attempt: a, stored: saved };
  }

  /**
   * MESH_PASS_UNDER_THE_LOCK: one pass of the env tailnet. Runs from `reconcileAll` (60 s, leader lock).
   * Any failed Headscale call ends the pass: no further mesh write, and the device window resets.
   */
  async meshPass(): Promise<void> {
    await this.withMeshLock(() => this.meshPassLocked());
  }

  private async meshPassLocked(): Promise<void> {
    const mesh = this.d.mesh;
    if (!mesh) return;
    const startedAt = this.d.clock.now();
    if (mesh.mode === "drain" && !(await this.meshLeftToDrain())) return;
    await this.substrateAddresses(true);
    const rows = await this.meshRows();
    const meshAttempts = rows.flatMap(({ key, attempts }) =>
      attempts
        .filter((a) => a.transport === "mesh" && a.mesh)
        .map((attempt) => ({ key, attempt }))
    );
    const view = this.meshView(rows);
    const down = async (stage: string, reason: string): Promise<void> => {
      this.deviceWatch.clear();
      await this.meshEvent(
        "warn",
        "node_mesh_coordinator_health",
        undefined,
        undefined,
        { outcome: "failed", stage, reason }
      );
    };

    // HR 4: fail closed. Deny-all, then the derivation, then a readback; nothing opens until it matches.
    const policy = await mesh.plane.reconcilePolicy(view.grants);
    if (policy.drift)
      await this.meshEvent(
        "warn",
        "node_mesh_policy_drift",
        undefined,
        undefined,
        { outcome: policy.outcome, wasAbsent: policy.wasAbsent }
      );
    if (!policy.ready) return down("policy", policy.reason ?? policy.outcome);
    if (policy.outcome === "written")
      await this.meshEvent("info", "node_mesh_policy", undefined, undefined, {
        outcome: "written",
        wasAbsent: policy.wasAbsent,
        grants: view.grants.length,
      });

    // HR 12: Headscale holds no API key.
    const admin = await mesh.plane.checkAdminSurface();
    if (!admin.ok) {
      if ("reason" in admin) return down("admin_surface", admin.reason);
      await this.meshEvent(
        "error",
        "node_mesh_admin_surface",
        undefined,
        undefined,
        { outcome: "api_keys_present", apiKeys: admin.apiKeys }
      );
    }

    const listed = await mesh.plane.listDevices();
    if (!listed.ok) return down("devices", listed.reason);

    // ONE_GATEWAY_RECOMPUTED every pass with no state: a restart or a failed delete is retried here.
    const sup = await mesh.plane.supersedeGateways();
    await this.logSupersede(sup);
    if (!sup.ok && sup.reason) return down("substrate_supersede", sup.reason);

    // HR 11: approve the env VM's published `substrate-gw` request, verified after the fact.
    await this.approveGateway(mesh, startedAt);

    // HR 6: a terminal attempt's key is expired, then its devices are deleted; read back. A retiring blue
    // is live (it still serves) and is revoked only after it retires.
    for (const { key, attempt } of meshAttempts) {
      const m = attempt.mesh;
      if (!m?.headscaleKeyId || m.revokedAt) continue;
      if (!MESH_TERMINAL_PHASES.includes(attempt.phase)) continue;
      // HR 23: an older-epoch id names nothing of ours; it is void and no Headscale call is made.
      const r = this.keyIsCurrent(m)
        ? await mesh.plane.revokeAttempt(
            headscaleKeyId(m.headscaleKeyId),
            this.d.clock.now(),
            this.generationOf(m)
          )
        : ({ outcome: "void" } as const);
      if (r.outcome === "void") {
        const voided = await this.d.store.updateAttempt(attempt.id, {
          mesh: { ...m, revokedAt: new Date(this.d.clock.now()).toISOString() },
        });
        await this.meshEvent("info", "node_mesh_key_void", voided, key, {
          outcome: "older_epoch",
          headscaleKeyId: m.headscaleKeyId,
          phase: attempt.phase,
        });
        continue;
      }
      if (r.outcome !== "revoked") {
        await this.meshEvent("warn", "node_mesh_revoke_failed", attempt, key, {
          outcome: r.outcome,
          reason: r.reason,
          headscaleKeyId: m.headscaleKeyId,
        });
        if (r.outcome === "failed" && r.stage === "expire")
          return down("revoke", r.reason);
        continue;
      }
      const revoked = await this.d.store.updateAttempt(attempt.id, {
        mesh: { ...m, revokedAt: new Date(this.d.clock.now()).toISOString() },
      });
      await this.meshEvent("info", "node_mesh_key_revoked", revoked, key, {
        outcome: "revoked",
        headscaleKeyId: m.headscaleKeyId,
        devices: r.deletedDevices.length,
        phase: attempt.phase,
      });
    }

    // HR 5 cleanup bound: the Secret goes on the first pass AFTER the revoke was read back.
    for (const { key, attempt } of meshAttempts) {
      const m = attempt.mesh;
      if (!m?.revokedAt || m.secretDeletedAt) continue;
      if (Date.parse(m.revokedAt) >= startedAt) continue;
      const name = meshSecretName({
        nodeId: key.nodeId,
        workload: key.workload,
        releaseId: attempt.releaseId,
        attempt: attempt.attempt,
      });
      try {
        await mesh.keys.delete(name);
      } catch (error) {
        await this.meshEvent(
          "warn",
          "node_mesh_secret_delete_failed",
          attempt,
          key,
          { outcome: "failed", reason: errText(error).slice(0, 200) }
        );
        continue;
      }
      const cleaned = await this.d.store.updateAttempt(attempt.id, {
        mesh: {
          ...m,
          secretDeletedAt: new Date(this.d.clock.now()).toISOString(),
        },
      });
      await this.meshEvent("info", "node_mesh_secret_deleted", cleaned, key, {
        outcome: "deleted",
      });
    }

    // HR 5: expire keys no live attempt stores (older than one pass) and delete their devices. The live
    // set is read again here, so a key minted earlier in this pass is never swept.
    const sweep = await mesh.plane.sweep(
      this.meshView(await this.meshRows()).liveKeyIds,
      this.d.clock.now()
    );
    if (
      sweep.expiredKeys.length > 0 ||
      sweep.deletedDevices.length > 0 ||
      sweep.unkeyedNodeDevices.length > 0
    )
      await this.meshEvent("info", "node_mesh_sweep", undefined, undefined, {
        outcome: sweep.ok ? "ok" : "failed",
        expiredKeys: sweep.expiredKeys.length,
        deletedDevices: sweep.deletedDevices.length,
        unkeyedNodeDevices: sweep.unkeyedNodeDevices.length,
      });
    if (!sweep.ok) return down("sweep", sweep.reason ?? "other");

    // A drain lane never rolls: a roll is a new attempt, and this lane no longer runs the mesh.
    if (mesh.mode === "mint")
      await this.checkDevices(listed.devices, meshAttempts, rows);
    await this.meshEvent(
      "info",
      "node_mesh_coordinator_health",
      undefined,
      undefined,
      {
        outcome: "ok",
        grants: view.grants.length,
        liveKeys: view.liveKeyIds.size,
      }
    );
  }

  /**
   * HR 11 over the verified channel. Approve a fresh published `authId` this process has not approved yet.
   * The new device must be exactly `[tag:substrate]` (else deleted, `node_mesh_substrate_mismatch`); it then
   * supersedes every older `tag:substrate` device (`node_mesh_substrate_superseded`). No key compare.
   */
  private async approveGateway(
    mesh: SequencerMeshDeps,
    now: number
  ): Promise<void> {
    let request: Awaited<ReturnType<SubstrateRequestSourcePort["read"]>>;
    try {
      request = await mesh.substrateRequests.read();
    } catch (error) {
      await this.meshEvent(
        "warn",
        "node_mesh_substrate_request_unreadable",
        undefined,
        undefined,
        { outcome: "unreadable", reason: errText(error).slice(0, 200) }
      );
      return; // an unreadable channel approves nothing
    }
    // Nothing pending, or a publish that still names an auth id we approved (it lags a few seconds).
    if (!request?.authId || mesh.plane.approvedAuthId(request.authId)) return;
    const r = await mesh.plane.approveSubstrateGateway(request, now);
    if (r.outcome === "approved") {
      await this.meshEvent(
        "info",
        "node_mesh_substrate_approved",
        undefined,
        undefined,
        {
          outcome: "approved",
          headscaleDeviceId: r.headscaleDeviceId,
          expiryDisabled: r.expiryDisabled,
        }
      );
      await this.logSupersede(r.supersede);
    } else if (r.outcome === "mismatch")
      await this.meshEvent(
        "error",
        "node_mesh_substrate_mismatch",
        undefined,
        undefined,
        {
          outcome: r.deleted ? "deleted" : "delete_failed",
          reason: r.reason,
          headscaleDeviceId: r.headscaleDeviceId,
        }
      );
    else
      await this.meshEvent(
        "warn",
        "node_mesh_substrate_refused",
        undefined,
        undefined,
        { outcome: "refused", reason: r.reason }
      );
  }

  /** One ONE_GATEWAY_RECOMPUTED outcome: superseded offline gateways and mismatch deletes (each only when non-empty). */
  private async logSupersede(
    sup: Awaited<ReturnType<MeshPlane["supersedeGateways"]>>
  ): Promise<void> {
    if (sup.superseded.length > 0 || sup.failed.length > 0)
      await this.meshEvent(
        "warn",
        "node_mesh_substrate_superseded",
        undefined,
        undefined,
        {
          outcome: sup.failed.length > 0 ? "delete_failed" : "deleted",
          keptDeviceId: sup.kept,
          deletedDeviceIds: sup.superseded,
          failedDeviceIds: sup.failed,
          ...(sup.reason ? { reason: sup.reason } : {}),
        }
      );
    if (sup.mismatched.length > 0)
      await this.meshEvent(
        "error",
        "node_mesh_substrate_mismatch",
        undefined,
        undefined,
        {
          outcome: "deleted",
          keptDeviceId: sup.kept,
          deletedDeviceIds: sup.mismatched,
        }
      );
  }

  /**
   * HR 8 (CD7): only an `active` attempt (it passed proof; a booting attempt is governed by its proof
   * gate). Every device that joined with its key counts. Absence counts only across consecutive
   * successful reads with an online `substrate-gw` that is older than the count. At most
   * `MAX_DEVICE_ROLLS_PER_ENV` device-driven rolls are in flight per env.
   */
  private async checkDevices(
    devices: readonly MeshDevice[],
    meshAttempts: readonly {
      readonly key: WorkloadKey;
      readonly attempt: AttemptRow;
    }[],
    rows: readonly MeshRow[]
  ): Promise<void> {
    const now = this.d.clock.now();
    const live = meshAttempts.filter((x) => x.attempt.phase === "active");
    for (const id of [...this.deviceWatch.keys()])
      if (!live.some((x) => x.attempt.id === id)) this.deviceWatch.delete(id);
    const gateway = substrateGateway(devices);
    if (!gateway?.online) {
      this.deviceWatch.clear();
      await this.meshEvent(
        "warn",
        "node_mesh_gateway_offline",
        undefined,
        undefined,
        { outcome: gateway ? "offline" : "absent" }
      );
      return;
    }
    const gatewayCreatedAt = gateway.createdAt
      ? Date.parse(gateway.createdAt)
      : undefined;
    const rolls: {
      key: WorkloadKey;
      attempt: AttemptRow;
      absentSince: number;
    }[] = [];
    for (const { key, attempt } of live) {
      const before = this.deviceWatch.get(attempt.id);
      const m = attempt.mesh as AttemptMesh;
      const v = readAttemptDevices({
        entry: before,
        // HR 23: devices match by key id only within the key's epoch; an older-epoch key matches none.
        headscaleKeyId: this.keyIsCurrent(m) ? (m.headscaleKeyId ?? "") : "",
        devices,
        gatewayCreatedAt,
        now,
      });
      this.deviceWatch.set(attempt.id, v.next);
      if (v.next.absentSince !== undefined && before?.absentSince === undefined)
        await this.meshEvent("warn", "node_mesh_device_absent", attempt, key, {
          outcome: "absent",
          devices: v.devices,
        });
      if (v.clone && this.throttle(`clone/${attempt.id}`))
        await this.meshEvent("error", "node_mesh_device_clone", attempt, key, {
          outcome: "clone",
          online: v.online,
        });
      if (v.roll && v.next.absentSince !== undefined)
        rolls.push({ key, attempt, absentSince: v.next.absentSince });
    }
    let budget =
      MAX_DEVICE_ROLLS_PER_ENV -
      deviceRollsInFlight(
        rows.map((r) => r.attempts),
        now
      );
    for (const r of rolls.sort((a, b) => a.absentSince - b.absentSince)) {
      if (budget <= 0) {
        await this.meshEvent(
          "warn",
          "node_mesh_device_roll_deferred",
          r.attempt,
          r.key,
          { outcome: "cap", cap: MAX_DEVICE_ROLLS_PER_ENV }
        );
        continue;
      }
      if (await this.rollForDevice(r.key, r.attempt, now - r.absentSince))
        budget--;
    }
  }

  /** One device-driven roll: close the live lease (confirmed), mark it lost; `step` redeploys the release. */
  private async rollForDevice(
    key: WorkloadKey,
    attempt: AttemptRow,
    absentMs: number
  ): Promise<boolean> {
    const rolled = await this.exclusive(key, async () => {
      const cur = (await this.d.store.attemptsFor(key)).find(
        (a) => a.id === attempt.id
      );
      if (cur?.phase !== "active") return false;
      const release = await this.d.store.getRelease(cur.releaseId);
      if (!release) return false;
      await this.meshEvent("error", "node_mesh_device_roll", cur, key, {
        outcome: "rolling",
        absentMs,
        headscaleKeyId: cur.mesh?.headscaleKeyId,
      });
      if (!(await this.closeAndConfirm(cur))) {
        // Still `active`: a later pass rolls it again and re-reads the close (STEP_NEVER_WAITS).
        if (this.closeOverdue(cur))
          await this.alert(key, release, cur, "close_unconfirmed", {
            why: MESH_DEVICE_ABSENT,
            ...this.closeDiagFields(cur),
          });
        return false;
      }
      await this.handleLost(key, release, cur, MESH_DEVICE_ABSENT);
      this.deviceWatch.delete(cur.id);
      return true;
    });
    return rolled ?? false;
  }

  /** True at most once per `ALERT_THROTTLE_MS` for one key. */
  private throttle(k: string): boolean {
    const now = this.d.clock.now();
    const last = this.lastAlertAt.get(k);
    if (last !== undefined && now - last < ALERT_THROTTLE_MS) return false;
    this.lastAlertAt.set(k, now);
    return true;
  }

  /** A `node_mesh_*` event through THE ONE EMIT HELPER (persisted on the attempt when there is one). */
  private meshEvent(
    level: "info" | "warn" | "error",
    msg: string,
    attempt: AttemptRow | undefined,
    key: WorkloadKey | undefined,
    fields: Record<string, unknown> & { readonly outcome: string }
  ): Promise<void> {
    return this.record(level, msg, attempt, {
      component: "node-deploy-sequencer",
      env: this.d.config.environment,
      ...(key ? { nodeId: key.nodeId, workload: key.workload } : {}),
      ...(attempt
        ? {
            releaseId: attempt.releaseId,
            attempt: attempt.attempt,
            dseq: attempt.externalName,
          }
        : {}),
      step: msg.replace(/^node_/u, ""),
      ...fields,
    });
  }

  // -------------------------------------------------------------------------------------------
  // reconcile: detect a LOST lease and let `step` redeploy it
  // -------------------------------------------------------------------------------------------

  async reconcile(key: WorkloadKey): Promise<ReconcileOutcome> {
    return (
      (await this.exclusive(key, () => this.reconcileLocked(key))) ?? "busy"
    );
  }

  private async reconcileLocked(key: WorkloadKey): Promise<ReconcileOutcome> {
    if (key.env !== this.d.config.environment) return "none";
    const desired = await this.d.store.getDesired(key);
    if (!desired || desired.state !== "running") return "none";
    const all = await this.d.store.attemptsFor(key);
    const active = all.find((a) => a.phase === "active");
    if (!active?.externalName) return "none";
    const release = await this.d.store.getRelease(active.releaseId);
    if (!release) return "none";

    let lost = false;
    let why = "";
    let observeOk = true;
    try {
      const obs = await this.d.payer.observe({
        cogniKey: active.cogniKey,
        externalName: active.externalName,
      });
      if (!obs.found || obs.resource?.state === "closed") {
        lost = true;
        why = "observe_closed";
      }
    } catch {
      observeOk = false; // a blip is not a loss
    }
    if (!lost && this.d.chain) {
      try {
        const truth = await this.d.chain.deploymentState(active.externalName);
        if (truth === "closed" || truth === "insufficient_funds") {
          lost = true;
          why = `chain_${truth}`;
        }
      } catch {
        /* chain read failure is not a loss */
      }
    }

    if (lost) return this.handleLost(key, release, active, why);

    // Live on chain: a failed proof is only an alert until it has lasted `unhealthyLostMs`.
    if (release.spec.kind === "app" && observeOk) {
      const proof = await this.quickProof(release, active);
      // `error` is null on an active attempt; DEPENDENCY_DOWN_MARK records that the current unhealthy
      // clock was started by (or has run through) a dependency outage, not by a bad lease.
      const wasDependencyDown = active.error === DEPENDENCY_DOWN_MARK;
      if (proof === "healthy") {
        if (active.unhealthySince || wasDependencyDown) {
          await this.d.store.updateAttempt(active.id, {
            unhealthySince: null,
            ...(wasDependencyDown ? { error: null } : {}),
          });
          await this.emit(key, release, active, "unhealthy_cleared", "ok");
        }
        return "healthy";
      }
      if (proof === "lease_bad" && wasDependencyDown) {
        // /version started failing only after a dependency outage: the 15 minutes for a BAD lease
        // start now, so one /version blip can never close a lease the outage kept alive.
        await this.d.store.updateAttempt(active.id, {
          unhealthySince: new Date(this.d.clock.now()),
          error: null,
        });
        await this.alert(key, release, active, "proof_failing", {
          why: "version_failing_after_dependency_down",
        });
        return "unhealthy_waiting";
      }
      if (proof === "dependency_down" && !wasDependencyDown)
        await this.d.store.updateAttempt(active.id, {
          error: DEPENDENCY_DOWN_MARK,
        });
      const since = active.unhealthySince ?? new Date(this.d.clock.now());
      if (!active.unhealthySince) {
        await this.d.store.updateAttempt(active.id, { unhealthySince: since });
        await this.alert(key, release, active, "proof_failing", {});
        return "unhealthy_waiting";
      }
      if (
        this.d.clock.now() - since.getTime() >=
        this.d.config.unhealthyLostMs
      ) {
        if (proof === "dependency_down") {
          // The lease still serves its exact build: a failing /readyz is a dependency outage, and a
          // replacement would hit the same outage. Keep it, alert, never close or redeploy.
          await this.alert(key, release, active, "dependency_down", {
            why: "readyz_failing_version_serving",
          });
          return "unhealthy_waiting";
        }
        // lease_bad: /version fails too. A failing but LIVE lease is closed and confirmed before anything replaces it.
        if (await this.closeAndConfirm(active))
          return this.handleLost(key, release, active, "proof_failed_15m");
        // The next reconcile pass re-reads the close (STEP_NEVER_WAITS).
        if (this.closeOverdue(active))
          await this.alert(key, release, active, "close_unconfirmed", {
            why: "proof_failed_15m",
            ...this.closeDiagFields(active),
          });
        return "unhealthy_waiting";
      }
      return "unhealthy_waiting";
    }
    return "healthy";
  }

  private async handleLost(
    key: WorkloadKey,
    release: ReleaseRow,
    active: AttemptRow,
    why: string
  ): Promise<ReconcileOutcome> {
    const lost = await this.d.store.updateAttempt(active.id, {
      phase: "lost",
      error: why,
    });
    if (release.spec.kind === "state") {
      // STATE_IS_NEVER_AUTO_REPLACED: alert, never recreate.
      await this.alert(key, release, lost, "state_lease_lost", { why });
      return "lost_state_alert";
    }
    await this.emit(key, release, lost, "lease_lost", "lost", { why });
    return "lost_app";
  }

  /**
   * `dependency_down`: the exact build still answers /version but /readyz fails (a dependency outage the
   * lease cannot fix). `lease_bad`: /version itself fails or serves another sha.
   */
  private async quickProof(
    release: ReleaseRow,
    a: AttemptRow
  ): Promise<"healthy" | "dependency_down" | "lease_bad"> {
    const w = release.spec;
    const hosts = publicHostsOf(w);
    const ingress = ingressHostOf(a.endpoints, hosts);
    const health = w.health;
    if (hosts.length === 0 || !ingress || !health) return "healthy";
    const versions = await Promise.all(
      hosts.map((h) => this.d.probe.hostRouted(ingress, h, health.version))
    );
    if (
      versions.some(
        (v) => v.status !== 200 || buildShaOf(v.body) !== release.sourceSha
      )
    )
      return "lease_bad";
    const readies = await Promise.all(
      hosts.map((h) => this.d.probe.hostRouted(ingress, h, health.ready))
    );
    return readies.every((r) => r.status === 200)
      ? "healthy"
      : "dependency_down";
  }

  // -------------------------------------------------------------------------------------------
  // plumbing
  // -------------------------------------------------------------------------------------------

  private async exclusive<T>(
    key: WorkloadKey,
    fn: () => Promise<T>
  ): Promise<T | undefined> {
    const k = keyString(key);
    if (this.running.has(k)) return undefined;
    this.running.add(k);
    try {
      return await fn();
    } finally {
      this.running.delete(k);
    }
  }

  /**
   * THE ONE EMIT HELPER. Every sequencer event — `node_deploy_step`, `node_deploy_provider_strike`,
   * `node_deploy_alert` — is written by `record`, which logs the line AND (when the event belongs to an
   * attempt) appends the same step to that attempt's durable timeline. There is no second code path, so
   * the Loki event and the persisted step cannot drift (task.5400 observability).
   *
   * Persistence is observability only: a failed append is logged `node_deploy_step_persist_failed` and
   * NEVER fails or delays the deploy decision that emitted the step. Qualification receipts use
   * requiredPersistence: their complete bounded subject is saved and a failed write refuses proof. Consecutive identical steps of one
   * attempt (a poll loop) collapse into one persisted row; the log line is still written every time.
   */
  private async record(
    level: "info" | "warn" | "error",
    msg: string,
    attempt: AttemptRow | undefined,
    fields: Record<string, unknown>,
    requiredPersistence = false
  ): Promise<void> {
    const now = this.d.clock.now();
    // `elapsedMs` = time since the attempt row was created: the step-latency series Grafana unwraps.
    const elapsedMs =
      attempt?.createdAt instanceof Date
        ? Math.max(0, now - attempt.createdAt.getTime())
        : undefined;
    this.d.log[level](
      elapsedMs === undefined ? fields : { ...fields, elapsedMs },
      msg
    );
    if (!attempt) return;
    const reason = requiredPersistence
      ? textOf(fields.reason)
      : reasonOf(fields);
    const dseq = textOf(fields.dseq);
    const provider = textOf(fields.provider) ?? attempt.provider;
    const step: AttemptStep = {
      step: String(fields.step),
      outcome: String(fields.outcome),
      ...(reason ? { reason } : {}),
      ...(dseq ? { dseq } : {}),
      ...(provider ? { provider } : {}),
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      at: new Date(now).toISOString(),
    };
    const signature = `${step.step}|${step.outcome}|${step.reason ?? ""}`;
    if (this.lastStep.get(attempt.id) === signature) return;
    if (this.lastStep.size > 500) this.lastStep.clear();
    this.lastStep.set(attempt.id, signature);
    try {
      await this.d.store.appendAttemptStep(attempt.id, step);
    } catch (error) {
      this.lastStep.delete(attempt.id);
      this.d.log.warn(
        {
          component: "node-deploy-sequencer",
          nodeId: fields.nodeId,
          env: fields.env,
          workload: fields.workload,
          releaseId: fields.releaseId,
          attempt: fields.attempt,
          step: step.step,
          outcome: step.outcome,
          error: errText(error).slice(0, 300),
        },
        "node_deploy_step_persist_failed"
      );
      if (requiredPersistence) throw error;
    }
  }

  /**
   * Persist why a release waits before its first attempt (bug.5682), so `GET /deploy/workloads` can say
   * it: a pre-attempt wait has no attempt timeline. Written only when the reason changes; observability
   * only, so a failed write is logged and never changes the decision.
   */
  private async noteWait(
    key: WorkloadKey,
    release: ReleaseRow,
    reason: string
  ): Promise<void> {
    const text = reason.slice(0, 600);
    if (
      (this.lastWait.get(release.id) ?? release.dependencyWait?.reason) === text
    )
      return;
    if (this.lastWait.size > 500) this.lastWait.clear();
    this.lastWait.set(release.id, text);
    try {
      await this.d.store.noteDependencyWait(release.id, {
        reason: text,
        at: new Date(this.d.clock.now()).toISOString(),
      });
    } catch (error) {
      this.lastWait.delete(release.id);
      this.d.log.warn(
        {
          component: "node-deploy-sequencer",
          nodeId: key.nodeId,
          env: key.env,
          workload: key.workload,
          releaseId: release.id,
          error: errText(error).slice(0, 300),
        },
        "node_deploy_wait_persist_failed"
      );
    }
  }

  private emit(
    key: WorkloadKey,
    release: ReleaseRow | undefined,
    attempt: AttemptRow | undefined,
    step: string,
    outcome: string,
    extra: Record<string, unknown> = {},
    requiredPersistence = false
  ): Promise<void> {
    return this.record(
      "info",
      "node_deploy_step",
      attempt,
      {
        component: "node-deploy-sequencer",
        nodeId: key.nodeId,
        env: key.env,
        workload: key.workload,
        releaseId: release?.id,
        attempt: attempt?.attempt,
        dseq: attempt?.externalName,
        step,
        outcome,
        sourceSha: release?.sourceSha,
        ...extra,
      },
      requiredPersistence
    );
  }

  /**
   * A tick-level failure repeats every tick while its cause persists (a down database, a bad row), so it
   * is throttled per (workload, loop, message) like every other alert. It belongs to no attempt, so it
   * is logged only.
   */
  private loopError(key: WorkloadKey, loop: string, error: unknown): void {
    const message = errText(error).slice(0, 300);
    const throttleKey = `${keyString(key)}/loop:${loop}/${message}`;
    const now = this.d.clock.now();
    const last = this.lastAlertAt.get(throttleKey);
    if (last !== undefined && now - last < ALERT_THROTTLE_MS) return;
    this.lastAlertAt.set(throttleKey, now);
    void this.record("error", "node_deploy_step", undefined, {
      component: "node-deploy-sequencer",
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      step: loop,
      outcome: "threw",
      error: message,
    });
  }

  /**
   * A provider-attributable failure (it won the auction but could not serve, or landed on blue's
   * provider). The actuator's v1 wire has no way to take a strike or an exclusion from us, so this
   * event is the record: one line per occurrence, never throttled, queryable by message.
   */
  private strike(
    key: WorkloadKey,
    release: ReleaseRow,
    attempt: AttemptRow,
    reason: string
  ): Promise<void> {
    return this.record("warn", "node_deploy_provider_strike", attempt, {
      component: "node-deploy-sequencer",
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      releaseId: release.id,
      attempt: attempt.attempt,
      dseq: attempt.externalName,
      provider: attempt.provider,
      step: "provider_strike",
      outcome: reason,
      sourceSha: release.sourceSha,
    });
  }

  private alert(
    key: WorkloadKey,
    release: ReleaseRow | undefined,
    attempt: AttemptRow | undefined,
    reason: string,
    extra: Record<string, unknown> = {}
  ): Promise<void> {
    // One alert per (workload, release, reason) per 10 minutes: a parked release is re-evaluated every
    // tick and must not write a line per tick.
    const throttleKey = `${keyString(key)}/${release?.id ?? "-"}/${reason}`;
    const now = this.d.clock.now();
    const last = this.lastAlertAt.get(throttleKey);
    if (last !== undefined && now - last < ALERT_THROTTLE_MS)
      return Promise.resolve();
    this.lastAlertAt.set(throttleKey, now);
    return this.record("error", "node_deploy_alert", attempt, {
      component: "node-deploy-sequencer",
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      releaseId: release?.id,
      attempt: attempt?.attempt,
      dseq: attempt?.externalName,
      step: "alert",
      outcome: reason,
      sourceSha: release?.sourceSha,
      ...extra,
    });
  }
}

/** Persisted on an attempt whose create was refused, so a re-drive fails it instead of replaying the key. */
const REFUSED_PREFIX = "create refused: ";

/** WALLET_WAIT_IS_NOT_AN_ATTEMPT: an unpaid attempt waiting for the wallet, stamped with its first busy reply. */
const WALLET_BUSY_PREFIX = "unpaid: wallet_busy@";

/** ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): an unpaid attempt waiting for the Console account's funds. */
const ACCOUNT_UNFUNDED_PREFIX = "unpaid: account_unfunded@";

/** While the fleet latch is set, one create per this interval probes the account; the rest wait unpaid. */
const ACCOUNT_UNFUNDED_PROBE_MS = 60_000;

/**
 * KEY_STORED_BEFORE_PAY: a mesh attempt waiting for its key (`mesh_key_pending: <reason>`). Written only
 * before the dispatch marker, so an attempt carrying it never reached a paid call.
 */
const MESH_KEY_PENDING = "mesh_key_pending: ";

/** Max diagnostic text. Native decision evidence is bounded independently and comes first. */
const ERROR_TEXT_MAX = 2000;

/** Marker on an ACTIVE attempt (whose `error` is otherwise null): its failing proof is a dependency outage. */
const DEPENDENCY_DOWN_MARK = "dependency_down";

/** `ambiguous: <code>`; a network failure carries the failure time: `ambiguous: network@<epoch ms>`. */
function ambiguousMarker(code: string, now: number): string {
  return code === "network"
    ? `ambiguous: network@${now}`
    : `ambiguous: ${code}`;
}

/** When this attempt first met a busy wallet (its marker stamp); undefined when it is not waiting. */
function walletBusySince(attempt: AttemptRow): number | undefined {
  const m = /^unpaid: wallet_busy@(\d+)$/u.exec(attempt.error ?? "");
  return m ? Number(m[1]) : undefined;
}

/**
 * When this attempt first met an unfunded Console account (`since`) and when the account last refused a
 * create (`last`, absent on a marker written before it existed); undefined when it is not waiting for
 * funds. Strict: it never matches the wallet-busy or an ambiguous marker, and vice versa.
 */
export function accountUnfundedMarker(attempt: {
  readonly error?: string | null | undefined;
}): { readonly since: number; readonly last: number | undefined } | undefined {
  const m = /^unpaid: account_unfunded@(\d+)(?:;last@(\d+))?$/u.exec(
    attempt.error ?? ""
  );
  return m
    ? {
        since: Number(m[1]),
        last: m[2] === undefined ? undefined : Number(m[2]),
      }
    : undefined;
}

/** The first-refusal stamp of `accountUnfundedMarker`. */
export function accountUnfundedSince(attempt: {
  readonly error?: string | null | undefined;
}): number | undefined {
  return accountUnfundedMarker(attempt)?.since;
}

/** When a create entered native IO or failed in transit (stamp, else legacy createdAt). */
function networkFailureAt(attempt: AttemptRow): number | undefined {
  const m = /^ambiguous: (?:network|dispatch)(?:@(\d+))?$/u.exec(
    attempt.error ?? ""
  );
  if (!m) return undefined;
  return m[1] ? Number(m[1]) : attempt.createdAt.getTime();
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The human reason of a step: the first textual explanation its event carries, bounded. */
function reasonOf(fields: Record<string, unknown>): string | undefined {
  for (const k of ["reason", "why", "error", "last", "code"]) {
    const v = textOf(fields[k]);
    if (v) return v.slice(0, 300);
  }
  return undefined;
}

function tryForwarded(
  endpoints: readonly string[]
): { host: string; port: number } | undefined {
  try {
    return forwardedTcpEndpoint(endpoints);
  } catch {
    return undefined;
  }
}

function buildShaOf(body: string): string | undefined {
  try {
    const v = (JSON.parse(body) as { buildSha?: unknown }).buildSha;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
