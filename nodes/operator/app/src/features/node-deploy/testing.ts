// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/testing`
 * Purpose: In-memory fakes (store, payer, DNS, probes, secrets, clock) so the REAL sequencer state
 *   machine runs in unit tests and in the local live harness with no network (task.5400).
 * Scope: Test support only; imported by `*.test.ts`. Never imported by the sequencer bootstrap.
 * Invariants:
 *   - FAKE_CLOCK_SLEEP_ADVANCES: `sleep(ms)` advances time instead of waiting, so a 10-minute proof
 *     deadline costs microseconds.
 *   - FAKE_DNS_HAS_NO_DELETE: mirrors `DnsRecordsPort` exactly.
 * Side-effects: none
 * @internal
 */

import type {
  AttemptPatch,
  AttemptRow,
  AttemptStep,
  ChainTruthPort,
  DesiredRow,
  DnsOnlyRecordInput,
  DnsRecord,
  DnsRecordInput,
  DnsRecordsPort,
  HostNotRoutedStrike,
  HttpResult,
  NodeWorkloadSpec,
  PayerCreateRequest,
  PayerPort,
  PayerResource,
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
} from "@/ports";
import {
  DnsZoneIdentityError,
  keyString,
  MAX_ATTEMPT_STEPS,
  PayerError,
  SERVED_ATTEMPT_PHASES,
  withResolvedImage,
} from "@/ports";
import { resolveWorkloadZoneBinding } from "@/shared/node-registry/fleet-ownership";

import type { ChainTruthReadOptions } from "../../ports/node-deploy.port";
import { SUBSTRATE_PORTS } from "./substrate-ports";

export const WORKLOAD_ZONE = resolveWorkloadZoneBinding({
  fleetOwner: "cogni-dao",
  zoneName: "cognidao.org",
});

export const NODE_ID = "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d";
export const ENV = "production";
export const SHA_1 = "1".repeat(40);
export const SHA_2 = "2".repeat(40);
export const SHA_3 = "3".repeat(40);
export const DIGEST = `sha256:${"a".repeat(64)}`;
export const PUBLIC_HOST = "node-deploy-canary.cognidao.org";

export class FakeClock implements SequencerClock {
  constructor(public t = 1_800_000_000_000) {}
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export class MemoryLog implements SequencerLog {
  readonly lines: {
    level: string;
    fields: Record<string, unknown>;
    msg: string;
  }[] = [];
  info(fields: Record<string, unknown>, msg: string): void {
    this.lines.push({ level: "info", fields, msg });
  }
  warn(fields: Record<string, unknown>, msg: string): void {
    this.lines.push({ level: "warn", fields, msg });
  }
  error(fields: Record<string, unknown>, msg: string): void {
    this.lines.push({ level: "error", fields, msg });
  }
  steps(): string[] {
    return this.lines
      .filter((l) => l.msg === "node_deploy_step")
      .map((l) => `${String(l.fields.step)}:${String(l.fields.outcome)}`);
  }
  alerts(): string[] {
    return this.lines
      .filter((l) => l.msg === "node_deploy_alert")
      .map((l) => String(l.fields.outcome));
  }
}

export class MemoryStore implements StorePort {
  readonly releases = new Map<string, ReleaseRow>();
  readonly desired = new Map<string, DesiredRow>();
  readonly attempts: AttemptRow[] = [];
  private seq = 0;
  constructor(private readonly clock: SequencerClock) {}

