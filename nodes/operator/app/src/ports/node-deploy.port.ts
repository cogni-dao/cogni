// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@ports/node-deploy.port`
 * Purpose: The node-deploy sequencer's domain types and seams — workload keys, releases, attempts,
 *   the attempt phase machine, and the payer / edge DNS / probe / store / secrets / chain / clock
 *   ports — so the REAL state machine runs unchanged over fakes in tests, over the Akash Console in
 *   local dev (ConsolePayer) and over the private actuator in production (ActuatorPayer). task.5400.
 * Scope: Types, interfaces, one error class and tiny pure helpers. No IO.
 * Invariants:
 *   - PHASES: planned -> created -> proving -> proven -> active -> retiring -> retired. A failure
 *     before cutover goes planned|created|proving|proven -> closing -> failed. A live lease that
 *     chain truth (or a 15-minute failed proof) says is gone goes active -> lost.
 *   - KEY_IS_NEVER_REUSED: `cogniKey` embeds `(release, attempt)`; every create takes the next ordinal.
 *   - ONE_PAYER_PORT: `PayerPort` has exactly two implementations (ActuatorPayer in prod, ConsolePayer
 *     in dev). The sequencer never knows which.
 *   - NO_DNS_DELETE: `DnsRecordsPort` has no delete. The edge can never be withdrawn by construction
 *     (bug.5301); only node removal, which is not this component, deletes a record.
 * Side-effects: none
 * Links: features/node-deploy/sequencer.ts, task.5400, story.5127
 * @public
 */

import type { NodeWorkloadSpec } from "@cogni/repo-spec";

export type { NodeWorkloadSpec };

export type AttemptPhase =
  | "planned"
  | "created"
  | "proving"
  | "proven"
  | "active"
  | "retiring"
  | "retired"
  | "closing"
  | "failed"
  | "lost";

/** Phases in which this attempt is mid-flight and `step` must drive it forward. */
export const IN_FLIGHT_PHASES: readonly AttemptPhase[] = [
  "planned",
  "created",
  "proving",
  "proven",
];

export interface WorkloadKey {
  readonly nodeId: string;
  readonly env: string;
  readonly workload: string;
}

export const keyString = (k: WorkloadKey): string =>
  `${k.nodeId}/${k.env}/${k.workload}`;

/**
 * A test env's workload key (story.5159): `te` + 6 lowercase letters. One plain label (no hyphen, no digit), so
 * `<slug>-<key>` is a sibling host the edge guard already admits.
 */
export const TEST_ENV_KEY_RE = /^te[a-z]{6}$/;
export const isTestEnvKey = (workload: string): boolean =>
  TEST_ENV_KEY_RE.test(workload);
/**
 * The env var `testEnvSpec` sets on every test env release spec. The key shape alone also matches real words
 * (`template`, `terminal`, `telegram`, `temporal`), so anything that ACTS on a row (TTL stop, topology filter)
 * needs the key shape AND this marker in the stored spec.
 */
export const TEST_ENV_MARKER_ENV = "COGNI_TEST_ENV";
export const isTestEnvSpec = (spec: {
  readonly name: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}): boolean =>
  isTestEnvKey(spec.name) && spec.env?.[TEST_ENV_MARKER_ENV] === "1";

