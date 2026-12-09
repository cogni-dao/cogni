// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/compute/akash-tx/akash-tx-actuator`
 * Purpose: The Akash transaction actuator — the irreducible, Cogni-specific boundary where a
 *   logical workload becomes a PAID Akash lease. Owns wallet-global serialization, the durable
 *   pre-transaction receipt, post-response-loss recovery, and the typed workload contract.
 *   Extracted from the ComputeWorkload controller so Crossplane can own everything generic
 *   (task.5095, story.5016 R2.2).
 * Scope: Four bounded logical operations (observe/create/update/delete) over one Console
 *   client + one durable ledger. Does NOT watch, poll to convergence, retry, back off, hold
 *   finalizers, elect a leader, or reconcile — every one of those is Crossplane's job and
 *   their absence here is the point.
 * Invariants:
 *   - ONE_ATTEMPT_PER_CALL: each method performs at most one provider transaction. A caller
 *     that wants a second attempt makes a second call.
 *   - RECEIPT_BEFORE_TRANSACTION: the pre-POST cursor is durable before any Console POST, so a
 *     lost response leaves recoverable evidence rather than an orphan paid lease.
 *   - COST_NEVER_DECIDES_OBSERVE: native discovery/handle observations survive accounting faults;
 *     recovered ownership is durable first. Pre-mutation accounting remains authoritative.
 *   - IDENTITY_BEFORE_TRANSACTION: the SAME receipt binds {nodeId, environment, composite
 *     uid/generation, cogniKey}, and it is bound by the claiming INSERT — before the allocation
 *     cursor is even read, let alone posted. Identity arrives EXPLICITLY on the wire from the
 *     Composition; this actuator never parses it out of the key, the slug, or the credential
 *     (task.5103). A key whose receipt binds a different node is refused, never re-bound:
 *     mis-attributed spend is unrecoverable in a way a retry is not.
 *   - WALLET_SINGLE_WRITER: the ledger slot is held for exactly the unrecoverable window
 *     (cursor read → allocated handle durable) and is ACCOUNT-wide, never per-workload — the
 *     scope is `akash-console:<account id>` since bug.5187, so one Console account is one slot
 *     however many environments this writer mints for. The account's sole writer is this
 *     actuator; its legacy controller is absent and Console/manual writes are forbidden.
 *     candidate-a holds the managed test account and production a dedicated one; preview hosts
 *     no writer (https://cognidao.org/knowledge/operator-pipeline-contract Axiom 26).
 *   - FAIL_CLOSED_BUT_RECOVERABLE: an allocation that cannot be resolved to exactly one LIVE
 *     lease raises allocation_ambiguous and is NEVER healed by a fresh create. An allocation
 *     PROVEN not to be billing — no live deployment beyond its baseline, or a create that
 *     closed its own deployment and re-read the closure — settles its own receipt
 *     (`allocation_rolled_back`), releases the wallet slot, and is retryable under the SAME
 *     key. bug.5192: collapsing those two cases into one un-exitable refusal turned a single
 *     crashed create into a 33h account-wide create outage. Fail-closed means "never spend
 *     blind"; it must not mean "never recover".
 *   - CLOSE_VERIFY_THEN_CLEAR: a receipt is only ever settled against positive evidence — no
 *     cursor (durably pre-transaction), a Console read-back showing `closed`, or a wallet scan
 *     showing nothing live beyond the baseline. Never on a timer (bug.5189).
 *   - MIGRATION_IS_NOT_A_PAYMENT_PRECONDITION: NO mutating call states, proves, or can be
 *     refused by a migration. bug.5140 made a completed per-digest DB migration a precondition
 *     of every paid transaction; task.5135 severed that. Node toks5 is the proof it was wrong:
 *     a valid XR in `cogni-production` with a valid image digest whose migration never ran, so
 *     this actuator was NEVER CALLED, `akash-lease` reported "not yet ready" 1044 times, and
 *     the node never existed in any environment — silent, unbounded, no alarm. The migration is
 *     now a RELEASE step attached to `observe` (unpaid, no wallet slot, no Console POST), and
 *     its phase is REPORTED on the observation. A workload whose schema is bad or missing
 *     therefore gets its lease and fails READINESS against the composite's boot SLO — loud and
 *     bounded — which is what bug.5116 actually needed. The paid path consequently needs no
 *     database-adjacent capability at all.
 *   - IDENTICAL_SDL_IS_A_NO_OP (bug.5238): `update` PUTs the SDL only when it hashes differently
 *     from the last one applied (persisted on the receipt). A PUT is idempotent for the
 *     escrow/handle but re-triggers a provider redeploy every time, so re-PUTting a byte-
 *     identical SDL thrashes a not-yet-serving node; the gate skips only that case and any real
 *     spec change still applies + records the new hash.
 *   - REFUSAL_IS_OBSERVABLE: every refusal emits a structured log line before it throws
 *     (bug.5115: a wallet block that only reached CR status was invisible for hours). The same
 *     rule now covers what observe ANSWERS, not only what it refuses: every observe states the
 *     migration verdict its response carries (`akash_tx_observe_migration_verdict`), because
 *     that one enum is what the composite reads to decide `MigrationFailed`, and nothing else
 *     in this process logs the RESPONSE (bug.5416). And every observe states what the COMPOSITE
 *     decided (`akash_tx_observe_composite_verdict`) when the composition sends it: a
 *     Composition cannot log, so this process is its only telemetry terminal (bug.5416).
 *   - POOLS_PIN_OR_FIT (story.5176, bug.5669): chosen by the pools' SOURCE, never by their values. A
 *     production app release on an audited cell whose spec lacks `poolsDeclaredByNode` keeps the
 *     admitted pool-equality pin exactly as before; one that carries it (node-declared pools) must
 *     always fit the custody role caps for two pods (`requireDeclaredPoolsFit`), else
 *     `db_pools_exceed_budget`. The exact-build freeze lift stays keyed on the admitted pools.
 * Side-effects: IO (Akash Console transactions via the injected client; durable allocation and
 *   receipt-linked cost writes; one bounded serving probe per observe when asked)
 * Links: @ports/akash-tx.port, adapters/server/compute/akash-compute.adapter (SDL + provider
 *   screening stay there), adapters/server/compute/akash-tx-allocation-ledger.adapter,
 *   ./akash-tx-wallet, ./akash-tx-http, task.5095, bug.5416
 * @internal
 */

import { X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";

import type { ProvisionOutput, ProvisionSpec } from "@cogni/ai-tools";

import {
  type AkashAllocationProbe,
  type AkashTxActuatorPort,
  type AkashTxAllocationLedgerPort,
  type AkashTxAllocationPolicy,
  type AkashTxAllocationRecord,
  type AkashTxCompositeVerdict,
  type AkashTxConsolePort,
  type AkashTxCreateResult,
  type AkashTxDatabaseCellRecoveryInput,
  AkashTxError,
  type AkashTxErrorCode,
  type AkashTxLeaseLogSource,
  type AkashTxLeaseLogSources,
  type AkashTxMigrationPhase,
  type AkashTxMigrationPort,
  type AkashTxMigrationStep,
  type AkashTxObservation,
  type AkashTxProviderOutcomesPort,
  type AkashTxResource,
  type AkashTxStaleAllocation,
  type AkashTxSweepReport,
  type AkashTxWorkloadIdentity,
  type ComputeCostEvidencePort,
  type ComputeCostStorePort,
  type NodeMigrationReportStorePort,
} from "@/ports";
import type { DatabaseCellAppliedCustody } from "@/types/database-cell";
import { runMigrationStep } from "./akash-tx-migration-step";
import {
  DatabaseCellRecoveryProfileSchema,
  databaseCellRecoveryIntent,
} from "./database-cell-recovery";

/** Structural pino subset. Fields first, stable marker second. */
export interface AkashTxLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

/**
 * Single bounded serving proof (exact source SHA + fixed `/readyz`). Never loops. When
 * `publicHost` is present the proof must ALSO hold through the provider's host-routed path —
 * `serving: true` for a hostnamed workload means the PUBLIC hostname answers with the exact
 * SHA, not merely the bare lease ingress (bug.5237: a stale deployment owning the hostname
 * made the bare-ingress proof a lie).
 */
export type AkashTxServingProbe = (input: {
  endpoints: readonly string[];
  expectedSourceSha: string;
  publicHost?: string;
}) => Promise<boolean>;

export interface AkashTxActuatorDeps {
  readonly console: AkashTxConsolePort;
  readonly ledger: AkashTxAllocationLedgerPort;
  readonly log: AkashTxLogger;
  /** Omitted → observe never reports `serving` and never touches the workload's ingress. */
  readonly probe?: AkashTxServingProbe;
  /**
   * The per-digest migration runner for the RELEASE step on `observe`. Omitted → an observe
   * that asks for a migration reports `phase: "unavailable"`. It does NOT refuse anything:
   * this seam can no longer stop a lease from being created (task.5135).
   */
  readonly migration?: AkashTxMigrationPort;
  /**
   * Where a successful migration's RECEIPT is stored as operator-held deployment metadata
   * (`node_migration_reports`). Omitted → receipts are not collected and the node's schema
   * readout honestly says "never reported". Never a credential on a node database.
   */
  readonly migrationReports?: NodeMigrationReportStorePort;
  /** Paired, receipt-linked cost seams. Production wiring supplies both or startup fails. */
  readonly costEvidence: ComputeCostEvidencePort;
  readonly costStore: ComputeCostStorePort;
  /** Pinned raw Akash deployment/escrow owner; not a Cogni user/DAO/payer identity. */
  readonly providerConsumerAccountId: string;
  /**
   * Provider strike/boot-outcome writer (task.5153). Omitted → screening still reads
   * whatever history exists, but recovery attempts record nothing (test/degraded mode).
   */
  readonly outcomes?: AkashTxProviderOutcomesPort;
  readonly recoveryProfile?: () => Promise<unknown>;
  /** Read current private custody afresh; historical DSN hashes are not release pins. */
  readonly appliedCellCustody?: (
    nodeId: string,
    environment: "production"
  ) => Promise<DatabaseCellAppliedCustody>;
}

const SYSTEM_ROOT_FINGERPRINTS = new Set(
  rootCertificates.map((pem) => new X509Certificate(pem).fingerprint256)
);

function usesSystemTrust(ca: string | undefined): boolean {
  if (!ca) return true;
  const pem = ca.replaceAll("\\n", "\n").trim();
  const certificates = pem.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
  );
  if (
    !certificates ||
    certificates.length > 16 ||
    certificates.join("").replace(/\s/g, "") !== pem.replace(/\s/g, "")
  )
    return false;
  try {
    return certificates.every((certificate) =>
      SYSTEM_ROOT_FINGERPRINTS.has(
        new X509Certificate(certificate).fingerprint256
      )
    );
  } catch {
    return false;
  }
}

const NOOP_LOGGER: AkashTxLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Translate a provider client failure into a stable actuator code WITHOUT importing the
 * adapter (features must not reach into adapters/server). AkashComputeError carries
 * `name` + `code`, both of which are part of its published contract.
 */
export function mapConsoleFailure(
  error: unknown,
  opts: { mutating: boolean }
): AkashTxError {
  if (error instanceof AkashTxError) return error;
  const named = error as {
    name?: unknown;
    code?: unknown;
    httpStatus?: unknown;
  };
  const message = error instanceof Error ? error.message : "provider failure";
  if (named?.name === "AkashComputeError") {
    const code = String(named.code);
    if (code === "HTTP_ERROR" && named.httpStatus === 404) {
      return new AkashTxError("not_found", message);
    }
    if (code === "AMBIGUOUS_ADOPTION") {
      return new AkashTxError("allocation_ambiguous", message);
    }
    if (code === "TIMEOUT" || code === "NETWORK_ERROR") {
      return new AkashTxError(
        opts.mutating ? "outcome_unknown" : "provider_unavailable",
        message
      );
    }
    // A 4xx is Console REFUSING to process the request, decided before anything was broadcast —
    // the one mutating failure whose outcome is NOT unknown. Calling it `outcome_unknown` made
    // the reconciler retry a deterministic rejection forever: poly's candidate-a lane looped
    // ~1.5x/min for five days on a 422, burning lease spend each pass and flooding the XR watch
    // stream until the circuit opened (bug.5247). 408 and 429 are excluded: those DID reach
    // Console and may still land, so they keep the safe `outcome_unknown` answer.
    if (
      code === "HTTP_ERROR" &&
      typeof named.httpStatus === "number" &&
      named.httpStatus >= 400 &&
      named.httpStatus < 500 &&
      named.httpStatus !== 408 &&
      named.httpStatus !== 429
    ) {
      return new AkashTxError("provider_rejected", message);
    }
    if (code === "NO_BIDS" || code === "NO_ELIGIBLE_BIDS") {
      return new AkashTxError("provider_rejected", message);
    }
    return new AkashTxError(
      opts.mutating ? "outcome_unknown" : "provider_rejected",
      message
    );
  }
  return new AkashTxError(
    opts.mutating ? "outcome_unknown" : "provider_unavailable",
    message
  );
}

/**
 * bug.5569: a Console READ that fails while a lease under this key MAY exist (just allocated,
 * replayed from a settled receipt, or being recovered from a cursor) proves nothing about billing.
 * `mapConsoleFailure(..., {mutating:false})` answers `provider_rejected` / `not_found` for such a
 * failure (a Console 502 included), and on a create that reads as "refused, nothing bills". Those
 * two are rewritten to `outcome_unknown`, so every caller resolves the key instead of abandoning a
 * live lease. Every other code (ledger, ambiguity) is already a "may exist" answer and passes through.
 */
function unknownWhileLeaseMayExist(
  error: unknown,
  context: string
): AkashTxError {
  const mapped = mapConsoleFailure(error, { mutating: false });
  return mapped.code === "provider_rejected" || mapped.code === "not_found"
    ? new AkashTxError("outcome_unknown", `${context}: ${mapped.message}`)
    : mapped;
}

/**
 * The single `failure_code` written by every rollback path. One string so a settled-by-recovery
 * receipt is one grep away from the incident that produced it, in logs and in Postgres alike.
 */
const ROLLED_BACK_FAILURE_CODE = "allocation_rolled_back";

/** The `failure_code` of a receipt settled because the Console account could not fund the deployment (bug.5685). */
const ACCOUNT_UNFUNDED_FAILURE_CODE = "account_unfunded";

/**
 * ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): true ONLY for a Console HTTP 402 whose structured,
 * allowlisted `providerCode` names a funding refusal. Read structurally (features must not import the
 * adapter) and never from the message text. The CALLER also requires that no deployment was opened,
 * so a 402 at the lease POST can never take this path.
 */
function isAccountUnfunded(error: unknown): boolean {
  const named = error as {
    name?: unknown;
    code?: unknown;
    httpStatus?: unknown;
    providerCode?: unknown;
  };
  return (
    named?.name === "AkashComputeError" &&
    named.code === "HTTP_ERROR" &&
    named.httpStatus === 402 &&
    (named.providerCode === "insufficient_balance" ||
      named.providerCode === "payment_required")
  );
}

/**
 * TTL for the logs-scoped provider JWT one `leaseLogSources` call returns. Long enough to
 * cover a full pump poll cycle with margin, short enough that a leaked token dies in minutes.
 */
const LEASE_LOG_TOKEN_TTL_SECONDS = 300;

/**
 * Lease-log bounds (task.5420). The cap is on SOURCES returned (64, the wire contract max),
 * never on receipts read: dead receipts (refused creates, closed leases) sit in the live set
 * until a sweep settles them, so a receipt cap of 32 filled with dead rows and starved every
 * newer lease. The receipt read is wide and newest-first; the source cap bounds the answer.
 */
const LEASE_LOG_RECEIPT_SCAN_LIMIT = 500;
const LEASE_LOG_SOURCE_MAX = 64;
/** Bound on the per-process "already logged as closed" set; cleared when full. */
const LEASE_LOG_CLOSED_MEMO_MAX = 1_000;

/**
 * The dseq a failed create is PROVEN to have closed, if the client proved it.
 *
 * Read structurally rather than by importing AkashComputeError, because features must not
 * reach into adapters/server. Absent is always the safe answer: it leaves the receipt held for
 * the sweeper instead of clearing a slot over a lease that might still be billing.
 */
function rolledBackDseqOf(error: unknown): string | undefined {
  const named = error as { name?: unknown; rolledBackDseq?: unknown };
  if (named?.name !== "AkashComputeError") return undefined;
  return typeof named.rolledBackDseq === "string" && named.rolledBackDseq !== ""
    ? named.rolledBackDseq
    : undefined;
}

/** Flat, stable log fields for a receipt binding. Every identity log line uses exactly these. */
function identityFields(
  identity: AkashTxWorkloadIdentity,
  environment: string
): Record<string, unknown> {
  return {
    nodeId: identity.nodeId,
    environment,
    compositeUid: identity.compositeUid,
    compositeGeneration: identity.compositeGeneration,
  };
}

/**
 * Split a cogniKey into its generation base and bounded-recovery ordinal (task.5153).
 * `xcw:<ns>:<node>:<gen>` → ordinal 0; `…:recover:<n>` → ordinal n off the same base.
 */
function parseRecoveryKey(cogniKey: string): {
  baseKey: string;
  ordinal: number;
} {
  const match = /^(.+):recover:(\d+)$/.exec(cogniKey);
  if (!match) return { baseKey: cogniKey, ordinal: 0 };
  return { baseKey: match[1] as string, ordinal: Number(match[2]) };
}

/** True when a receipt already binds a DIFFERENT consumer than the one now asking to spend. */
function identityDiffers(
  record: AkashTxAllocationRecord,
  identity: AkashTxWorkloadIdentity,
  environment: string
): boolean {
  return (
    record.identity.nodeId !== identity.nodeId ||
    record.environment !== environment ||
    record.identity.compositeUid !== identity.compositeUid
  );
}

function resourceFrom(
  output: ProvisionOutput,
  providerAccount?: string
): AkashTxResource {
  return {
    externalName: output.leaseId,
    state: output.state,
    endpoints: [...output.endpoints],
    ...(providerAccount ? { providerAccount } : {}),
  };
}

/** Stable, non-secret classification for arbitrary provider/store failures. */
function costFailureType(error: unknown): string {
  const name = (error as { name?: unknown })?.name;
  if (name === "ComputeCostInvariantError") return "cost_invariant";
  if (name === "AkashComputeError") return "provider_evidence_error";
  if (error instanceof AkashTxError) return "actuator_cost_unavailable";
  return error instanceof Error ? "cost_dependency_error" : "unknown";
}

/**
 * The actuator. Construct one per process; it holds no timers, no queues, and no state
 * beyond its injected seams.
 */
export class AkashTxActuator implements AkashTxActuatorPort {
  private readonly console: AkashTxConsolePort;
  private readonly ledger: AkashTxAllocationLedgerPort;
  private readonly log: AkashTxLogger;
  private readonly probe?: AkashTxServingProbe;
  private readonly migration?: AkashTxMigrationPort;
  private readonly migrationReports?: NodeMigrationReportStorePort;
  private readonly costEvidence: ComputeCostEvidencePort;
  private readonly costStore: ComputeCostStorePort;
  private readonly providerConsumerAccountId: string;
  private readonly outcomes?: AkashTxProviderOutcomesPort;
  private readonly recoveryProfile?: () => Promise<unknown>;
  private readonly appliedCellCustody?: AkashTxActuatorDeps["appliedCellCustody"];
  /**
   * Per-process load-shed for boot_ok writes on every observe tick — correctness comes
   * from the DB's unique (lease_id, outcome), never from this cache (task.5153).
   */
  private readonly bootOkRecorded = new Set<string>();
  /**
   * Per-process log dedupe for `akash_tx_lease_log_source_closed`: a dead receipt is read on
   * every pump poll until a sweep settles it, so it is named once, not once per poll.
   */
  private readonly closedLeaseLogSources = new Set<string>();

  constructor(deps: AkashTxActuatorDeps) {
    this.console = deps.console;
    this.ledger = deps.ledger;
    this.log = deps.log ?? NOOP_LOGGER;
    if (deps.probe) this.probe = deps.probe;
    if (deps.migration) this.migration = deps.migration;
    if (deps.migrationReports) this.migrationReports = deps.migrationReports;
    this.costEvidence = deps.costEvidence;
    this.costStore = deps.costStore;
    this.providerConsumerAccountId = deps.providerConsumerAccountId;
    if (deps.outcomes) this.outcomes = deps.outcomes;
    if (deps.recoveryProfile) this.recoveryProfile = deps.recoveryProfile;
    if (deps.appliedCellCustody)
      this.appliedCellCustody = deps.appliedCellCustody;
  }

  async observe(input: {
    cogniKey: string;
    externalName?: string;
    expectedSourceSha?: string;
    publicHost?: string;
    migration?: AkashTxMigrationStep;
    workload?: string;
    environment?: string;
    composite?: AkashTxCompositeVerdict;
  }): Promise<AkashTxObservation> {
    // THE VERDICT THE COMPOSITE ALREADY REACHED, stated before anything else can throw
    // (bug.5416). Ordered ahead of the release step on purpose: this reports the PREVIOUS
    // tick's decision, so it owes nothing to this tick's work and must survive a refusal.
    this.logCompositeVerdict(input);
    // An applied cell validates its admitted runtime boundary before its migration Job.
    // Once that identity guard passes, migration status never vetoes lease creation:
    // releaseMigration reports its result without throwing, including before a lease exists
    // (task.5135). A failed migration gates readiness rather than becoming a paid-lease gate.
    if (input.migration && input.environment === "production" && input.workload)
      await this.requireQualifiedCellRelease({
        cogniKey: input.cogniKey,
        environment: input.environment,
        workload: input.workload,
        requestedShas: input.expectedSourceSha ? [input.expectedSourceSha] : [],
      });
    const migration = await this.releaseMigration(input);
    // THE VERDICT THE COMPOSITE WILL READ, stated once per observe (bug.5416). Everything
    // upstream of this line logs how the step WENT; only this line logs what the RESPONSE
    // carries, which is the single value `composition.yaml` turns into `MigrationFailed`.
    this.logMigrationVerdict(input, migration);
    const withMigration = (
      observation: AkashTxObservation
    ): AkashTxObservation =>
      migration
        ? { ...observation, migration: { phase: migration } }
        : observation;

    if (input.externalName) {
      const record = await this.requireStoredHandle(
        input.cogniKey,
        input.externalName,
        "observe"
      );
      const resource = await this.describe(
        input.externalName,
        record.providerAccount,
        record
      );
      return withMigration(
        await this.withServing(
          { found: true, resource },
          input.expectedSourceSha,
          input.publicHost
        )
      );
    }
    const record = await this.readLedger(input.cogniKey);
    if (!record) return withMigration({ found: false });
    if (record.externalName) {
      const resource = await this.describe(
        record.externalName,
        record.providerAccount,
        record
      );
      return withMigration(
        await this.withServing(
          { found: true, resource },
          input.expectedSourceSha,
          input.publicHost
        )
      );
    }
    if (record.state === "preparing" && record.allocationCursor) {
      // A durable receipt with no handle: the Console POST may have been paid for and its
      // response lost. Resolving it is the whole reason this service exists.
      const resource = await this.resolveUncertain(
        input.cogniKey,
        record.allocationCursor
      );
      // Null = the receipt was PROVEN not to be billing and has just settled itself.
      // Observe reports what is true — nothing exists — so the caller proceeds to create
      // rather than reading a 409 forever (bug.5192).
      if (!resource) return withMigration({ found: false });
      return withMigration(
        await this.withServing(
          { found: true, resource, recovered: true },
          input.expectedSourceSha,
          input.publicHost
        )
      );
    }
    // preparing with no cursor: the cursor is durable BEFORE the POST, so its absence
    // proves no transaction was started. Safe to create.
    return withMigration({ found: false });
  }

  async create(input: {
    cogniKey: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    spec: ProvisionSpec;
    excludeProviders?: readonly string[];
    allowProviders?: readonly string[];
  }): Promise<AkashTxCreateResult> {
    // task.5405: a caller allowlist that can never be satisfied is refused BEFORE the wallet slot is
    // claimed or any escrow opens, with the reason (never a silent widen to the configured set).
    if (input.allowProviders && input.allowProviders.length > 0) {
      const refusal = this.console.providerPinRefusal?.(
        new Set(input.allowProviders)
      );
      if (refusal) {
        this.log.warn(
          {
            cogniKey: input.cogniKey,
            allowedCount: input.allowProviders.length,
          },
          "akash_tx_caller_provider_allowlist_refused"
        );
        // Refused before the wallet slot is claimed: nothing exists to bill (bug.5569).
        throw new AkashTxError("provider_rejected", refusal, undefined, true);
      }
    }
    await this.requireQualifiedCellRelease({
      cogniKey: input.cogniKey,
      environment: input.environment,
      nodeId: input.identity.nodeId,
      workload: input.spec.name,
      requestedShas: input.spec.services.flatMap((service) =>
        service.env?.COGNI_REPO_SHA === undefined
          ? []
          : [service.env.COGNI_REPO_SHA]
      ),
      spec: input.spec,
    });
    return this.allocate(input);
  }

  /** References only: applied source identity admits capacity, never an app release. */
  async createDatabaseCellRecovery(
    input: AkashTxDatabaseCellRecoveryInput
  ): Promise<AkashTxCreateResult> {
    const parsed = DatabaseCellRecoveryProfileSchema.safeParse(
      await this.recoveryProfile?.()
    );
    if (
      !parsed.success ||
      !parsed.data.enabled ||
      parsed.data.funding_status !== "qualified"
    ) {
      const reasonCode = !parsed.success
        ? "profile_unavailable"
        : !parsed.data.enabled
          ? "profile_disabled"
          : "funding_unqualified";
      this.log.warn(
        {
          cogniKey: input.cogniKey,
          nodeId: input.identity.nodeId,
          environment: input.environment,
          profileId: "pg15-cold-capacity-v1",
          reasonCode,
        },
        "akash_tx_database_cell_recovery_refused"
      );
      throw new AkashTxError(
        "invalid_request",
        "cold recovery profile unavailable, disabled or funding unqualified"
      );
    }
    const source = await this.readLedger(input.recovery.sourceCogniKey);
    const bindings =
      source?.appliedDatabaseCellBinding?.filter(
        ({ binding }) =>
          binding.phase === "applied" &&
          binding.nodeId === input.identity.nodeId &&
          binding.nodeSlug === input.nodeSlug &&
          binding.environment === input.environment &&
          binding.receiptId === source.receiptId &&
          binding.cogniKey === source.cogniKey &&
          source.providerAccount !== undefined &&
          binding.providerAccount === source.providerAccount &&
          binding.dseq === input.recovery.sourceExternalName &&
          binding.systemIdentifier === input.recovery.sourceSystemIdentifier
      ) ?? [];
    if (
      !source ||
      source.state !== "allocated" ||
      source.retentionPolicy !== "retain" ||
      source.identity.nodeId !== input.identity.nodeId ||
      source.environment !== input.environment ||
      source.externalName !== input.recovery.sourceExternalName ||
      bindings.length !== 1 ||
      input.cogniKey === source.cogniKey ||
      input.recovery.profileId !== "pg15-cold-capacity-v1"
    )
      throw new AkashTxError(
        "identity_conflict",
        "recovery source lacks one owned retained applied binding"
      );
    const intent = databaseCellRecoveryIntent(input, source, parsed.data);
    if (input.cogniKey !== intent.key)
      throw new AkashTxError(
        "identity_conflict",
        "recovery key differs from immutable source and policy"
      );
    return this.allocate({
      ...input,
      spec: intent.spec,
      allocationPolicy: intent.policy,
      recoveryFamilyPrefix: intent.familyPrefix,
    });
  }

  private async allocate(input: {
    cogniKey: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    spec: ProvisionSpec;
    allocationPolicy?: AkashTxAllocationPolicy;
    recoveryFamilyPrefix?: string;
    /** Caller-supplied exclusions (task.5400). UNIONED with the ledger-derived tried set. */
    excludeProviders?: readonly string[];
    /** Caller-supplied allowlist (task.5405). INTERSECTED with the configured one by the console client. */
    allowProviders?: readonly string[];
  }): Promise<AkashTxCreateResult> {
    // The claim IS the receipt, and it is the FIRST mutation this method does: its INSERT carries
    // {nodeId, environment, compositeUid, compositeGeneration, cogniKey}. Everything below this
    // line — the cursor read and the paid POST — happens strictly after that row is durable.
    // No provider mutation precedes it; the migration gate that used to sit here was severed by
    // task.5135, and RECEIPT_BEFORE_TRANSACTION is stronger for it.
    const claim = await this.claim(input);

    if (claim.state === "blocked") {
      // bug.5115: this refusal used to exist only in CR status, which made a fleet-wide
      // wallet deadlock invisible. It is a log line first, a response second.
      this.log.warn(
        {
          cogniKey: input.cogniKey,
          ownerCogniKey: claim.ownerCogniKey,
          environment: input.environment,
          workload: input.spec.name,
        },
        "akash_tx_wallet_allocation_blocked"
      );
      throw new AkashTxError(
        "wallet_allocation_blocked",
        "another allocation holds the wallet slot",
        claim.ownerCogniKey
      );
    }

    if (claim.state !== "claimed") {
      // A receipt is custody of WHO consumed. Re-pointing one at another node would make the
      // cost grouping a lie, so a mismatch is terminal rather than something to heal.
      if (identityDiffers(claim.record, input.identity, input.environment)) {
        throw this.identityConflict({
          cogniKey: input.cogniKey,
          operation: "create",
          identity: input.identity,
          environment: input.environment,
          record: claim.record,
        });
      }
    } else {
      this.log.info(
        {
          cogniKey: input.cogniKey,
          workload: input.spec.name,
          ...identityFields(input.identity, input.environment),
        },
        "akash_tx_receipt_bound"
      );
    }

    // A preparing receipt is not transferable request ownership. Another pod may
    // still be executing it; only observe/sweeper may resolve abandoned custody.
    if (input.recoveryFamilyPrefix && claim.state === "owned")
      throw new AkashTxError(
        "wallet_allocation_blocked",
        "recovery receipt already preparing; observe its durable outcome",
        input.cogniKey
      );

    if (claim.state === "settled") {
      if (claim.record.externalName) {
        this.log.info(
          {
            cogniKey: input.cogniKey,
            externalName: claim.record.externalName,
          },
          "akash_tx_create_replayed"
        );
        let resource: AkashTxResource;
        try {
          resource = await this.describe(
            claim.record.externalName,
            claim.record.providerAccount,
            claim.record
          );
        } catch (error) {
          // A lease is recorded under this key: a failed read-back is never a refusal (bug.5569).
          throw unknownWhileLeaseMayExist(
            error,
            `replayed lease ${claim.record.externalName} read-back failed`
          );
        }
        return { ...resource, replayed: true, recovered: false };
      }
      // Terminally settled with no resource. Re-spending under a key that already has a
      // verdict is exactly the double-pay this service exists to prevent.
      this.log.warn(
        { cogniKey: input.cogniKey, ledgerState: claim.record.state },
        "akash_tx_create_refused_settled_key"
      );
      // NOT `nothingBilling` (bug.5569): a handle-less `failed` receipt re-claims above, so a row
      // that reaches here is anomalous and proves nothing; the caller observes before giving up.
      throw new AkashTxError(
        "provider_rejected",
        "cogniKey already settled without an allocation; a replacement needs a new key"
      );
    }

    if (claim.record.allocationCursor) {
      const resource = await this.resolveUncertain(
        input.cogniKey,
        claim.record.allocationCursor
      );
      if (resource) return { ...resource, replayed: false, recovered: true };
      // The receipt just settled itself: nothing is billing and the wallet slot is free.
      // ONE_ATTEMPT_PER_CALL forbids spending inside the same call that recovered, so this is
      // a retryable refusal — the NEXT call with the SAME key re-claims a clean slot.
      throw new AkashTxError(
        "allocation_rolled_back",
        "the previous attempt under this key is proven closed; its receipt was settled — retry with the same key"
      );
    }

    const recoveryFamilyPrefix = input.recoveryFamilyPrefix;
    if (recoveryFamilyPrefix) {
      try {
        const receipts = await this.ledger.listReceipts({
          nodeId: input.identity.nodeId,
          environment: input.environment,
          limit: 100,
        });
        if (
          receipts.length >= 100 ||
          receipts.some(
            (record) =>
              record.cogniKey !== input.cogniKey &&
              record.cogniKey.startsWith(recoveryFamilyPrefix)
          )
        )
          throw new AkashTxError(
            "identity_conflict",
            "recovery family already has a target or receipt scan is truncated"
          );
      } catch (error) {
        // No cursor/handle and no provider IO: only this unused claim is safe to fail.
        const current = await this.readLedger(input.cogniKey);
        if (
          current?.state === "preparing" &&
          !current.externalName &&
          !current.allocationCursor
        )
          await this.ledger.fail({
            cogniKey: input.cogniKey,
            failureCode: "recovery_family_refused",
          });
        if (error instanceof AkashTxError) throw error;
        throw this.ledgerUnavailable(error, input.cogniKey, "recovery family");
      }
    }

    // task.5153 — LEDGER-DERIVED TRIED SET + STRIKE ON RECOVERY ENTRY. Crossplane
    // re-invokes create per bounded-recovery ordinal, so any in-memory exclusion set is
    // empty on every call and re-picks the same dead provider three times. The durable
    // record of "who we already tried this generation" ALREADY EXISTS as this key
    // family's allocation receipts (base and :recover:<n> share the base prefix), so the
    // set is derived, never duplicated. Reaching ordinal n also PROVES ordinal n-1's
    // provider failed to serve — that is the strike, recorded against the prior lease
    // with DB-side exactly-once (unique (lease_id, outcome)). A new leaseGeneration is a
    // new base key: clean set, per the recovery contract.
    const recovery = parseRecoveryKey(input.cogniKey);
    let excludedProviders: ReadonlySet<string> | undefined;
    if (recovery.ordinal > 0) {
      const receipts = await this.ledger.listReceipts({
        nodeId: input.identity.nodeId,
        environment: input.environment,
        limit: 50,
      });
      const family = receipts.filter(
        (r) =>
          r.cogniKey === recovery.baseKey ||
          r.cogniKey.startsWith(`${recovery.baseKey}:recover:`)
      );
      excludedProviders = new Set(
        family
          .filter((r) => r.cogniKey !== input.cogniKey && r.providerAccount)
          .map((r) => r.providerAccount as string)
      );
      const prevKey =
        recovery.ordinal === 1
          ? recovery.baseKey
          : `${recovery.baseKey}:recover:${recovery.ordinal - 1}`;
      const prev = family.find((r) => r.cogniKey === prevKey);
      if (this.outcomes && prev?.providerAccount && prev.externalName) {
        try {
          await this.outcomes.record({
            computeProvider: "akash",
            providerAccount: prev.providerAccount,
            outcome: "slo_timeout",
            leaseId: prev.externalName,
            workload: input.spec.name,
            detail: `bounded recovery: ${input.cogniKey} superseding ${prevKey}`,
          });
          this.log.info(
            {
              cogniKey: input.cogniKey,
              strikedProvider: prev.providerAccount,
              strikedLease: prev.externalName,
              excludedCount: excludedProviders.size,
            },
            "akash_tx_provider_strike_recorded"
          );
        } catch (error) {
          // BEST_EFFORT: a strike write must never block a paid recovery attempt.
          this.log.warn(
            {
              cogniKey: input.cogniKey,
              strikedProvider: prev.providerAccount,
              error: String(error),
            },
            "akash_tx_provider_strike_write_failed"
          );
        }
      }
    }

    // task.5400 — caller exclusions (the provider serving blue). A UNION with the ledger-derived set
    // above, never a replacement: it can only remove providers from the eligible bids.
    if (input.excludeProviders && input.excludeProviders.length > 0) {
      excludedProviders = new Set([
        ...(excludedProviders ?? []),
        ...input.excludeProviders,
      ]);
      this.log.info(
        {
          cogniKey: input.cogniKey,
          callerExcluded: input.excludeProviders.length,
          excludedCount: excludedProviders.size,
        },
        "akash_tx_caller_provider_exclusions"
      );
    }

    const cursor = await this.readCursor();
    await this.prepare(input.cogniKey, cursor);
    this.log.info(
      {
        cogniKey: input.cogniKey,
        environment: input.environment,
        workload: input.spec.name,
        allocationCursor: cursor,
      },
      "akash_tx_allocation_prepared"
    );

    let allocated: { leaseId: string; providerAccount: string };
    // bug.5569: true once Console handed back a dseq (a deployment exists and its escrow is open).
    // Until then a refusal provably opened nothing; after it only a VERIFIED close proves that.
    let deploymentOpened = false;
    try {
      allocated = await this.console.allocateAndLease({
        spec: input.spec,
        ...(input.allocationPolicy
          ? { allocationPolicy: input.allocationPolicy }
          : {}),
        ...(excludedProviders && excludedProviders.size > 0
          ? { excludedProviders }
          : {}),
        ...(input.allowProviders && input.allowProviders.length > 0
          ? { allowedProviders: new Set(input.allowProviders) }
          : {}),
        // Durability of the handle is a precondition of every later step: the client closes
        // the deployment if this throws, because an unrecorded dseq is a lease nobody can find.
        onAllocated: async (leaseId) => {
          deploymentOpened = true;
          await this.ledger.recordAllocation({
            cogniKey: input.cogniKey,
            externalName: leaseId,
          });
          this.log.info(
            { cogniKey: input.cogniKey, externalName: leaseId },
            "akash_tx_allocation_recorded"
          );
        },
      });
    } catch (error) {
      const rolledBackDseq = rolledBackDseqOf(error);
      // ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): a funding 402 at the DEPLOYMENT POST (no dseq was
      // ever handed back, nothing was rolled back) opened nothing and claims nothing. A 402 at the lease
      // POST has `deploymentOpened` and keeps today's provider_rejected path with its verified close.
      const unfunded =
        !deploymentOpened &&
        rolledBackDseq === undefined &&
        isAccountUnfunded(error);
      const mapped = unfunded
        ? new AkashTxError(
            "account_unfunded",
            error instanceof Error ? error.message : "account unfunded",
            undefined,
            true
          )
        : mapConsoleFailure(error, { mutating: true });
      this.log.error(
        {
          cogniKey: input.cogniKey,
          environment: input.environment,
          workload: input.spec.name,
          allocationCursor: cursor,
          code: mapped.code,
          causeMessage: mapped.message,
          ...(rolledBackDseq ? { rolledBackDseq } : {}),
        },
        mapped.code === "outcome_unknown"
          ? "akash_tx_allocation_outcome_unknown"
          : "akash_tx_allocation_failed"
      );
      // bug.5192: a create that closed its own deployment must also settle its own receipt.
      // The client only reports `rolledBackDseq` after re-reading Console and seeing `closed`,
      // so this is CLOSE/VERIFY *then* CLEAR — never a timer, never an assumption. Without it
      // the receipt keeps the WALLET-WIDE slot and every node in the environment stops
      // leasing. Settling is best-effort on purpose: the DB may be the very thing that died,
      // and the stale-allocation sweeper is the backstop for exactly that case.
      if (rolledBackDseq)
        await this.settleRollback(input.cogniKey, rolledBackDseq);
      // The receipt this create claimed is still `preparing` with no handle, so it would hold the
      // wallet-wide slot and make every peer read as wallet_busy. `ledger.fail` settles exactly that
      // row; the verdict is read back and a failure to settle leaves the sweeper as the backstop.
      if (unfunded) {
        await this.settleRollback(
          input.cogniKey,
          undefined,
          cursor,
          ACCOUNT_UNFUNDED_FAILURE_CODE
        );
        throw mapped;
      }
      // NOTHING_BILLING_IS_PROVEN (bug.5569): a refusal says "nothing bills" ONLY when no deployment
      // was ever opened (a Console 4xx on the deployment POST, an unsatisfiable pin) or the one it
      // opened was closed AND re-read closed (`rolledBackDseq`). The caller uses it ONLY to skip its
      // in-flight grace; it still observes the key, and that observe is what settles a `preparing`
      // receipt (resolveUncertain) or reads the released one. A "close UNVERIFIED" refusal, and every
      // non-refusal code, carry no such proof.
      if (
        mapped.code === "provider_rejected" &&
        (rolledBackDseq !== undefined || !deploymentOpened)
      )
        throw new AkashTxError(
          mapped.code,
          mapped.message,
          mapped.ownerCogniKey,
          true
        );
      throw mapped;
    }

    await this.ledger.recordAllocation({
      cogniKey: input.cogniKey,
      externalName: allocated.leaseId,
      providerAccount: allocated.providerAccount,
    });
    await this.ledger.recordAppliedSdlHash({
      cogniKey: input.cogniKey,
      sdlHash: this.console.sdlHash(input.spec, input.allocationPolicy),
    });
    const allocationRecord = await this.requireStoredHandle(
      input.cogniKey,
      allocated.leaseId,
      "create"
    );
    await this.bindCost(allocationRecord, allocated.leaseId);
    let resource: AkashTxResource;
    try {
      resource = await this.describe(
        allocated.leaseId,
        allocated.providerAccount,
        allocationRecord
      );
    } catch (error) {
      // The lease is allocated and recorded, so it bills: a failed read-back is never a refusal
      // (bug.5569). The caller resolves the key through observe; a retry replays the receipt.
      throw unknownWhileLeaseMayExist(
        error,
        `lease ${allocated.leaseId} allocated; read-back failed`
      );
    }
    this.log.info(
      {
        cogniKey: input.cogniKey,
        externalName: allocated.leaseId,
        providerAccount: allocated.providerAccount,
        state: resource.state,
      },
      "akash_tx_leased"
    );
    return { ...resource, replayed: false, recovered: false };
  }

  async update(input: {
    cogniKey: string;
    externalName: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    spec: ProvisionSpec;
  }): Promise<AkashTxResource> {
    await this.requireQualifiedCellRelease({
      cogniKey: input.cogniKey,
      environment: input.environment,
      nodeId: input.identity.nodeId,
      workload: input.spec.name,
      requestedShas: input.spec.services.flatMap((service) =>
        service.env?.COGNI_REPO_SHA === undefined
          ? []
          : [service.env.COGNI_REPO_SHA]
      ),
      spec: input.spec,
    });
    // An update mints no handle and opens no escrow, so it needs no wallet slot — but it does
    // put a new revision in front of a resource that is already burning money, so it must be
    // attributable BEFORE the provider is contacted. This writes the advancing generation onto
    // the SAME receipt row the create opened; there is no second ledger and no second table.
    const bound = await this.bindIdentity({
      ...input,
      ...(retainsStorage(input.spec)
        ? { retentionPolicy: "retain" as const }
        : {}),
    });
    if (bound.state !== "bound") {
      throw this.identityConflict({
        cogniKey: input.cogniKey,
        operation: "update",
        identity: input.identity,
        environment: input.environment,
        ...(bound.state === "conflict" ? { record: bound.record } : {}),
      });
    }
    if (bound.record.externalName !== input.externalName) {
      throw this.identityConflict({
        cogniKey: input.cogniKey,
        operation: "update",
        identity: input.identity,
        environment: input.environment,
        record: bound.record,
      });
    }
    // Ordinary app updates have no proof that replacing a stateful layout is safe.
    // Preserve byte-identical no-ops; all changed retained SDL needs audited state lifecycle.
    if (
      (bound.record.retentionPolicy === "retain" ||
        bound.record.appliedDatabaseCellBinding?.length ||
        retainsStorage(input.spec)) &&
      (!bound.record.lastAppliedSdlHash ||
        bound.record.lastAppliedSdlHash !== this.console.sdlHash(input.spec))
    ) {
      this.log.warn(
        { cogniKey: input.cogniKey, receiptId: bound.record.receiptId },
        "akash_tx_retained_storage_update_refused"
      );
      throw new AkashTxError(
        "invalid_request",
        "retained storage permits only an identical SDL no-op; changes require audited state lifecycle"
      );
    }
    // Refresh durable native evidence before replacing a paid workload. A failed cost read/write
    // holds the update retryably and must leave the provider untouched.
    await this.observeCost(bound.record, input.externalName);
    this.log.info(
      {
        cogniKey: input.cogniKey,
        externalName: input.externalName,
        ...identityFields(input.identity, input.environment),
      },
      "akash_tx_receipt_rebound"
    );

    // PLACEMENT_BINDS_ON_EVERY_REVISION (story.5050). Akash refuses in-place placement change,
    // so a country requirement can only be honoured by a fresh CREATE — and
    // `required_placement_countries` lives in the CR's `spec.placement`, NOT in the SDL. Change
    // the country set and the rendered SDL is BYTE-IDENTICAL, so this update rebinds the
    // incumbent lease and IDENTICAL_SDL_IS_A_NO_OP below returns success. Nothing in that path
    // checks whether the lease being re-imaged still satisfies the requirement, so a node can
    // declare a jurisdiction, see a green verb, green CI and a green promote, and keep running
    // where it was. This gate makes that outcome impossible to reach SILENTLY.
    //
    // NOT motivated by a confirmed incident: story.5050's poly investigation initially read as
    // one, and that reading was WRONG — poly's gen-20 did mint, in Finland (its XR reports
    // `endpoints[0] = …ingress.akash.rhite.co.uk`). The Belgian address that suggested otherwise
    // came from a SERVER-WIDE `pg_stat_activity` and belonged to a different node. What is real
    // is the hole in the path; treat this as a guard, not a post-mortem fix.
    //
    // THE COST, deliberately accepted: the refusal is terminal for this key, and the composition
    // has no CREATE path out of it. A country set the incumbent violates therefore blocks EVERY
    // later revision of that workload — including security patches — until a human bumps
    // `lease_generation`. That is the right trade only because the alternative is serving from an
    // excluded jurisdiction indefinitely without a signal. The refusal names the remedy.
    //
    // Deliberately asymmetric with REQUIRED_FAILS_CLOSED in the bid screen: an unresolvable
    // country REFUSES a bid (one candidate lost) but must NOT refuse an update, because that
    // would stop every image shipping fleet-wide on a registry hiccup. Only a RESOLVED country
    // that contradicts the requirement refuses.
    const requiredCountries = (
      input.spec.placement?.requiredCountryCodes ?? []
    ).map((c) => c.toUpperCase());
    if (requiredCountries.length > 0 && this.console.providerCountry) {
      const incumbent = bound.record.providerAccount;
      const country = incumbent
        ? (
            await this.console.providerCountry(incumbent).catch(() => null)
          )?.toUpperCase()
        : null;
      if (country && !requiredCountries.includes(country)) {
        this.log.error(
          {
            cogniKey: input.cogniKey,
            externalName: input.externalName,
            providerAccount: incumbent,
            providerCountry: country,
            requiredCountries,
            code: "placement_violated_by_incumbent",
          },
          "akash_tx_update_refused_placement_violation"
        );
        throw new AkashTxError(
          "placement_violated_by_incumbent",
          `lease ${input.externalName} is on a provider in ${country}, which is not in the ` +
            `workload's required placement [${requiredCountries.join(", ")}]; refusing to ` +
            "re-image it. Akash cannot move a lease in place — this needs a fresh CREATE at a " +
            "bumped lease_generation, not an update."
        );
      }
    }

    // IDENTICAL_SDL_IS_A_NO_OP (bug.5238). A PUT is idempotent for the escrow/handle, but NOT
    // on the provider: Console re-triggers a redeploy on EVERY PUT, so re-PUTting the byte-
    // identical SDL restarts a rollout the workload may not have finished — a not-yet-serving
    // node (beacon) is denied the stable window it needs and the composition re-renders update
    // forever. Skip the PUT when the desired SDL hashes to the last one we applied. Only a
    // byte-identical SDL is gated: any real change (new image sha, changed spec) hashes
    // differently, so a genuine promote is NEVER silently skipped.
    const desiredSdlHash = this.console.sdlHash(input.spec);
    if (bound.record.lastAppliedSdlHash === desiredSdlHash) {
      this.log.info(
        {
          cogniKey: input.cogniKey,
          externalName: input.externalName,
          sdlHash: desiredSdlHash,
        },
        "akash_tx_update_noop_identical_sdl"
      );
      return this.describe(
        input.externalName,
        bound.record.providerAccount,
        bound.record
      );
    }

    // Different (or first-ever) SDL: apply it, then record the hash so the next reconcile that
    // carries the same SDL no-ops. Recorded AFTER a successful PUT — persisting before would make
    // a failed apply skip forever.
    try {
      await this.console.updateAllocated({
        resourceId: input.externalName,
        spec: input.spec,
      });
    } catch (error) {
      const mapped = mapConsoleFailure(error, { mutating: true });
      this.log.error(
        {
          cogniKey: input.cogniKey,
          externalName: input.externalName,
          code: mapped.code,
          causeMessage: mapped.message,
        },
        "akash_tx_update_failed"
      );
      throw mapped;
    }
    await this.ledger.recordAppliedSdlHash({
      cogniKey: input.cogniKey,
      sdlHash: desiredSdlHash,
    });
    this.log.info(
      {
        cogniKey: input.cogniKey,
        externalName: input.externalName,
        sdlHash: desiredSdlHash,
      },
      "akash_tx_updated"
    );
    return this.describe(
      input.externalName,
      bound.record.providerAccount,
      bound.record
    );
  }

  async delete(input: {
    cogniKey: string;
    externalName: string;
    destroyRetainedData?: true | undefined;
  }): Promise<void> {
    const record = await this.requireStoredHandle(
      input.cogniKey,
      input.externalName,
      "delete"
    );
    // task.5491: `destroyRetainedData` relaxes ONLY the node-deploy `retain` policy, for the one handle the
    // caller named (`requireStoredHandle` matched key and dseq). A database cell with an applied binding
    // is never destroyed through this op, flag or not: its lifecycle has its own audited owner.
    const destroying =
      input.destroyRetainedData === true &&
      record.retentionPolicy === "retain" &&
      !record.appliedDatabaseCellBinding?.length;
    if (
      !destroying &&
      (record.retentionPolicy === "retain" ||
        record.appliedDatabaseCellBinding?.length)
    ) {
      this.log.warn(
        { cogniKey: input.cogniKey, receiptId: record.receiptId },
        "akash_tx_retained_storage_delete_refused"
      );
      throw new AkashTxError(
        "invalid_request",
        "retained storage requires audited retirement; ordinary delete is refused"
      );
    }

    await this.observeCost(record, input.externalName).catch(
      (error: unknown) => {
        this.log.warn(
          {
            cogniKey: input.cogniKey,
            externalName: input.externalName,
            causeType: costFailureType(error),
          },
          "compute_cost_preclose_observation_failed"
        );
      }
    );
    try {
      await this.console.release({ leaseId: input.externalName });
    } catch (error) {
      const mapped = mapConsoleFailure(error, { mutating: true });
      if (mapped.code !== "not_found") {
        this.log.error(
          {
            cogniKey: input.cogniKey,
            externalName: input.externalName,
            code: mapped.code,
          },
          "akash_tx_delete_failed"
        );
        throw mapped;
      }
    }
    await this.ledger.markReleased({ cogniKey: input.cogniKey });
    if (destroying)
      this.log.warn(
        {
          cogniKey: input.cogniKey,
          externalName: input.externalName,
          receiptId: record.receiptId,
        },
        "akash_tx_retained_storage_destroyed"
      );
    await this.observeCost(record, input.externalName).catch(
      (error: unknown) => {
        this.log.warn(
          {
            cogniKey: input.cogniKey,
            externalName: input.externalName,
            causeType: costFailureType(error),
          },
          "compute_cost_final_observation_failed"
        );
      }
    );
    await this.closeCost(record);
    this.log.info(
      { cogniKey: input.cogniKey, externalName: input.externalName },
      "akash_tx_released"
    );
  }

  /** App releases use current owned credentials; retained-cell recovery keeps its own guards. */
  private async requireQualifiedCellRelease(input: {
    cogniKey: string;
    environment: string;
    nodeId?: string;
    workload: string;
    requestedShas: readonly string[];
    spec?: ProvisionSpec;
  }): Promise<void> {
    if (input.environment !== "production") return;
    let records: readonly AkashTxAllocationRecord[];
    try {
      records = await this.ledger.listAllocated({
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        environment: input.environment,
        limit: 100,
      });
    } catch {
      throw new AkashTxError(
        "ledger_unavailable",
        "qualified cell release metadata unavailable"
      );
    }
    if (records.length >= 100)
      throw new AkashTxError(
        "identity_conflict",
        "qualified cell release metadata exceeds bounded scan"
      );
    const cells = records.flatMap((record) =>
      (record.appliedDatabaseCellBinding ?? []).filter(
        (receipt) =>
          receipt.binding.phase === "applied" &&
          (input.nodeId
            ? receipt.binding.nodeId === input.nodeId
            : receipt.binding.nodeSlug === input.workload) &&
          receipt.binding.environment === input.environment &&
          // The persistent cell itself remains subject to its stricter retained SDL guard.
          record.cogniKey !== input.cogniKey
      )
    );
    if (cells.length === 0) return;
    // bug.5670: the guard judges the release that BINDS the cell. The node-deploy sequencer states a
    // worker with `spec.databaseBinding: "none"`; absent means judged as the binder (fail closed). This
    // runs only after a cell is found, so a node with no cell logs nothing. A release that retains
    // storage or a binder database key is never skipped, and a release carrying the binder's own
    // name is always judged.
    if (input.spec) {
      const named = cells.some(
        (receipt) => receipt.binding.nodeSlug === input.workload
      );
      if (retainsStorage(input.spec) && !named) {
        this.log.warn(
          {
            cogniKey: input.cogniKey,
            workload: input.workload,
            reason: "retained_non_binder",
          },
          "akash_tx_identity_conflict"
        );
        throw new AkashTxError(
          "identity_conflict",
          "retained storage release is not the admitted cell binder"
        );
      }
      if (input.spec.databaseBinding === "none" && !named) {
        // The claim must be true at the last gate before a paid effect: a release that carries a
        // binder database key is not a worker, whatever its sender says.
        const carried = input.spec.services.some((service) =>
          CELL_BINDER_DATABASE_KEYS.some(
            (key) => service.env?.[key] !== undefined
          )
        );
        if (carried) {
          this.log.warn(
            {
              cogniKey: input.cogniKey,
              workload: input.workload,
              reason: "worker_carries_binder_key",
            },
            "akash_tx_identity_conflict"
          );
          throw new AkashTxError(
            "identity_conflict",
            "worker release carries a cell binder database key"
          );
        }
        this.log.info(
          {
            cogniKey: input.cogniKey,
            workload: input.workload,
            environment: input.environment,
          },
          "akash_tx_cell_guard_skipped"
        );
        return;
      }
    }
    const cell = cells[0];
    if (
      cells.length !== 1 ||
      !cell ||
      cell.binding.nodeSlug !== input.workload ||
      input.requestedShas.length === 0 ||
      input.requestedShas.some((sha) => !/^[0-9a-f]{40}$/.test(sha)) ||
      new Set(input.requestedShas).size !== 1
    )
      throw new AkashTxError(
        "identity_conflict",
        "app release lacks one unambiguous owned applied cell and source SHA"
      );
    const pools = cell.registration?.runtimePoolLimits;
    // Older/factory admissions without an explicit audited runtime policy keep
    // their exact-build restriction. A historical cutover SHA is not a permanent
    // application freeze once the manual admission supplies enforceable bounds.
    if (!pools) {
      if (input.requestedShas.some((sha) => sha !== cell.targetBuildSha))
        throw new AkashTxError(
          "identity_conflict",
          "app release differs from qualified cell target without audited runtime bounds"
        );
      return;
    }
    if (
      pools.replicaCount !== 1 ||
      [pools.app, pools.service, pools.read].some(
        (limit) => !Number.isSafeInteger(limit) || limit <= 0
      )
    )
      throw new AkashTxError(
        "identity_conflict",
        "applied cell runtime bounds invalid"
      );
    if (input.spec) {
      const consumers = input.spec.services.filter(
        (service) =>
          service.env?.DATABASE_URL !== undefined ||
          service.env?.DATABASE_SERVICE_URL !== undefined
      );
      const consumer = consumers[0];
      const env = consumer?.env;
      // provider-http resolves the owned references before this private wire call.
      // A moved endpoint or rotated password must not require rewriting a cutover receipt.
      let custody: DatabaseCellAppliedCustody;
      let app: URL;
      let service: URL;
      try {
        if (!this.appliedCellCustody) throw new Error();
        custody = await this.appliedCellCustody(
          cell.binding.nodeId,
          input.environment
        );
        app = new URL(custody.app.dsn);
        service = new URL(custody.service.dsn);
      } catch {
        throw new AkashTxError(
          "ledger_unavailable",
          "current database cell custody unavailable"
        );
      }
      const ownedConsumers = [
        { url: app, role: cell.binding.appRole },
        { url: service, role: cell.binding.serviceRole },
      ].every(
        ({ url, role }) =>
          url.protocol === "postgresql:" &&
          url.hostname === custody.canonicalEndpointHost &&
          url.port !== "" &&
          url.port === app.port &&
          url.username === role &&
          url.pathname === `/${cell.binding.databaseName}` &&
          url.searchParams.get("sslmode") === "verify-full"
      );
      const ca = env?.DATABASE_SSL_CA_CERT?.replaceAll("\\n", "\n");
      const tlsMatches =
        custody.tls.kind === "system"
          ? usesSystemTrust(ca)
          : ca?.trim() ===
            custody.tls.caCertificate.replaceAll("\\n", "\n").trim();
      const currentPools = custody.runtimePoolLimits;
      const declared = input.spec.poolsDeclaredByNode === true;
      if (
        consumers.length !== 1 ||
        !env ||
        custody.nodeId !== cell.binding.nodeId ||
        custody.nodeSlug !== input.workload ||
        custody.environment !== input.environment ||
        custody.databaseName !== cell.binding.databaseName ||
        custody.appRole !== cell.binding.appRole ||
        custody.serviceRole !== cell.binding.serviceRole ||
        !ownedConsumers ||
        currentPools?.replicaCount !== pools.replicaCount ||
        currentPools.app !== pools.app ||
        currentPools.service !== pools.service ||
        currentPools.read !== pools.read ||
        env.DATABASE_URL !== custody.app.dsn ||
        env.DATABASE_SERVICE_URL !== custody.service.dsn ||
        !tlsMatches ||
        env.COGNI_REPO_SHA !== input.requestedShas[0] ||
        // CATALOG_POOLS_PINNED: catalog pools must equal the admitted pools, exactly as before.
        (!declared &&
          (env.DB_POOL_MAX !== String(pools.app) ||
            env.DB_SERVICE_POOL_MAX !== String(pools.service) ||
            env.DB_READ_POOL_MAX !== String(pools.read)))
      )
        throw new AkashTxError(
          "identity_conflict",
          "app release changes its admitted database consumer or pool bounds"
        );
      // MANIFEST_POOLS_FIT: node-declared pools are judged by their source, always by fit, even when they
      // happen to equal the admitted pools (those were sized for one pod).
      if (declared) this.requireDeclaredPoolsFit(input, env, custody);
    }
  }

  /**
   * MANIFEST_POOLS_FIT (story.5176, bug.5669): a release whose spec says `poolsDeclaredByNode: true`
   * carries the node's own manifest pools. Instead of equality they must fit the custody role caps
   * for two pods at once (blue/green), plus one qualification connection and one spare:
   * `2 × app + 2 ≤ app cap` and `2 × (service + read + 1) + 1 ≤ service cap` (the dedicated leader
   * holds one service connection per pod). A pool that is absent or not a whole number keeps the
   * admitted-bounds refusal. A pool that does not fit is refused `db_pools_exceed_budget`, logged with
   * both needs and both caps, before any provider call.
   */
  private requireDeclaredPoolsFit(
    input: { cogniKey: string; workload: string; environment: string },
    env: Readonly<Record<string, string>>,
    custody: DatabaseCellAppliedCustody
  ): void {
    const whole = (value: string | undefined): number | undefined =>
      value !== undefined && /^[1-9][0-9]{0,3}$/.test(value)
        ? Number(value)
        : undefined;
    const app = whole(env.DB_POOL_MAX);
    const service = whole(env.DB_SERVICE_POOL_MAX);
    const read = whole(env.DB_READ_POOL_MAX);
    if (app === undefined || service === undefined || read === undefined)
      throw new AkashTxError(
        "identity_conflict",
        "app release changes its admitted database consumer or pool bounds"
      );
    const cap = (role: string): number =>
      custody.budget.roles.find((r) => r.name === role)?.connectionLimit ?? 0;
    const appNeed = 2 * app + 2;
    const appCap = cap(custody.appRole);
    const serviceNeed = 2 * (service + read + 1) + 1;
    const serviceCap = cap(custody.serviceRole);
    const fields = {
      cogniKey: input.cogniKey,
      workload: input.workload,
      environment: input.environment,
      appNeed,
      appCap,
      serviceNeed,
      serviceCap,
    };
    if (appNeed <= appCap && serviceNeed <= serviceCap) {
      this.log.info(fields, "akash_tx_db_pools_fit");
      return;
    }
    this.log.warn(
      { ...fields, reason: "db_pools_exceed_budget" },
      "akash_tx_db_pools_exceed_budget"
    );
    throw new AkashTxError(
      "identity_conflict",
      `db_pools_exceed_budget: two pods need ${appNeed} app connections (cap ${appCap}) and ${serviceNeed} service connections (cap ${serviceCap})`
    );
  }

  /**
   * One bounded, NON-THROWING release-migration attempt. Returns `undefined` when the caller
   * attached no step (or could not name the workload it belongs to), which is reported as
   * "not asked" rather than as a pass.
   *
   * It cannot throw by construction, and that is the point: this runs inside `observe`, the
   * call whose answer decides whether Crossplane creates the lease. An exception here would
   * re-create exactly the coupling task.5135 deleted.
   */
  private async releaseMigration(input: {
    cogniKey: string;
    migration?: AkashTxMigrationStep;
    workload?: string;
    environment?: string;
  }): Promise<AkashTxMigrationPhase | undefined> {
    if (!input.migration) return undefined;
    if (!input.workload || !input.environment) {
      // The step names a digest but not the workload whose database it belongs to. Refusing
      // to GUESS is the ENVIRONMENT_IS_THE_WORKLOAD'S invariant: migrating the wrong
      // environment's database is worse than not migrating.
      this.log.error(
        {
          cogniKey: input.cogniKey,
          bundleDigest: input.migration.bundleDigest,
        },
        "akash_tx_migration_target_unstated"
      );
      return "unavailable";
    }
    return runMigrationStep(
      {
        log: this.log,
        ...(this.migration ? { migration: this.migration } : {}),
        ...(this.migrationReports ? { reports: this.migrationReports } : {}),
      },
      {
        step: input.migration,
        cogniKey: input.cogniKey,
        environment: input.environment,
        workload: input.workload,
        ...(this.migrationReports
          ? { nodeId: await this.receiptBoundNodeId(input.cogniKey) }
          : {}),
      }
    );
  }

  /**
   * State the verdict THE COMPOSITE ITSELF REACHED — `status.phase` plus the
   * `status.failure.reason` its own ranking produced (bug.5416).
   *
   * `akash_tx_observe_migration_verdict` proves the gate's INPUT. It cannot prove the composite
   * ACTED on it: `composition.yaml` ranks a terminal refusal and `BootDeadlineExceeded` above
   * `$migrationFailed`, so a response carrying `failed` and a composite reporting
   * `BootDeadlineExceeded` are the SAME tick. Which branch won is knowable only to the
   * composite — and a Crossplane Composition cannot log, emit an Event, or write a metric
   * (Kubernetes records no Event for a status transition, and `function-go-templating` has no
   * result meta-kind at any released version), so the observe it already makes every tick is
   * its only telemetry channel. This line is that channel's terminal.
   *
   * Unconditional, NOT change-only, for the same reason as the migration verdict: a gate is a
   * steady state and has to be readable as one by a bounded-window query. `reported: false`
   * keeps "the composition does not send it" distinguishable from "the composite is healthy" —
   * the absence of a marker says nothing at all.
   *
   * CARDINALITY: fields only, never stream labels, and the reason is contract-bounded to one
   * `^[A-Za-z_][A-Za-z0-9_]{0,127}$` token. `failure.message` is NOT carried: it is free text
   * holding SHAs, lease handles and second counts, and is unbounded by construction.
   */
  private logCompositeVerdict(input: {
    cogniKey: string;
    workload?: string;
    environment?: string;
    composite?: AkashTxCompositeVerdict;
  }): void {
    const fields = {
      cogniKey: input.cogniKey,
      ...(input.workload ? { workload: input.workload } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      reported: input.composite !== undefined,
      ...(input.composite
        ? {
            compositePhase: input.composite.phase,
            compositeFailureReason: input.composite.failureReason,
          }
        : {}),
    };
    if (input.composite?.phase === "Failed") {
      this.log.error(fields, "akash_tx_observe_composite_verdict");
      return;
    }
    this.log.info(fields, "akash_tx_observe_composite_verdict");
  }

  /**
   * State the migration verdict THIS OBSERVE RESPONSE CARRIES — the exact value the composite
   * reads as `dig "migration" "phase" "" $resp` and turns into `status.failure.reason:
   * MigrationFailed` (bug.5416).
   *
   * Every other migration marker in this feature reports how the STEP went: the Job's outcome,
   * the receipt, the drift. None of them is the gate's input. A `succeeded` Job that failed the
   * drift gate logs `akash_tx_migration_succeeded` AND `akash_tx_migration_drift_missing`, and a
   * reader still has to re-derive which phase the wire ended up with. This line removes the
   * derivation: one marker, one `phase`, per response.
   *
   * Unconditional, NOT change-only. A verdict that is logged only when it CHANGES is invisible
   * to every bounded window query — which is precisely the failure bug.5416 reports (four
   * 30-minute Loki searches, zero results, while the gate was demonstrably firing). A gate is a
   * steady state, so it has to be readable as one. The cost is one line per observe against the
   * ~20 this feature already emits per digest per 10 minutes.
   *
   * PRIVACY, inherited from bug.5415: this line carries an ENUM and the caller's own identifiers.
   * No tags, no counts sourced from a database row, no DSN, no receipt content. Named migration
   * tags appear in exactly one place — `akash_tx_migration_drift_missing`, image content only.
   */
  private logMigrationVerdict(
    input: {
      cogniKey: string;
      migration?: AkashTxMigrationStep;
      workload?: string;
      environment?: string;
    },
    phase: AkashTxMigrationPhase | undefined
  ): void {
    const fields = {
      cogniKey: input.cogniKey,
      ...(input.workload ? { workload: input.workload } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.migration
        ? { bundleDigest: input.migration.bundleDigest }
        : {}),
      // `requested: false` is a DIFFERENT fact from any phase, and worth one line: it is how a
      // gate that was never consulted at all — a composite that stopped attaching the step —
      // stays distinguishable from a gate that passed. `phase` is absent on exactly that path,
      // because that is what the response carries.
      requested: input.migration !== undefined,
      ...(phase ? { phase } : {}),
    };
    if (phase === "failed") {
      this.log.error(fields, "akash_tx_observe_migration_verdict");
      return;
    }
    if (phase === "unavailable") {
      this.log.warn(fields, "akash_tx_observe_migration_verdict");
      return;
    }
    this.log.info(fields, "akash_tx_observe_migration_verdict");
  }

  /**
   * WHICH NODE this key's workload belongs to, from the ONE place in the operator that holds an
   * authoritative answer this process can actually read: its own durable allocation receipt,
   * whose `node_id` was supplied explicitly on the paid wire and is NOT NULL and write-once
   * (`akash_tx_allocations` IDENTITY_IS_AUTHORITATIVE_NOT_INFERRED / IDENTITY_IS_WRITE_ONCE).
   *
   * Deliberately NOT the `nodes` registry: that table is ENABLE + FORCE row-level security, this
   * process holds the RLS-enforced app role and never opens a tenant scope, so a slug lookup
   * there succeeds and returns ZERO rows — which is how 32-of-32 applied migrations were reported
   * as `node_not_registered` and thrown away. Deliberately NOT parsed out of `cogniKey` either:
   * the key's composition is the caller's business and the Composition says so.
   *
   * Undefined — never a throw, never a refusal — when no receipt binds the key yet (a workload's
   * very first observe precedes its first create by construction) or when the ledger cannot be
   * read. The migration still runs; only the metadata waits for the next tick.
   */
  private async receiptBoundNodeId(
    cogniKey: string
  ): Promise<string | undefined> {
    try {
      const record = await this.ledger.read({ cogniKey });
      return record?.identity.nodeId;
    } catch (error) {
      this.log.warn(
        {
          cogniKey,
          causeMessage:
            error instanceof Error ? error.message : "unknown cause",
        },
        "akash_tx_migration_receipt_identity_unreadable"
      );
      return undefined;
    }
  }

  /**
   * Resolve "we may have paid" from durable evidence alone, and settle the cases that ARE
   * resolved instead of holding the wallet forever.
   *
   *   - exactly one LIVE post-baseline allocation → it is ours: adopt it (returns a resource);
   *   - none → nothing is billing, whether or not a transaction ever landed. The receipt is
   *     settled `allocation_rolled_back`, the wallet slot is released, and this returns null;
   *   - more than one → genuinely undecidable. Fail closed, slot stays held.
   *
   * bug.5192: "none" used to raise `allocation_unresolved` forever. That is fail-closed with
   * no exit — one crashed create held the ACCOUNT-WIDE writer slot for 33h and ~700 identical
   * refusals, while the deployment it was protecting had already been closed and refunded.
   * Fail-closed must mean "do not spend blind", not "never recover".
   */
  private async resolveUncertain(
    cogniKey: string,
    allocationCursor: string
  ): Promise<AkashTxResource | null> {
    let probe: AkashAllocationProbe;
    try {
      probe = await this.console.findAllocationSince(allocationCursor);
    } catch (error) {
      // A cursor is durable: the transaction may have landed, so a failed probe is never a refusal.
      const mapped = unknownWhileLeaseMayExist(
        error,
        `allocation recovery since ${allocationCursor} failed`
      );
      this.log.error(
        { cogniKey, allocationCursor, code: mapped.code },
        "akash_tx_allocation_recovery_failed"
      );
      throw mapped;
    }

    if (probe.outcome === "ambiguous") {
      // Undecidable, and the ONLY remaining reason to hold the slot: adopting the wrong live
      // lease mis-attributes spend, and closing the wrong one destroys someone else's node.
      this.log.error(
        { cogniKey, allocationCursor, candidates: probe.dseqs.length },
        "akash_tx_allocation_ambiguous"
      );
      throw new AkashTxError(
        "allocation_ambiguous",
        "multiple live allocations exist beyond this receipt's baseline; refusing to adopt one"
      );
    }

    if (probe.outcome === "settled") {
      // PROVEN not billing. Settling here is what makes recovery automatic and bounded.
      await this.settleRollback(cogniKey, undefined, allocationCursor);
      return null;
    }

    const adopted = probe.output;
    await this.ledger.recordAllocation({
      cogniKey,
      externalName: adopted.leaseId,
    });
    const record = await this.requireStoredHandle(
      cogniKey,
      adopted.leaseId,
      "create"
    );
    // Discovery and its durable handle are authoritative even when accounting is unavailable.
    // Recovery observes an existing effect; it grants no new paid mutation.
    if (adopted.state === "active")
      await this.observeCostBestEffort(record, adopted.leaseId);
    this.log.warn(
      { cogniKey, allocationCursor, externalName: adopted.leaseId },
      "akash_tx_allocation_recovered"
    );
    return resourceFrom(adopted);
  }

  /**
   * Settle a receipt whose transaction is PROVEN to have left nothing billing, releasing the
   * wallet-wide slot. Loud by construction (REFUSAL_IS_OBSERVABLE): a slot that silently
   * changed hands is how you lose track of money.
   *
   * Best-effort on purpose. The dominant cause of a stuck receipt is the ledger itself being
   * unavailable — the very write that would settle it is the write that failed. A failure here
   * is logged and swallowed so it never masks the original error; the sweeper picks it up.
   *
   * bug.5569: a create that published its dseq (`onAllocated`) already moved the receipt to
   * `allocated`, and `fail()` only settles a handle-less `preparing` row. So a rollback proven
   * closed for THAT dseq marks it `released` instead; otherwise the record stays a phantom open
   * lease (counted by `listAllocated`, never closed by anyone). The verdict is read back: this
   * returns true ONLY when the row now reads `failed` or `released`, never on a no-op write.
   */
  private async settleRollback(
    cogniKey: string,
    rolledBackDseq?: string,
    allocationCursor?: string,
    failureCode: string = ROLLED_BACK_FAILURE_CODE
  ): Promise<boolean> {
    try {
      const before = await this.ledger.read({ cogniKey });
      if (
        rolledBackDseq !== undefined &&
        before?.state === "allocated" &&
        before.externalName === rolledBackDseq
      )
        await this.ledger.markReleased({ cogniKey });
      else await this.ledger.fail({ cogniKey, failureCode });
      const after = await this.ledger.read({ cogniKey });
      const settled = after?.state === "failed" || after?.state === "released";
      const fields = {
        cogniKey,
        ...(rolledBackDseq ? { rolledBackDseq } : {}),
        ...(allocationCursor ? { allocationCursor } : {}),
        ledgerState: after?.state ?? "absent",
      };
      if (!settled) {
        this.log.error(fields, "akash_tx_allocation_rollback_unsettled");
        return false;
      }
      this.log.warn(fields, "akash_tx_allocation_rolled_back");
      return true;
    } catch (error) {
      this.log.error(
        {
          cogniKey,
          ...(rolledBackDseq ? { rolledBackDseq } : {}),
          causeMessage:
            error instanceof Error ? error.message : "unknown cause",
        },
        "akash_tx_allocation_rollback_unsettled"
      );
      return false;
    }
  }

  /**
   * ONE bounded sweep over receipts that have held the wallet slot longer than any single
   * transaction can take. The backstop for the case no in-process handler can cover: the
   * process that opened the receipt is GONE (bug.5192 — Postgres died mid-`onAllocated`, so
   * even the settle-on-rollback path above could not run).
   *
   * CLOSE/VERIFY BEFORE CLEAR, per bug.5189 — age only makes a row ELIGIBLE, it never settles
   * one. Every row is resolved against the SAME Console evidence a live create would use:
   *   - no cursor → durably pre-transaction (the cursor is written before the POST): settle;
   *   - cursor, no live allocation beyond it → nothing is billing: settle;
   *   - cursor, exactly one live allocation → bind the handle to the receipt, never close it;
   *   - cursor, several live allocations → LEAVE HELD and report loudly.
   * Console unreachable also leaves the row held: no evidence, no clear.
   */
  async sweepStaleAllocations(input: {
    olderThanMs: number;
    limit: number;
  }): Promise<AkashTxSweepReport> {
    let stale: readonly AkashTxStaleAllocation[];
    try {
      stale = await this.ledger.listStalePreparing(input);
    } catch (error) {
      throw this.ledgerUnavailable(error, "*", "listStalePreparing");
    }

    let rolledBack = 0;
    let adopted = 0;
    let held = 0;
    for (const row of stale) {
      this.log.warn(
        {
          cogniKey: row.cogniKey,
          heldForMs: row.heldForMs,
          ...(row.allocationCursor
            ? { allocationCursor: row.allocationCursor }
            : {}),
        },
        "akash_tx_allocation_stale_detected"
      );
      if (!row.allocationCursor) {
        // RECEIPT_BEFORE_TRANSACTION read backwards: no cursor proves no POST was ever sent.
        if (await this.settleRollback(row.cogniKey)) rolledBack += 1;
        else held += 1;
        continue;
      }
      try {
        const resource = await this.resolveUncertain(
          row.cogniKey,
          row.allocationCursor
        );
        if (resource) adopted += 1;
        else rolledBack += 1;
      } catch (error) {
        held += 1;
        this.log.error(
          {
            cogniKey: row.cogniKey,
            heldForMs: row.heldForMs,
            allocationCursor: row.allocationCursor,
            code: error instanceof AkashTxError ? error.code : "unknown",
          },
          "akash_tx_allocation_stale_held"
        );
      }
    }

    const report = { scanned: stale.length, rolledBack, adopted, held };
    if (stale.length > 0) this.log.warn(report, "akash_tx_allocation_sweep");
    return report;
  }

  async leaseLogSources(input: {
    environment?: string;
    limit?: number;
  }): Promise<AkashTxLeaseLogSources> {
    const maxSources = Math.min(
      Math.max(input.limit ?? LEASE_LOG_SOURCE_MAX, 1),
      LEASE_LOG_SOURCE_MAX
    );
    let records: readonly AkashTxAllocationRecord[];
    try {
      // bug.5264: enumerate every LIVE (non-terminal) receipt, not only `allocated` ones — a
      // lease that boots but never serves is closed on its BootDeadline before its receipt ever
      // flips past `preparing`, so tailing only `allocated` loses exactly the boot logs we need.
      // task.5420: newest-first and wide; the cap applies to sources below, not to receipts.
      records = await this.ledger.listActive({
        ...(input.environment ? { environment: input.environment } : {}),
        limit: LEASE_LOG_RECEIPT_SCAN_LIMIT,
      });
    } catch (error) {
      throw this.ledgerUnavailable(error, "*", "listActive");
    }

    const sources: AkashTxLeaseLogSource[] = [];
    for (const record of records) {
      if (sources.length >= maxSources) break;
      if (!record.externalName) {
        // A live receipt with no provider handle is unpumpable — but SILENCE here is the very
        // failure bug.5264 is about, so name it: a booting lease stuck before its handle bound
        // is now a queryable signal, not an absence.
        this.log.warn(
          {
            cogniKey: record.cogniKey,
            workload: record.workload,
            environment: record.environment,
            state: record.state,
          },
          "akash_tx_lease_log_source_no_handle"
        );
        continue;
      }
      try {
        const descriptor = await this.console.leaseLogDescriptor({
          leaseId: record.externalName,
        });
        if (descriptor.state !== "active") {
          // ACTIVE_LEASE_ONLY (task.5420): a receipt with no active lease (a refused create that
          // kept its dseq, or a closed lease) is never a source. Named once per process: it is
          // expected residue for a sweep to settle, not an error.
          if (!this.closedLeaseLogSources.has(record.externalName)) {
            if (this.closedLeaseLogSources.size >= LEASE_LOG_CLOSED_MEMO_MAX) {
              this.closedLeaseLogSources.clear();
            }
            this.closedLeaseLogSources.add(record.externalName);
            this.log.info(
              {
                cogniKey: record.cogniKey,
                externalName: record.externalName,
                environment: record.environment,
                receiptState: record.state,
                leaseState: descriptor.state,
              },
              "akash_tx_lease_log_source_closed"
            );
          }
          continue;
        }
        const providerAccount =
          descriptor.providerAccount ?? record.providerAccount;
        if (!providerAccount || !descriptor.providerHostUri) {
          // Fail-open per source: a lease we cannot coordinate is skipped, never a wedge.
          this.log.warn(
            {
              cogniKey: record.cogniKey,
              externalName: record.externalName,
              hasProvider: Boolean(providerAccount),
              hasHostUri: Boolean(descriptor.providerHostUri),
            },
            "akash_tx_lease_log_source_unresolvable"
          );
          continue;
        }
        sources.push({
          nodeId: record.identity.nodeId,
          workload: record.workload,
          environment: record.environment,
          dseq: record.externalName,
          gseq: descriptor.gseq,
          oseq: descriptor.oseq,
          providerAccount,
          providerHostUri: descriptor.providerHostUri,
          services: descriptor.services,
        });
      } catch (error) {
        this.log.warn(
          {
            cogniKey: record.cogniKey,
            externalName: record.externalName,
            code:
              error instanceof AkashTxError
                ? error.code
                : mapConsoleFailure(error, { mutating: false }).code,
          },
          "akash_tx_lease_log_source_skipped"
        );
      }
    }

    if (sources.length === 0) {
      return { sources, token: "", ttlSeconds: 0 };
    }

    const providers = [...new Set(sources.map((s) => s.providerAccount))];
    try {
      const token = await this.console.mintLeaseLogsToken({
        providers,
        ttlSeconds: LEASE_LOG_TOKEN_TTL_SECONDS,
      });
      return { sources, token, ttlSeconds: LEASE_LOG_TOKEN_TTL_SECONDS };
    } catch (error) {
      throw mapConsoleFailure(error, { mutating: false });
    }
  }

  private async describe(
    externalName: string,
    providerAccount?: string,
    record?: AkashTxAllocationRecord
  ): Promise<AkashTxResource> {
    let output: ProvisionOutput;
    try {
      output = await this.console.status({ leaseId: externalName });
    } catch (error) {
      throw mapConsoleFailure(error, { mutating: false });
    }
    // COST_NEVER_DECIDES_OBSERVE (bug.5569): cost evidence is read only while Console says the lease
    // is active (billing), and its failure is logged, never thrown. A closed or rolled-back deployment
    // has no lease, so its cost read threw `ledger_unavailable` on EVERY observe: prod logged 2000+
    // `compute_cost_unavailable` (operation=observe) and every refused release sat ~13 min in
    // `observe_unavailable` before `orphan_suspect`. Same pattern as delete's `.catch`.
    if (record && output.state === "active")
      await this.observeCostBestEffort(record, externalName);
    return resourceFrom(output, providerAccount);
  }

  /** Accounting cannot suppress native truth on either handle-bound or cursor observation. */
  private async observeCostBestEffort(
    record: AkashTxAllocationRecord,
    externalName: string
  ): Promise<void> {
    await this.observeCost(record, externalName).catch((error: unknown) => {
      this.log.warn(
        {
          cogniKey: record.cogniKey,
          nodeId: record.identity.nodeId,
          externalName,
          causeType: costFailureType(error),
        },
        "compute_cost_observation_failed"
      );
    });
  }

  private async withServing(
    observation: AkashTxObservation,
    expectedSourceSha: string | undefined,
    publicHost?: string
  ): Promise<AkashTxObservation> {
    const endpoints = observation.resource?.endpoints ?? [];
    if (!this.probe || !expectedSourceSha || endpoints.length === 0) {
      return observation;
    }
    const serving = await this.probe({
      endpoints,
      expectedSourceSha,
      ...(publicHost ? { publicHost } : {}),
    });
    // task.5153 — a positive host-routed serving proof is the live path's boot_ok. Fire and
    // forget with a per-process cache; exactly-once lives in the DB unique (lease_id, outcome).
    if (serving === true && observation.resource) {
      void this.recordBootOk(observation.resource);
    }
    return { ...observation, serving };
  }

  private async recordBootOk(resource: AkashTxResource): Promise<void> {
    if (!this.outcomes || !resource.providerAccount) return;
    if (this.bootOkRecorded.has(resource.externalName)) return;
    this.bootOkRecorded.add(resource.externalName);
    try {
      await this.outcomes.record({
        computeProvider: "akash",
        providerAccount: resource.providerAccount,
        outcome: "boot_ok",
        leaseId: resource.externalName,
      });
    } catch (error) {
      // BEST_EFFORT: never let outcome IO shade an observation. Allow a later retry.
      this.bootOkRecorded.delete(resource.externalName);
      this.log.warn(
        { externalName: resource.externalName, error: String(error) },
        "akash_tx_boot_ok_write_failed"
      );
    }
  }

  private async readCursor(): Promise<string> {
    try {
      return await this.console.allocationCursor();
    } catch (error) {
      throw mapConsoleFailure(error, { mutating: false });
    }
  }

  private async claim(input: {
    cogniKey: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    spec: ProvisionSpec;
  }): Promise<Awaited<ReturnType<AkashTxAllocationLedgerPort["claim"]>>> {
    try {
      return await this.ledger.claim({
        cogniKey: input.cogniKey,
        workload: input.spec.name,
        environment: input.environment,
        identity: input.identity,
        ...(retainsStorage(input.spec)
          ? { retentionPolicy: "retain" as const }
          : {}),
      });
    } catch (error) {
      throw this.ledgerUnavailable(error, input.cogniKey, "claim");
    }
  }

  private async bindIdentity(input: {
    cogniKey: string;
    environment: string;
    identity: AkashTxWorkloadIdentity;
    retentionPolicy?: "retain";
  }): Promise<
    Awaited<ReturnType<AkashTxAllocationLedgerPort["bindIdentity"]>>
  > {
    try {
      return await this.ledger.bindIdentity({
        cogniKey: input.cogniKey,
        environment: input.environment,
        identity: input.identity,
        ...(input.retentionPolicy
          ? { retentionPolicy: input.retentionPolicy }
          : {}),
      });
    } catch (error) {
      throw this.ledgerUnavailable(error, input.cogniKey, "bindIdentity");
    }
  }

  private async requireStoredHandle(
    cogniKey: string,
    externalName: string,
    operation: "observe" | "create" | "update" | "delete"
  ): Promise<AkashTxAllocationRecord> {
    const record = await this.readLedger(cogniKey);
    if (!record || record.externalName !== externalName) {
      this.log.error(
        {
          cogniKey,
          operation,
          requestedExternalName: externalName,
          ...(record?.externalName
            ? { boundExternalName: record.externalName }
            : {}),
        },
        record
          ? "akash_tx_resource_identity_conflict"
          : "akash_tx_receipt_absent"
      );
      throw new AkashTxError(
        "identity_conflict",
        "durable receipt does not bind this cogniKey to the requested resource"
      );
    }
    return record;
  }

  private async bindCost(
    record: AkashTxAllocationRecord,
    externalName: string
  ): Promise<void> {
    try {
      await this.costStore.bind({
        allocationReceiptId: record.receiptId,
        resource: {
          computeProvider: "akash",
          providerConsumerAccountId: this.providerConsumerAccountId,
          resourceId: externalName,
        },
      });
    } catch (error) {
      throw this.costUnavailable(error, record.cogniKey, "bind");
    }
  }

  private async observeCost(
    record: AkashTxAllocationRecord,
    externalName: string
  ): Promise<void> {
    await this.bindCost(record, externalName);
    try {
      const evidence = await this.costEvidence.observeCost({
        resourceId: externalName,
      });
      await this.costStore.observe({
        allocationReceiptId: record.receiptId,
        evidence,
      });
      this.log.info(
        {
          cogniKey: record.cogniKey,
          nodeId: record.identity.nodeId,
          externalName,
          rateAmount: evidence.rate.amount,
          rateDenom: evidence.rate.denom,
          rateUnit: evidence.rate.unit,
        },
        "compute_cost_observed"
      );
    } catch (error) {
      throw this.costUnavailable(error, record.cogniKey, "observe");
    }
  }

  private async closeCost(record: AkashTxAllocationRecord): Promise<void> {
    try {
      await this.costStore.close({ allocationReceiptId: record.receiptId });
    } catch (error) {
      throw this.costUnavailable(error, record.cogniKey, "close");
    }
  }

  private costUnavailable(
    error: unknown,
    cogniKey: string,
    operation: string
  ): AkashTxError {
    this.log.error(
      {
        cogniKey,
        operation,
        causeType: costFailureType(error),
      },
      "compute_cost_unavailable"
    );
    return new AkashTxError(
      "ledger_unavailable",
      "receipt-linked compute cost state unavailable; retry with the same key"
    );
  }

  /**
   * bug.5115 shape: a refusal that exists only in a status field is invisible. This one is a
   * structured log line FIRST — carrying both the claimed and the bound identity, which is the
   * only pair that explains the refusal — and a stable `identity_conflict` code second.
   */
  private identityConflict(input: {
    cogniKey: string;
    operation: "create" | "update";
    identity: AkashTxWorkloadIdentity;
    environment: string;
    record?: AkashTxAllocationRecord;
  }): AkashTxError {
    const absent = input.record === undefined;
    this.log.error(
      {
        cogniKey: input.cogniKey,
        operation: input.operation,
        ...identityFields(input.identity, input.environment),
        ...(input.record
          ? {
              boundNodeId: input.record.identity.nodeId,
              boundEnvironment: input.record.environment,
              boundCompositeUid: input.record.identity.compositeUid,
              ledgerState: input.record.state,
            }
          : {}),
      },
      absent ? "akash_tx_receipt_absent" : "akash_tx_identity_conflict"
    );
    return new AkashTxError(
      "identity_conflict",
      absent
        ? "no durable receipt binds this cogniKey; refusing to mutate a paid resource that cannot be attributed"
        : "this cogniKey is bound to a different node or environment; refusing to mis-attribute spend"
    );
  }

  private async prepare(cogniKey: string, cursor: string): Promise<void> {
    try {
      await this.ledger.prepare({ cogniKey, allocationCursor: cursor });
    } catch (error) {
      throw this.ledgerUnavailable(error, cogniKey, "prepare");
    }
  }

  private async readLedger(cogniKey: string) {
    try {
      return await this.ledger.read({ cogniKey });
    } catch (error) {
      throw this.ledgerUnavailable(error, cogniKey, "read");
    }
  }

  /** No receipt, no spending: a ledger failure is always a refusal, never a soft path. */
  private ledgerUnavailable(
    error: unknown,
    cogniKey: string,
    operation: string
  ): AkashTxError {
    if (error instanceof AkashTxError) return error;
    const code: AkashTxErrorCode = "ledger_unavailable";
    this.log.error(
      {
        cogniKey,
        operation,
        causeMessage: error instanceof Error ? error.message : "unknown cause",
      },
      "akash_tx_ledger_unavailable"
    );
    return new AkashTxError(code, "allocation ledger unavailable");
  }
}

/**
 * The cell's Postgres keys the operator binds only into the binder (bug.5670). Keep equal to
 * SHARED_POSTGRES_DSN_KEYS in features/node-deploy/node-app-env.ts, which mints them.
 */
const CELL_BINDER_DATABASE_KEYS = [
  "DATABASE_URL",
  "DATABASE_SERVICE_URL",
  "DATABASE_MIGRATION_URL",
] as const;

/** Persistent volumes cannot opt out of retention by omitting a caller flag. */
function retainsStorage(spec: ProvisionSpec): boolean {
  return (
    spec.retentionPolicy === "retain" ||
    spec.services.some((service) => Boolean(service.volumes?.length))
  );
}