  async getDesired(key: WorkloadKey): Promise<DesiredRow | undefined> {
    return this.desired.get(keyString(key));
  }
  async requestGameDay(key: WorkloadKey): Promise<boolean> {
    const cur = this.desired.get(keyString(key));
    if (!cur || cur.state !== "running") return false;
    this.desired.set(keyString(key), {
      ...cur,
      gameDayRequestedAt: new Date(this.clock.now()),
    });
    return true;
  }
  async requestStop(
    key: WorkloadKey,
    input: {
      readonly by: string;
      readonly releaseId: string;
      readonly destroyDseq?: string | undefined;
    }
  ): Promise<RequestStopResult> {
    const cur = this.desired.get(keyString(key));
    if (!cur) return { ok: false, reason: "not_found" };
    if (cur.releaseId !== input.releaseId)
      return { ok: false, reason: "release_changed" };
    const at = new Date(this.clock.now()).toISOString();
    const prior = cur.stop;
    const stop: StopRecord = {
      requestedBy: prior?.requestedBy ?? input.by,
      at: prior?.at ?? at,
      ...(input.destroyDseq
        ? { destroy: { dseq: input.destroyDseq, by: input.by, at } }
        : prior?.destroy
          ? { destroy: prior.destroy }
          : {}),
    };
    const desired: DesiredRow = {
      ...cur,
      state: "stopped",
      gameDayRequestedAt: undefined,
      stop,
      updatedAt: new Date(this.clock.now()),
    };
    this.desired.set(keyString(key), desired);
    return { ok: true, desired };
  }
  async clearGameDay(key: WorkloadKey): Promise<void> {
    const cur = this.desired.get(keyString(key));
    if (cur)
      this.desired.set(keyString(key), {
        ...cur,
        gameDayRequestedAt: undefined,
      });
  }
  async listDesired(env: string): Promise<readonly DesiredRow[]> {
    return [...this.desired.values()].filter((d) => d.env === env);
  }
  async getRelease(id: string): Promise<ReleaseRow | undefined> {
    return this.releases.get(id);
  }
  /** Mirrors the Postgres store: write-once pin, and the returned spec is normalized. */
  async pinResolvedImage(
    releaseId: string,
    image: string
  ): Promise<ReleaseRow> {
    const cur = this.releases.get(releaseId);
    if (!cur) throw new Error(`release ${releaseId} not found`);
    if (cur.admissionRefusal || cur.resolvedImage !== undefined) return cur;
    const next: ReleaseRow = {
      ...cur,
      spec: withResolvedImage(cur.spec, image),
      resolvedImage: image,
    };
    this.releases.set(releaseId, next);
    return next;
  }
  async noteDependencyWait(
    releaseId: string,
    wait: NonNullable<ReleaseRow["dependencyWait"]>
  ): Promise<void> {
    const cur = this.releases.get(releaseId);
    if (cur)
      this.releases.set(releaseId, { ...cur, dependencyWait: { ...wait } });
  }
  async refuseAdmission(
    releaseId: string,
    refusal: NonNullable<ReleaseRow["admissionRefusal"]>
  ): Promise<ReleaseRow> {
    const cur = this.releases.get(releaseId);
    if (!cur) throw new Error("release missing");
    if (cur.admissionRefusal) return cur;
    const refused = { ...cur, admissionRefusal: { ...refusal } };
    this.releases.set(releaseId, refused);
    return refused;
  }
  async acceptedBundle(release: ReleaseRow): Promise<string | undefined> {
    return [...this.releases.values()].find(
      (r) =>
        r.nodeId === release.nodeId &&
        r.sourceSha === release.sourceSha &&
        r.spec.artifactPlan?.repository ===
          release.spec.artifactPlan?.repository &&
        r.resolvedImage &&
        r.spec.artifactPlan?.bundleDigest
    )?.spec.artifactPlan?.bundleDigest;
  }
  async pinResolvedBundle(
    releaseId: string,
    spec: NodeWorkloadSpec
  ): Promise<ReleaseRow | undefined> {
    const cur = this.releases.get(releaseId);
    if (!cur) throw new Error("release missing");
    const accepted = [...this.releases.values()].find(
      (r) =>
        r.nodeId === cur.nodeId &&
        r.sourceSha === cur.sourceSha &&
        r.spec.artifactPlan?.repository === cur.spec.artifactPlan?.repository &&
        r.resolvedImage &&
        r.spec.artifactPlan?.bundleDigest
    )?.spec.artifactPlan?.bundleDigest;
    if (accepted && accepted !== spec.artifactPlan?.bundleDigest)
      return undefined;
    if (cur.admissionRefusal || cur.resolvedImage) return cur;
    const sealed = { ...cur, spec, resolvedImage: spec.image };
    this.releases.set(releaseId, sealed);
    return sealed;
  }
  async recordRelease(
    input: RecordReleaseInput
  ): Promise<{ release: ReleaseRow; desired: DesiredRow }> {
    const release: ReleaseRow = {
      id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}`,
      nodeId: input.nodeId,
      env: input.env,
      workload: input.workload,
      sourceSha: input.sourceSha,
      spec: input.spec,
      createdBy: input.createdBy,
      createdAt: new Date(this.clock.now()),
    };
    this.releases.set(release.id, release);
    const prev = this.desired.get(keyString(input));
    const desired: DesiredRow = {
      nodeId: input.nodeId,
      env: input.env,
      workload: input.workload,
      state: "running",
      releaseId: release.id,
      updatedAt: new Date(this.clock.now()),
      // Mirrors the Postgres upsert: the stop record is reset, a pending game-day only when it was stopped.
      ...(prev && prev.state !== "stopped" && prev.gameDayRequestedAt
        ? { gameDayRequestedAt: prev.gameDayRequestedAt }
        : {}),
    };
    this.desired.set(keyString(input), desired);
    return { release, desired };
  }
  setDesiredState(key: WorkloadKey, state: "running" | "stopped"): void {
    const cur = this.desired.get(keyString(key));
    if (cur) this.desired.set(keyString(key), { ...cur, state });
  }
  private releaseKey(a: AttemptRow): WorkloadKey | undefined {
    return this.releases.get(a.releaseId);
  }
  async attemptFor(
    key: WorkloadKey,
    attemptId: string
  ): Promise<AttemptRow | undefined> {
    const a = this.attempts.find((x) => x.id === attemptId);
    const r = a && this.releaseKey(a);
    return a && r && keyString(r) === keyString(key) ? a : undefined;
  }
  async attemptsFor(key: WorkloadKey): Promise<readonly AttemptRow[]> {
    // Newest first by insertion order (the real store orders by created_at desc).
    return this.attempts
      .filter((a) => {
        const r = this.releaseKey(a);
        return r && keyString(r) === keyString(key);
      })
      .reverse()
      .slice(0, 200); // the real store's window (`LIMIT 200`)
  }
  /**
   * Mirrors the Postgres store: closing|failed, `host_not_routed:` error, window, CONFIRMED (the same
   * release served on another provider), newest strike first.
   */
  async hostNotRoutedProviders(
    since: Date,
    limit: number
  ): Promise<readonly HostNotRoutedStrike[]> {
    const by = new Map<
      string,
      { lastStruckAt: Date; confirmingReleaseId: string }
    >();
    for (const a of this.attempts) {
      if (
        !a.provider ||
        (a.phase !== "closing" && a.phase !== "failed") ||
        a.updatedAt.getTime() < since.getTime() ||
        !(a.error ?? "").startsWith("host_not_routed:")
      )
        continue;
      const confirmed = this.attempts.some(
        (s) =>
          s.releaseId === a.releaseId &&
          SERVED_ATTEMPT_PHASES.includes(s.phase) &&
          s.provider !== undefined &&
          s.provider !== a.provider
      );
      if (!confirmed) continue;
      const cur = by.get(a.provider);
      if (cur && cur.lastStruckAt > a.updatedAt) continue;
      by.set(a.provider, {
        lastStruckAt: a.updatedAt,
        confirmingReleaseId: a.releaseId,
      });
    }
    return [...by]
      .map(([provider, v]) => ({ provider, ...v }))
      .sort((x, y) => y.lastStruckAt.getTime() - x.lastStruckAt.getTime())
      .slice(0, limit);
  }
  async insertAttempt(
    releaseId: string,
    makeKey: (attempt: number) => string,
    init: {
      readonly transport?: SubstrateTransport;
      readonly exclusive?: boolean;
    } = {}
  ): Promise<AttemptRow> {
    const release = this.releases.get(releaseId);
    if (!release) throw new Error("release missing");
    if (release.admissionRefusal) throw new Error("release admission refused");
    const isExclusive = init.exclusive ?? release.spec.exclusive;
    const n =
      Math.max(
        0,
        ...this.attempts
          .filter((a) => a.releaseId === releaseId)
          .map((a) => a.attempt)
      ) + 1;
    let exclusiveEpoch: number | undefined;
    if (isExclusive) {
      const workloadEpochs = this.attempts
        .filter((a) => {
          const r = this.releases.get(a.releaseId);
          return (
            r &&
            r.nodeId === release.nodeId &&
            r.env === release.env &&
            r.workload === release.workload &&
            a.exclusiveEpoch !== undefined
          );
        })
        .map((a) => a.exclusiveEpoch as number);
      exclusiveEpoch = Math.max(0, ...workloadEpochs) + 1;
    }
    const cogniKey = makeKey(n);
    if (this.attempts.some((a) => a.cogniKey === cogniKey))
      throw new Error(`duplicate cogni_key ${cogniKey}`);
    const now = new Date(this.clock.now());
    const row: AttemptRow = {
      id: `00000000-0000-4000-8000-${String(this.attempts.length + 1).padStart(12, "0")}`,
      releaseId,
      attempt: n,
      cogniKey,
      externalName: undefined,
      provider: undefined,
      endpoints: [],
      phase: "planned",
      error: undefined,
      unhealthySince: undefined,
      createdAt: now,
      leasedAt: undefined,
      updatedAt: now,
      steps: [],
      ...(init.transport ? { transport: init.transport } : {}),
      ...(exclusiveEpoch !== undefined ? { exclusiveEpoch } : {}),
    };
    this.attempts.push(row);
    return row;
  }
  readonly selections = new Map<string, SelectionRow>();
  /** Fail the next N selection writes with a store error (task.5539). */
  failSelectWrites = 0;
  /** Every `selectAttempt` call, including failed ones. */
  selectCalls = 0;
  async selectAttempt(
    key: WorkloadKey,
    attemptId: string | null,
    clockMs: number
  ): Promise<{ row: SelectionRow; changed: boolean }> {
    this.selectCalls++;
    if (this.failSelectWrites > 0) {
      this.failSelectWrites--;
      throw new Error("selection store down");
    }
    const k = keyString(key);
    const cur = this.selections.get(k);
    if (cur && cur.selectedAttemptId === attemptId)
      return { row: cur, changed: false };
    const row: SelectionRow = {
      nodeId: key.nodeId,
      env: key.env,
      workload: key.workload,
      selectedAttemptId: attemptId,
      seq: cur ? Math.max(cur.seq + 1, clockMs) : clockMs,
      updatedAt: new Date(this.clock.now()),
    };
    this.selections.set(k, row);
    return { row, changed: true };
  }
  async getSelection(key: WorkloadKey): Promise<SelectionRow | undefined> {
    return this.selections.get(keyString(key));
  }
  /** Fail timeline writes, including the required qualification receipt. */
  failStepAppends = false;
  async appendAttemptStep(attemptId: string, step: AttemptStep): Promise<void> {
    if (this.failStepAppends) throw new Error("step store down");
    const i = this.attempts.findIndex((a) => a.id === attemptId);
    const cur = this.attempts[i];
    if (!cur) throw new Error(`no attempt ${attemptId}`);
    this.attempts[i] = {
      ...cur,
      steps: [...cur.steps, step].slice(-MAX_ATTEMPT_STEPS),
    };
  }
  async updateAttempt(id: string, patch: AttemptPatch): Promise<AttemptRow> {
    const i = this.attempts.findIndex((a) => a.id === id);
    const cur = this.attempts[i];
    if (!cur) throw new Error(`no attempt ${id}`);
    const next: AttemptRow = {
      ...cur,
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.externalName !== undefined
        ? { externalName: patch.externalName }
        : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.endpoints !== undefined ? { endpoints: patch.endpoints } : {}),
      ...(patch.error !== undefined ? { error: patch.error ?? undefined } : {}),
      ...(patch.unhealthySince !== undefined
        ? { unhealthySince: patch.unhealthySince ?? undefined }
        : {}),
      ...(patch.leasedAt !== undefined ? { leasedAt: patch.leasedAt } : {}),
      ...(patch.activatedAt !== undefined && cur.activatedAt === undefined
        ? { activatedAt: patch.activatedAt }
        : {}),
      ...(patch.parkedAt !== undefined && cur.parkedAt === undefined
        ? { parkedAt: patch.parkedAt }
        : {}),
      ...(patch.mesh !== undefined ? { mesh: patch.mesh } : {}),
      updatedAt:
        patch.phase !== undefined ? new Date(this.clock.now()) : cur.updatedAt,
    };
    this.attempts[i] = next;
    return next;
  }
}

export class MemorySecrets implements SecretsPort {
  readonly created: string[] = [];
  private readonly values = new Map<string, string>();
  async getStatePassword(key: WorkloadKey): Promise<string | undefined> {
    return this.values.get(keyString(key));
  }
  async ensureStatePassword(key: WorkloadKey): Promise<string> {
    const k = keyString(key);
    let v = this.values.get(k);
    if (!v) {
      v = `pw-${this.values.size + 1}-s3cr3t/with+chars`;
      this.values.set(k, v);
      this.created.push(k);
    }
    return v;
  }
}

interface FakeLease {
  dseq: string;
  cogniKey: string;
  provider: string;
  state: "active" | "closed";
  endpoints: string[];
  env: Record<string, string>;
  /** Override the sha the lease serves (default: its RELEASE_SHA env). */
  serveSha?: string;
  notReady?: boolean;
  down?: boolean;
  tlsDown?: boolean;
  /**
   * HTTP status the provider ingress answers for our Host on the n-th host-routed probe (1-based)
   * INSTEAD of serving the app (404 = the provider does not route the custom domain). Undefined serves.
   */
  routeStatus?: (probe: number, host: string) => number | undefined;
  routeProbes?: number;
}

export class FakePayer implements PayerPort {
  readonly leases: FakeLease[] = [];
  readonly createRequests: PayerCreateRequest[] = [];
  /** Provider for the n-th create (1-based). */
  providerFor: (n: number) => string = (n) => `provider-${n}`;
  /** Inject a failure for the n-th create call; the lease is NOT created. */
  createFault?:
    | ((n: number, req: PayerCreateRequest) => PayerError | undefined)
    | undefined;
  /** After this create succeeds the response is lost (throws ambiguous) though the lease exists. */
  loseResponseOn?: ((n: number) => boolean) | undefined;
  failDelete = false;
  /** Error code of a lost create response (default: the actuator answered but the outcome is unknown). */
  loseResponseCode: "outcome_unknown" | "network" = "outcome_unknown";
  observeCalls = 0;
  observeThrows = false;
  /** Lets a test mark leases serving broken before the sequencer reaches them. */
  onLease?: ((l: FakeLease) => void) | undefined;
  private calls = 0;
  constructor(readonly events: string[]) {}

  private resource(l: FakeLease): PayerResource {
    return {
      externalName: l.dseq,
      state: l.state,
      endpoints: l.endpoints,
      providerAccount: l.provider,
    };
  }
  byDseq(dseq: string): FakeLease {
    const l = this.leases.find((x) => x.dseq === dseq);
    if (!l) throw new Error(`no lease ${dseq}`);
    return l;
  }
  liveLeases(): FakeLease[] {
    return this.leases.filter((l) => l.state === "active");
  }
  async create(req: PayerCreateRequest): Promise<PayerResource> {
    this.createRequests.push(req);
    const existing = this.leases.find((l) => l.cogniKey === req.cogniKey);
    if (existing) return this.resource(existing);
    const n = ++this.calls;
    const fault = this.createFault?.(n, req);
    if (fault) throw fault;
    const svc = req.spec.services[0];
    if (!svc) throw new Error("spec has no service");
    const provider = this.providerFor(n);
    const dseq = String(1000 + n);
    const hosts = svc.expose?.[0]?.hosts ?? [];
    const lease: FakeLease = {
      dseq,
      cogniKey: req.cogniKey,
      provider,
      state: "active",
      endpoints:
        hosts.length > 0
          ? [`ingress-${dseq}.${provider}.example`, ...hosts]
          : [`tcp://${provider}.example:${31000 + n}`],
      env: { ...(svc.env ?? {}) },
    };
    this.leases.push(lease);
    this.onLease?.(lease);
    this.events.push(`payer.create:${dseq}`);
    if (this.loseResponseOn?.(n))
      throw new PayerError(this.loseResponseCode, "response lost", true);
    return this.resource(lease);
  }
  async observe(req: {
    cogniKey: string;
    externalName?: string;
  }): Promise<{ found: boolean; resource?: PayerResource }> {
    this.observeCalls++;
    if (this.observeThrows)
      throw new PayerError("network", "observe down", false);
    const l = this.leases.find(
      (x) => x.cogniKey === req.cogniKey || x.dseq === req.externalName
    );
    return l ? { found: true, resource: this.resource(l) } : { found: false };
  }
  /** Every delete the sequencer sent, with the destroy flag exactly as it went on the wire. */
  readonly deleteRequests: {
    externalName: string;
    destroyRetainedData?: true | undefined;
  }[] = [];
  /** dseqs of retained storage: like the actuator, a delete without the flag is refused. */
  readonly retained = new Set<string>();
  /** dseqs the actuator refuses even with the flag (an applied database cell, or an old actuator). */
  readonly refuseDestroy = new Set<string>();
  async delete(req: {
    cogniKey: string;
    externalName: string;
    destroyRetainedData?: true | undefined;
  }): Promise<void> {
    this.deleteRequests.push({
      externalName: req.externalName,
      ...(req.destroyRetainedData ? { destroyRetainedData: true } : {}),
    });
    this.events.push(`payer.delete:${req.externalName}`);
    if (this.failDelete)
      throw new PayerError("provider_unavailable", "delete failed", false);
    if (
      this.retained.has(req.externalName) &&
      (!req.destroyRetainedData || this.refuseDestroy.has(req.externalName))
    )
      throw new PayerError(
        "invalid_request",
        "retained storage requires audited retirement; ordinary delete is refused",
        false
      );
    this.byDseq(req.externalName).state = "closed";
  }
}