export interface ReleaseRow extends WorkloadKey {
  readonly id: string;
  readonly sourceSha: string;
  /** Store-owned terminal admission verdict, separate from the immutable workload spec. */
  readonly admissionRefusal?:
    | {
        readonly reason: string;
        readonly at: string;
      }
    | undefined;
  /**
   * The latest pre-attempt dependency wait (bug.5682): why the sequencer has not started an attempt.
   * Observability only; it never gates a decision and is overwritten when the reason changes.
   */
  readonly dependencyWait?:
    | {
        readonly reason: string;
        readonly at: string;
      }
    | undefined;
  /**
   * The spec to deploy. While `spec.imagePending` is true its image is the tag node CI publishes at
   * `sourceSha` and NO create may be sent; once the digest is pinned the store returns the spec with that
   * digest as `image` and no `imagePending` (see `pinResolvedImage`).
   */
  readonly spec: NodeWorkloadSpec;
  /** The digest this release pinned (write-once); undefined until the sequencer resolves a pending image. */
  readonly resolvedImage?: string | undefined;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/**
 * The spec a release deploys once its image digest is pinned: the digest replaces the pending tag and the
 * pending flag is dropped. A spec whose image was never pending is returned unchanged.
 */
export function withResolvedImage(
  spec: NodeWorkloadSpec,
  resolvedImage: string | undefined
): NodeWorkloadSpec {
  if (!spec.imagePending || !resolvedImage) return spec;
  const { imagePending: _pending, ...rest } = spec;
  return { ...rest, image: resolvedImage };
}

export type DesiredState = "running" | "stopped";

/** Who asked to stop a workload and, for retained state, to destroy one lease (task.5491). */
export interface StopRecord {
  readonly requestedBy: string;
  readonly at: string;
  readonly destroy?:
    | {
        readonly dseq: string;
        readonly by: string;
        readonly at: string;
      }
    | undefined;
}

export interface DesiredRow extends WorkloadKey {
  readonly state: DesiredState;
  readonly releaseId: string;
  readonly updatedAt: Date;
  /** Durable game-day intent (an operator verb), consumed and cleared by the sequencer. */
  readonly gameDayRequestedAt?: Date | undefined;
  /** The stop record; undefined while running, and for a row stopped by hand before the verb. */
  readonly stop?: StopRecord | undefined;
}

export type RequestStopResult =
  | { readonly ok: true; readonly desired: DesiredRow }
  | { readonly ok: false; readonly reason: "not_found" | "release_changed" };

/** Hard cap of persisted steps per attempt; the newest are kept (task.5400 observability). */
export const MAX_ATTEMPT_STEPS = 100;

/**
 * One sequencer step as persisted on its attempt. Written by the SAME `emit` call that logs
 * `node_deploy_step`, so the durable timeline and the Loki event cannot drift.
 */
export interface AttemptStep {
  readonly step: string;
  readonly outcome: string;
  readonly reason?: string | undefined;
  readonly dseq?: string | undefined;
  readonly provider?: string | undefined;
  /** Milliseconds from the attempt row's creation to this step (the step-latency series). */
  readonly elapsedMs?: number | undefined;
  /** ISO-8601 instant the step was emitted. */
  readonly at: string;
}

export interface AttemptRow {
  readonly id: string;
  readonly releaseId: string;
  readonly attempt: number;
  readonly cogniKey: string;
  readonly externalName: string | undefined;
  readonly provider: string | undefined;
  readonly endpoints: readonly string[];
  readonly phase: AttemptPhase;
  readonly error: string | undefined;
  readonly unhealthySince: Date | undefined;
  readonly createdAt: Date;
  readonly leasedAt: Date | undefined;
  readonly updatedAt: Date;
  /** First entry into phase `active` (write-once, task.5442). Undefined = never, or before the column. */
  readonly activatedAt?: Date | undefined;
  /** First park verdict recorded on this attempt (write-once, task.5442). */
  readonly parkedAt?: Date | undefined;
  /** Oldest first, at most `MAX_ATTEMPT_STEPS`. Empty for attempts that predate the timeline. */
  readonly steps: readonly AttemptStep[];
  /**
   * HR 18 (task.5431): how this attempt reaches the env's shared substrate. Written once at insert,
   * never changed. Undefined = an attempt that predates the field (egress).
   */
  readonly transport?: SubstrateTransport | undefined;
  /** Mesh lifecycle of a `mesh` attempt. Never holds a key value. */
  readonly mesh?: AttemptMesh | undefined;
  /** Monotonic per-workload fencing epoch (task.5519); undefined when non-exclusive or pre-0074. */
  readonly exclusiveEpoch?: number | undefined;
}

/** One provider whose ingress did not route our host on some lane, CONFIRMED (bug.5586). */
export interface HostNotRoutedStrike {
  readonly provider: string;
  /** The newest confirmed strike's attempt `updated_at`. */
  readonly lastStruckAt: Date;
  /** The release of that strike: it served on ANOTHER provider, so the app serves its host. */
  readonly confirmingReleaseId: string;
}

/** Phases of an attempt that served (proved) at some point. */
export const SERVED_ATTEMPT_PHASES: readonly AttemptPhase[] = [
  "proven",
  "active",
  "retiring",
  "retired",
  "lost",
];

/**
 * `egress` = source-IP admission (its catalog `compute_egress_cidrs` firewall rows were deleted by
 * task.5428, so only drain and rollback history use it); `mesh` = the env tailnet.
 */
export type SubstrateTransport = "egress" | "mesh";

/**
 * The durable mesh record of one `mesh` attempt (task.5431, hub node-service-delivery section 3). The key
 * VALUE is never here: it lives only in the attempt's create-once Secret. `headscaleKeyId` is a provider
 * id (PROVIDER_IDS_ARE_NAMESPACED), written BEFORE that Secret so the sweep never expires a stored key.
 */
export interface AttemptMesh {
  /** The substrate ports the attempt's env points at: its companion listeners and its policy grant. */
  readonly ports: readonly number[];
  /** `<slug>-<workload>-<release id prefix>-a<attempt>`. */
  readonly deviceName: string;
  /** Companion digests, pinned once per release (CD3): every attempt of a release uses the same two. */
  readonly images: { readonly mesh: string; readonly substrate: string };
  readonly headscaleKeyId?: string | undefined;
  /**
   * HR 23: the coordinator epoch the key was minted in (the creation time of the tailnet's owner object)
   * and the key's own creation time. An id from another epoch, or whose listed key has another creation
   * time, names nothing of ours: it never revokes, protects or counts anything.
   */
  readonly headscaleEpoch?: string | undefined;
  readonly headscaleKeyCreatedAt?: string | undefined;
  /** ISO instant the revoke was read back (key expired, devices gone). */
  readonly revokedAt?: string | undefined;
  /** ISO instant the attempt's Secret was deleted (one pass after the revoke readback). */
  readonly secretDeletedAt?: string | undefined;
}

export interface AttemptPatch {
  phase?: AttemptPhase;
  externalName?: string;
  provider?: string;
  endpoints?: readonly string[];
  error?: string | null;
  unhealthySince?: Date | null;
  leasedAt?: Date;
  /**
   * The activation instant (task.5442). Write-once: the store keeps an existing value, so only the
   * first activation of an attempt is ever recorded.
   */
  activatedAt?: Date;
  /** The park-verdict instant (task.5442). Write-once, like `activatedAt`. */
  parkedAt?: Date;
  /** Replaces the whole mesh record. */
  mesh?: AttemptMesh;
}

/**
 * `nd:<k8s-namespace>:<nodeId>:<workload>:<releaseId>:<attempt>` — the actuator idempotency key
 * (task.5400 binding rule). Url-safe by construction: every segment is a DNS label or a uuid.
 */
export function buildCogniKey(input: {
  readonly namespace: string;
  readonly nodeId: string;
  readonly workload: string;
  readonly releaseId: string;
  readonly attempt: number;
}): string {
  return `nd:${input.namespace}:${input.nodeId}:${input.workload}:${input.releaseId}:${input.attempt}`;
}

/** The actuator wire's stated identity for one attempt. Never derived from the key. */
export function buildIdentity(input: {
  readonly nodeId: string;
  readonly releaseId: string;
  readonly attempt: number;
}): {
  nodeId: string;
  compositeUid: string;
  compositeGeneration: number;
} {
  return {
    nodeId: input.nodeId,
    compositeUid: `nd-${input.releaseId}`,
    compositeGeneration: input.attempt,
  };
}

/** Consecutive failed attempts of ONE release, counted from the newest backwards. */
export function consecutiveFailures(
  attemptsNewestFirst: readonly AttemptRow[]
): number {
  let n = 0;
  for (const a of attemptsNewestFirst) {
    if (a.phase === "failed" || a.phase === "closing") n++;
    else break;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Payer
// ---------------------------------------------------------------------------------------------

/** The provider-agnostic spec on the actuator v1 wire (`AkashTxSpecSchema`). */
export interface PayerSpec {
  readonly name: string;
  /**
   * Hard placement requirement (ISO 3166-1 alpha-2): the release's manifest set (story.5141), else the
   * node's catalog `required_placement_countries[<env>]` (task.5405). Absent = the actuator's default screening.
   */
  readonly placement?: { readonly requiredCountryCodes: readonly string[] };
  /**
   * `"none"` (bug.5670): the release was lowered as a worker, so it binds no node database cell and the
   * actuator's cell guard does not judge it as the binder. Set only by `toPayerSpec` from the release's
   * frozen `runtimeProfile`; absent means "judge as the binder".
   */
  readonly databaseBinding?: "none";
  readonly services: readonly {
    readonly name: string;
    readonly image: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly command?: readonly string[];
    readonly args?: readonly string[];
    readonly cpuUnits: number;
    readonly memoryMi: number;
    readonly storageMi: number;
    readonly volumes?: readonly {
      readonly name: string;
      readonly sizeMi: number;
      readonly mountPath: string;
      readonly tier: "hdd" | "ssd" | "nvme";
    }[];
    readonly expose?: readonly {
      readonly port: number;
      readonly as: number;
      readonly global: boolean;
      readonly hosts?: readonly string[];
    }[];
  }[];
}

export interface PayerCreateRequest {
  readonly cogniKey: string;
  readonly environment: string;
  readonly identity: {
    readonly nodeId: string;
    readonly compositeUid: string;
    readonly compositeGeneration: number;
  };
  readonly spec: PayerSpec;
  /**
   * Providers that must NOT win this create: the provider currently serving blue, because two leases
   * on one provider ingress cannot both claim one host. Both payers honor it (ConsolePayer filters its
   * bids; ActuatorPayer sends it on the v1 wire, where the actuator UNIONS it into its tried-provider
   * set so it can only narrow the eligible bids). The sequencer's post-hoc `same_provider_as_blue`
   * proof refusal stays as the backstop.
   */
  readonly excludeProviders?: readonly string[];
  /**
   * Providers this create MAY win (task.5405): the interim set whose egress is admitted to the
   * shared substrate. The actuator INTERSECTS it with its own configured allowlist (never widens it)
   * and refuses with a clear reason when the intersection is empty. Only ActuatorPayer sends it;
   * the dev ConsolePayer ignores it. Absent = no caller allowlist.
   */
  readonly allowProviders?: readonly string[];
}

export interface PayerResource {
  /** Opaque provider handle (the Akash dseq). */
  readonly externalName: string;
  readonly state: "pending" | "active" | "closed" | "unknown";
  /** Ingress hosts (no scheme) and `tcp://host:port` forwarded ports. */
  readonly endpoints: readonly string[];
  readonly providerAccount: string | undefined;
}

export type PayerErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "wallet_allocation_blocked"
  | "allocation_unresolved"
  | "allocation_ambiguous"
  | "allocation_rolled_back"
  | "account_unfunded"
  | "provider_rejected"
  | "placement_violated_by_incumbent"
  | "identity_conflict"
  | "provider_unavailable"
  | "outcome_unknown"
  | "ledger_unavailable"
  | "network";

/**
 * Failure of a payer call. `ambiguous` means "a paid lease MAY exist under this key": the caller
 * must resolve it through `observe(cogniKey)` and must NEVER blindly create again.
 * `definitive` (bug.5569) means the payer guarantees NOTHING bills under this key: the create was
 * refused before any deployment existed, or the deployment it opened was closed and that close was
 * read back. It is set only on the actuator's positive proof (`nothingBilling: true` on the wire).
 * It proves the create is no longer in flight, so the caller may skip its in-flight grace. It is
 * NEVER a license to skip `observe`: that observe is what settles or releases the payer's receipt
 * (a skipped one strands the wallet slot or leaves a phantom open lease). Absent is the safe answer.
 */
export class PayerError extends Error {
  constructor(
    readonly code: PayerErrorCode,
    message: string,
    readonly ambiguous: boolean,
    readonly definitive = false
  ) {
    super(message);
    this.name = "PayerError";
  }
}

export interface PayerPort {
  /** Idempotent by `cogniKey`. Returns once the lease exists; boot convergence is the caller's. */
  create(req: PayerCreateRequest): Promise<PayerResource>;
  /** Unpaid read. `found:false` means no resource exists under this key. */
  observe(req: {
    readonly cogniKey: string;
    readonly externalName?: string;
  }): Promise<{ found: boolean; resource?: PayerResource }>;
  delete(req: {
    readonly cogniKey: string;
    readonly externalName: string;
    /**
     * task.5491: the explicit destroy of retained storage. Sent only by the sequencer, only for a stored,
     * dseq-matched, audited destroy. Omitted from the wire when unset. The actuator still refuses a
     * database cell with an applied binding.
     */
    readonly destroyRetainedData?: true | undefined;
  }): Promise<void>;
}

/** Options for `ChainTruthPort.deploymentState`. */
export interface ChainTruthReadOptions {
  /**
   * When true, keep querying fallback endpoints after an `active` answer so a lagging primary
   * cannot mask a confirmed `closed` or `insufficient_funds` state on another endpoint.
   */
  readonly expectClosed?: boolean;
}

/** Independent chain/Console truth for a deployment, used to cross-check a close and detect loss. */
export interface ChainTruthPort {
  deploymentState(
    externalName: string,
    options?: ChainTruthReadOptions
  ): Promise<"active" | "closed" | "insufficient_funds" | "unknown">;
}

// ---------------------------------------------------------------------------------------------
// Edge DNS
// ---------------------------------------------------------------------------------------------

export interface DnsRecord {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly content: string;
  readonly proxied: boolean;
}

/** The blue/green edge's record: always proxied (edge PROXIED_REQUIRED). */
export interface DnsRecordInput {
  readonly type: "CNAME";
  readonly name: string;
  readonly content: string;
  readonly proxied: true;
}

/**
 * A DNS-only mesh record (task.5428, `features/node-deploy/mesh-dns`): Headscale and DERP do not work
 * behind the Cloudflare proxy, so these are never proxied. A separate type keeps the edge's literal.
 */
export interface DnsOnlyRecordInput {
  readonly type: "CNAME";
  readonly name: string;
  readonly content: string;
  readonly proxied: false;
}

/** Cloudflare zone records. Deliberately NO delete (NO_DNS_DELETE). */
export interface DnsRecordsPort {
  /** Bound native zone ID must name this zone. Read access proves no edit permission. */
  assertZoneIdentity(zoneName: string): Promise<void>;
  findByName(name: string): Promise<readonly DnsRecord[]>;
  create(input: DnsRecordInput | DnsOnlyRecordInput): Promise<DnsRecord>;
  update(
    id: string,
    input: DnsRecordInput | DnsOnlyRecordInput
  ): Promise<DnsRecord>;
  read(id: string): Promise<DnsRecord>;
}

export class DnsZoneIdentityError extends Error {
  constructor(
    readonly code: "zone_identity_unavailable" | "zone_identity_mismatch"
  ) {
    super(code);
    this.name = "DnsZoneIdentityError";
  }
}

// ---------------------------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------------------------

export interface HttpResult {
  readonly status: number;
  readonly body: string;
  readonly ms: number;
  readonly error?: string;
  /** Set when a public read could not use the authoritative path and fell back to DoH: the reason. */
  readonly fallback?: string;
}

export interface ProbePort {
  /**
   * POST over verified HTTPS to the observed static ingress. That one name is the DNS target, the TLS
   * SNI and certificate name, and the HTTP Host (a provider may answer 421 when SNI and Host differ).
   * No redirects. On a transport failure `status` is 0 and `error` is a normalized code, never a message.
   */
  qualification?(input: {
    readonly ingressHost: string;
    readonly path: string;
    readonly token: string;
    readonly mode: "qualify" | "readback";
    readonly timeoutMs: number;
  }): Promise<HttpResult>;
  /** GET `http://<ingressHost><path>` presenting `Host: <hostHeader>` (the provider's host routing). */
  hostRouted(
    ingressHost: string,
    hostHeader: string,
    path: string
  ): Promise<HttpResult>;
  /**
   * GET `https://<host><path>` through the public edge, `host` resolved at its zone's authoritative
   * nameservers (no local resolver, no public resolver's negative cache), real Host + SNI.
   */
  publicRead(host: string, path: string): Promise<HttpResult>;
  /**
   * The A records of `host` through the probe's recursive resolver (task.5431: the lane VM host, read once
   * per mesh pass). Absent on probes that cannot resolve; a failure throws.
   */
  resolveAddresses?(host: string): Promise<readonly string[]>;
  /** Postgres SSLRequest handshake against a forwarded tcp port. */
  tcpTls(host: string, port: number): Promise<boolean>;
}

// ---------------------------------------------------------------------------------------------
// Store / secrets / clock / log
// ---------------------------------------------------------------------------------------------

export interface RecordReleaseInput extends WorkloadKey {
  readonly sourceSha: string;
  readonly spec: NodeWorkloadSpec;
  readonly createdBy: string;
}

/** The sequencer's edge-selection row (task.5539). `selectedAttemptId` null = none selected. */
export interface SelectionRow {
  readonly nodeId: string;
  readonly env: string;
  readonly workload: string;
  readonly selectedAttemptId: string | null;
  /** Never decreases for a workload, even if the row is lost: see `selectAttempt`. */
  readonly seq: number;
  readonly updatedAt: Date;
}

export interface StorePort {
  getDesired(key: WorkloadKey): Promise<DesiredRow | undefined>;
  /**
   * Record a game-day intent on a RUNNING desired row. False when the workload has no desired row or
   * is stopped (a stopped workload has no lease to kill, and the intent would survive a restart).
   */
  requestGameDay(key: WorkloadKey): Promise<boolean>;
  /**
   * The ONE writer of desired state `stopped` (task.5491, CD4). One transaction with a row lock:
   * compare `releaseId` (else `release_changed`), set `stopped`, clear a pending game-day intent, stamp
   * `updatedAt` and merge the stop record. The first stopper fills `requestedBy`/`at` (also for a row
   * stopped by hand with no record); a `destroyDseq` sets or refreshes `destroy`; a repeat never clears
   * a stored destroy.
   */
  requestStop(
    key: WorkloadKey,
    input: {
      readonly by: string;
      readonly releaseId: string;
      readonly destroyDseq?: string | undefined;
    }
  ): Promise<RequestStopResult>;
  /** Clear a consumed game-day intent. */
  clearGameDay(key: WorkloadKey): Promise<void>;
  /** Desired rows for ONE deployment environment. A sequencer only ever lists its own env (CD4). */
  listDesired(env: string): Promise<readonly DesiredRow[]>;
  getRelease(id: string): Promise<ReleaseRow | undefined>;
  /**
   * Pin the digest a pending-image release deploys. WRITE_ONCE: only the first call writes
   * (`resolved_image IS NULL`); a later call returns the already pinned row unchanged, so every attempt of a
   * release deploys one image. Returns the release with its spec normalized (`withResolvedImage`).
   */
  pinResolvedImage(releaseId: string, image: string): Promise<ReleaseRow>;
  /** Atomically append a write-once refusal to existing release JSON. Never allocate an attempt.
   * A lost acknowledgement is unknown: callers must read the release before proceeding.
   */
  refuseAdmission(
    releaseId: string,
    refusal: NonNullable<ReleaseRow["admissionRefusal"]>
  ): Promise<ReleaseRow>;
  /** Record why a release waits before its first attempt (bug.5682). Best effort; the reason is value-free. */
  noteDependencyWait(
    releaseId: string,
    wait: NonNullable<ReleaseRow["dependencyWait"]>
  ): Promise<void>;
  /** Accepted source-wide OCI identity, independent of target environment. */
  acceptedBundle(release: ReleaseRow): Promise<string | undefined>;
  /** Atomically seal spec + primary digest under the source lock; undefined means another bundle won. */
  pinResolvedBundle(
    releaseId: string,
    spec: NodeWorkloadSpec
  ): Promise<ReleaseRow | undefined>;
  /** Write the immutable release AND point desired at it (state `running`) in one transaction. */
  recordRelease(
    input: RecordReleaseInput
  ): Promise<{ release: ReleaseRow; desired: DesiredRow }>;
  /** Every attempt of the workload across releases, newest first (created_at desc). */
  attemptsFor(key: WorkloadKey): Promise<readonly AttemptRow[]>;
  /**
   * ONE attempt by id, scoped to its workload (task.5539): undefined when the id is unknown OR belongs to another
   * node, env or workload. A single primary-key row read; unlike `attemptsFor` it is not a bounded window, so a
   * workload with many newer attempts still finds its live one.
   */
  attemptFor(
    key: WorkloadKey,
    attemptId: string
  ): Promise<AttemptRow | undefined>;
  /**
   * FLEET_HOST_MEMORY (bug.5586): distinct providers that failed an attempt `host_not_routed` on ANY
   * lane of this store (every node, env and workload) whose attempt changed phase at or after `since`,
   * newest strike first, at most `limit`. CONFIRMED only: the struck attempt's release also has an
   * attempt on a DIFFERENT provider in a `SERVED_ATTEMPT_PHASES` phase, so the app served its host and
   * the 404 was the provider's ingress. A release that never serves (a broken build) confirms nothing.
   * Bounded read: phase `closing|failed` (indexed), the time window, the limit; the confirmation is a
   * correlated EXISTS on the `(release_id, attempt)` unique index.
   */
  hostNotRoutedProviders(
    since: Date,
    limit: number
  ): Promise<readonly HostNotRoutedStrike[]>;
  /**
   * Insert the next attempt (phase `planned`) of a release. The ordinal is allocated by the store
   * and the key by `makeKey`, both before the row is visible. KEY_IS_NEVER_REUSED.
   */
  insertAttempt(
    releaseId: string,
    makeKey: (attempt: number) => string,
    /** Written in the same insert: transport (HR 18) and exclusiveEpoch (task.5519) are never a second write. */
    init?: {
      readonly transport?: SubstrateTransport;
      readonly exclusive?: boolean;
    }
  ): Promise<AttemptRow>;
  updateAttempt(id: string, patch: AttemptPatch): Promise<AttemptRow>;
  /**
   * The ONE writer of the selection row (task.5539, CD4). One atomic upsert: a new row starts at
   * `clockMs`; a change to a different `attemptId` (null clears) sets `seq = max(seq + 1, clockMs)`;
   * selecting the already selected attempt changes nothing (`changed: false`). Throws on a store error.
   */
  selectAttempt(
    key: WorkloadKey,
    attemptId: string | null,
    clockMs: number
  ): Promise<{ readonly row: SelectionRow; readonly changed: boolean }>;
  /** The selection row, or undefined when the workload never had one. */
  getSelection(key: WorkloadKey): Promise<SelectionRow | undefined>;
  /**
   * Append one step to the attempt's timeline (atomic; keeps the newest `MAX_ATTEMPT_STEPS`).
   * Never changes phase. Ordinary events are best-effort observability; qualification reservation
   * and evidence require this write to succeed and be read back before proof or cutover.
   */
  appendAttemptStep(attemptId: string, step: AttemptStep): Promise<void>;
}

export interface SecretsPort {
  /** Read the generated state password for `nd-<workload>-<env>`; undefined when absent. */
  getStatePassword(key: WorkloadKey): Promise<string | undefined>;
  /** Create once (never overwrite), return the stored value. */
  ensureStatePassword(key: WorkloadKey): Promise<string>;
}

export interface SequencerClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface SequencerLog {
  info(fields: Record<string, unknown>, msg: string): void;
  warn(fields: Record<string, unknown>, msg: string): void;
  error(fields: Record<string, unknown>, msg: string): void;
}