export class FakeChain implements ChainTruthPort {
  readonly override = new Map<
    string,
    "active" | "closed" | "insufficient_funds" | "unknown"
  >();
  constructor(private readonly payer: FakePayer) {}
  async deploymentState(
    externalName: string,
    _options?: ChainTruthReadOptions
  ): Promise<"active" | "closed" | "insufficient_funds" | "unknown"> {
    return (
      this.override.get(externalName) ??
      (this.payer.byDseq(externalName).state === "closed" ? "closed" : "active")
    );
  }
}

export class FakeDns implements DnsRecordsPort {
  zoneName = "cognidao.org";
  zoneUnavailable = false;
  identityReads = 0;
  async assertZoneIdentity(zoneName: string): Promise<void> {
    this.identityReads++;
    this.events.push("dns.zone_identity");
    if (this.zoneUnavailable)
      throw new DnsZoneIdentityError("zone_identity_unavailable");
    if (zoneName !== this.zoneName)
      throw new DnsZoneIdentityError("zone_identity_mismatch");
  }
  readonly records = new Map<string, DnsRecord>();
  readonly ops: string[] = [];
  /** Tamper with the next readback (simulates Cloudflare disagreeing with the write). */
  corruptReadback = false;
  private seq = 0;
  constructor(private readonly events: string[]) {}
  seed(rec: Omit<DnsRecord, "id">): DnsRecord {
    const r = { ...rec, id: `rec-${++this.seq}` };
    this.records.set(r.id, r);
    return r;
  }
  async findByName(name: string): Promise<readonly DnsRecord[]> {
    return [...this.records.values()].filter((r) => r.name === name);
  }
  async create(input: DnsRecordInput | DnsOnlyRecordInput): Promise<DnsRecord> {
    this.ops.push(`create:${input.name}->${input.content}`);
    this.events.push("dns.create");
    return this.seed({ ...input });
  }
  async update(
    id: string,
    input: DnsRecordInput | DnsOnlyRecordInput
  ): Promise<DnsRecord> {
    this.ops.push(`update:${input.name}->${input.content}`);
    this.events.push("dns.update");
    const r = { ...input, id };
    this.records.set(id, r);
    return r;
  }
  async read(id: string): Promise<DnsRecord> {
    const r = this.records.get(id);
    if (!r) throw new Error(`no record ${id}`);
    if (this.corruptReadback) return { ...r, proxied: false };
    return r;
  }
}

export class FakeProbe implements ProbePort {
  qualification?: NonNullable<ProbePort["qualification"]>;
  /** public reads served by the CURRENT edge target; the first N after a move still hit the old one. */
  publicStaleReads = 0;
  private readonly staleLeftByHost = new Map<string, number>();
  private readonly lastTargetByHost = new Map<string, string>();
  readonly publicReads: string[] = [];
  constructor(
    private readonly payer: FakePayer,
    private readonly dns: FakeDns,
    private readonly events: string[]
  ) {}

  private leaseByIngress(ingress: string): FakeLease | undefined {
    return this.payer.leases.find((l) => l.endpoints.includes(ingress));
  }
  private serve(l: FakeLease | undefined, path: string): HttpResult {
    if (!l || l.state === "closed" || l.down)
      return { status: 0, body: "", ms: 1, error: "ECONNREFUSED" };
    if (path.startsWith("/readyz"))
      return l.notReady
        ? { status: 503, body: '{"status":"no"}', ms: 1 }
        : { status: 200, body: '{"status":"ok"}', ms: 1 };
    const sha = l.serveSha ?? l.env.RELEASE_SHA ?? "none";
    return { status: 200, body: JSON.stringify({ buildSha: sha }), ms: 1 };
  }
  async hostRouted(
    ingressHost: string,
    host: string,
    path: string
  ): Promise<HttpResult> {
    const l = this.leaseByIngress(ingressHost);
    if (l?.routeStatus && l.state !== "closed") {
      l.routeProbes = (l.routeProbes ?? 0) + 1;
      const status = l.routeStatus(l.routeProbes, host);
      if (status !== undefined) return { status, body: "", ms: 1 };
    }
    return this.serve(l, path);
  }
  async publicRead(host: string, path: string): Promise<HttpResult> {
    const rec = [...this.dns.records.values()].find((r) => r.name === host);
    if (!rec)
      return {
        status: 0,
        body: "",
        ms: 1,
        error: "authoritative: no A record yet",
      };
    if (rec.content !== this.lastTargetByHost.get(host)) {
      this.lastTargetByHost.set(host, rec.content);
      this.staleLeftByHost.set(host, this.publicStaleReads);
    }
    let target = rec.content;
    const staleLeft = this.staleLeftByHost.get(host) ?? 0;
    if (staleLeft > 0) {
      this.staleLeftByHost.set(host, staleLeft - 1);
      target = this.stale ?? rec.content;
    }
    const r = this.serve(this.leaseByIngress(target), path);
    this.publicReads.push(`${target}:${r.status}`);
    this.events.push("public.read");
    return r;
  }
  /** The target served while an edge move has not converged. */
  stale: string | undefined;
  async tcpTls(host: string, port: number): Promise<boolean> {
    const l = this.payer.leases.find((x) =>
      x.endpoints.includes(`tcp://${host}:${port}`)
    );
    return !!l && l.state === "active" && !l.tlsDown;
  }
}

export function canaryDb(
  overrides: Partial<NodeWorkloadSpec> = {}
): NodeWorkloadSpec {
  return {
    name: "canary-db",
    kind: "state",
    image: `postgres:16@${DIGEST}`,
    command: ["bash", "-c", "echo db"],
    port: SUBSTRATE_PORTS.postgres,
    expose: { tcp: { global: true } },
    cpu: 0.5,
    memoryMi: 512,
    storageMi: 512,
    persistent: { sizeMi: 2048, mountPath: "/var/lib/postgresql/data" },
    env: { PGDATA: "/var/lib/postgresql/data/pgdata" },
    bindings: [],
    exclusive: false,
    ...overrides,
  } as NodeWorkloadSpec;
}

export function canaryApp(
  overrides: Partial<NodeWorkloadSpec> = {}
): NodeWorkloadSpec {
  return {
    name: "canary",
    kind: "app",
    image: `postgres:16-alpine@${DIGEST}`,
    command: ["sh", "-c", "echo app"],
    port: 8080,
    expose: { http: { host: PUBLIC_HOST } },
    cpu: 0.25,
    memoryMi: 256,
    storageMi: 256,
    env: {},
    bindings: [{ env: "DATABASE_URL", workload: "canary-db" }],
    exclusive: false,
    health: { version: "/version", ready: "/readyz" },
    ...overrides,
  } as NodeWorkloadSpec;
}
