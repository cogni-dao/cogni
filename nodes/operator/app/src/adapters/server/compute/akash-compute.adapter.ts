// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/compute/akash-compute.adapter`
 * Purpose: Akash Console API client implementing ComputeResourcePort — balance read over the
 *   managed (USD-billed) Console wallet PLUS the write half: provision a container workload
 *   (create deployment → screen provider bids → lease → prove boot) (task.5044, task.5051).
 * Scope: HTTPS calls to console-api.akash.network with x-api-key auth (+ unauthenticated
 *   /version probes against the leased workload's own ingress). Does NOT hold a Cosmos
 *   key, sign transactions, or settle on-chain — the Console managed wallet bills the shared
 *   operator account in USD (v0 billing model; vNext = per-spawner pass-through + crypto funding).
 * Invariants:
 *   - PROVIDER_AGNOSTIC: SDL, dseq, bids, uakt/uusdc escrow never escape; callers see only
 *     ComputeBalance / ProvisionSpec / ProvisionOutput. `leaseId` IS the dseq but is opaque
 *     to callers by contract. The private actuator proof seam may read observed definition
 *     bytes; these never enter a public route and opaque env values are not secret proof.
 *   - ADAPTER_SWAPPABLE: implements the provider-blind ComputeResourcePort next to
 *     CherryComputeAdapter; the factory composes them.
 *   - FAIL_LOUD: HTTP / network / timeout / no-bids / boot-SLO failures throw AkashComputeError
 *     with a stable code so callers and the awareness surface observe their own failures.
 *   - AUDITED_PROVIDERS_ONLY (task.5051): the SDL anchors `signedBy.allOf` to the Overclock
 *     audit account and bids are screened on Console provider data (audited + online +
 *     uptime7d > 0.95, no 2σ price underbids; NOT activeLeases — bug.5334) — pure logic in
 *     ./akash-provider-screen. Metadata-read failure fails open (signedBy stays the hard gate).
 *   - BOOT_SLO_OR_CLOSE (task.5051): after lease, the workload must serve `/version` and its
 *     fixed `/readyz` health endpoint within `bootSloMs` (default 5min), or the deployment
 *     is closed (escrow refunds) and the provider is recorded as an SLO failure. The
 *     controller begins any later allocation only from a new durable recovery receipt.
 *   - OUTCOME_STORE_IS_ADVISORY: outcome persistence is best-effort — a store failure never
 *     fails a live provision and never blocks screening (empty history).
 *   - REFUSAL_EVIDENCE_IS_BOUNDED: screening refusal names at most 16 full excluded bidder identities
 *     before clipped diagnostics. Overflow or invalid identities authorize no fallback decision.
 * Side-effects: IO (HTTPS requests to the Akash Console API + workload ingress; provision()
 *   spends real escrow; boot outcomes append to Postgres)
 * Links: ComputeResourcePort (@cogni/ai-tools/capabilities/compute), ./akash-sdl,
 *   ./akash-provider-screen, ./provider-outcome-store,
 *   https://akash.network/docs/api-documentation/console-api/ (endpoints verified against
 *   github.com/akash-network/console apps/api routes), knowledge hub
 *   `akash-provider-quality-mandate`, task.5044, task.5051
 * @internal
 */

import { createHash } from "node:crypto";

import type {
  ComputeBalance,
  ComputeResourcePort,
  ProvisionOutput,
  ProvisionSpec,
  ProvisionState,
} from "@cogni/ai-tools";
import type {
  AkashLeaseLogDescriptor,
  AkashTxAllocationPolicy,
  AkashTxManagedDeploymentDefinition,
  ComputeCostEvidencePort,
  ComputeResourceCostEvidence,
} from "@/ports";
import { makeLogger } from "@/shared/observability";
import {
  type AkashProviderInfo,
  countrySourcesDisagree,
  effectiveCountryCode,
  effectiveProviderPin,
  formatBidRejections,
  formatBidRoster,
  type ProviderOutcomeStats,
  type ScreenableBid,
  type ScreenedBids,
  screenBids,
} from "./akash-provider-screen";
import { type AkashSdlOptions, buildAkashSdl } from "./akash-sdl";
import type { ProviderOutcomeStore } from "./provider-outcome-store";
import {
  type SafeVersionProbeResult,
  safeReadyzProbe,
  safeVersionProbe,
  safeVersionProbeResult,
} from "./safe-version-probe";

const PROVIDER = "akash";
const MICRO = 1_000_000;
/** Lease-log descriptor cache TTL — long enough to amortize polling, short enough that an
 * in-place SDL update's changed service set surfaces within minutes. */
const DESCRIPTOR_CACHE_TTL_MS = 5 * 60_000;
/** Provider-country cache TTL. A declared location is near-static; this only bounds staleness
 * after a provider re-registers, which is rare and non-urgent. */
const PROVIDER_COUNTRY_CACHE_TTL_MS = 30 * 60_000;

/** Overclock Labs audit account — the `signedBy` anchor Console itself screens on. */
export const AKASH_OVERCLOCK_AUDITOR =
  "akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63";

/**
 * Country codes treated as co-located with the shared env substrate (EU; the substrate VM
 * lives in Lithuania — app↔substrate latency is real, ~25ms/call from BE). Preference only,
 * never a filter.
 */
const DEFAULT_SUBSTRATE_COUNTRY_CODES: readonly string[] = [
  "LT",
  "LV",
  "EE",
  "PL",
  "DE",
  "NL",
  "BE",
  "CZ",
  "AT",
  "SK",
  "SE",
  "FI",
  "DK",
  "FR",
  "CH",
];

/** Unauthenticated `/version` probe timeout against the workload's own ingress. */
const PROBE_TIMEOUT_MS = 5_000;

export type BootFailureStage =
  | "status_unavailable"
  | "no_endpoint"
  | "version_unavailable"
  | "source_mismatch"
  | "readiness_unavailable";

export interface AkashComputeAdapterConfig {
  /** Akash Console API key (Settings → API Keys), sent as `x-api-key`. */
  apiKey: string;
  /**
   * Non-secret Akash deployment/escrow consumer pin used only by `observeCost`.
   * Omission keeps legacy read/write compatibility but makes cost evidence fail closed.
   */
  expectedCostConsumerAccountId?: string;
  /** Per-request timeout for reads, in milliseconds. */
  timeoutMs: number;
  /**
   * Timeout for write calls (`/v1/deployments`, `/v1/leases` — on-chain txs that routinely
   * exceed a read budget; an aborted create can orphan a server-side deployment). Default 30s.
   * Also used for the large `/v1/providers` index read.
   */
  writeTimeoutMs?: number;
  /** Legacy requested deposit field; current Console ignores it and owns funding defaults. */
  deployDepositUsd?: number;
  /** How long to wait for provider bids before failing, in ms. */
  bidTimeoutMs?: number;
  /** Settle delay after the first eligible non-preferred bid before leasing, in ms (default 15_000, clamped to [0, bidTimeoutMs]). */
  bidSettleMs?: number;
  /** Bid poll interval in ms. */
  bidPollIntervalMs?: number;
  /**
   * Provider addresses to prefer when leasing (e.g. providers whose egress IPs the shared
   * substrate's firewall allowlists). Strongest ranking signal among screened bids; when
   * none of them bid, the best-ranked screened bid is leased.
   */
  preferredProviders?: readonly string[];
  /**
   * Optional operator-owned provider PIN. A NON-EMPTY list narrows leasing to exactly those
   * accounts. Absent OR EMPTY means NO pin — bids are judged on policy alone
   * (PIN_IS_A_PREFERENCE_NOT_A_GATE in ./akash-provider-screen, story.5050). It used to be a
   * fail-closed boundary where an empty list rejected every bid; it is not one now.
   */
  allowedProviders?: readonly string[];
  /**
   * Country codes ranked as substrate-co-located (latency preference). Defaults to the
   * EU set around the shared substrate.
   */
  preferredCountryCodes?: readonly string[];
  /** Audit-anchor accounts for SDL `signedBy.allOf`. Defaults to the Overclock auditor. */
  auditors?: readonly string[];
  /** Boot SLO: the leased workload must serve `/version` within this window. Default 300s. */
  bootSloMs?: number;
  /** Poll interval while awaiting boot, in ms. Default 10s. */
  bootPollIntervalMs?: number;
  /** Legacy ComputeResourcePort provision sequence bound. The controller does not use it. */
  maxProviderAttempts?: number;
  /** Injected boot-outcome persistence; composition roots choose durable or no-op storage. */
  outcomeStore: ProviderOutcomeStore;
  /**
   * Structural pino subset for advisory-write failures (bug.5128): a
   * compute_provider_outcomes insert failure never fails a live provision, but
   * it must land in logs loudly — silent drops gave provider screening amnesia.
   */
  log?: {
    error(fields: Record<string, unknown>, message: string): void;
    /** Optional: a country-source disagreement is advisory, not a failure (story.5050). */
    warn?(fields: Record<string, unknown>, message: string): void;
  };
  /** SDL pricing knobs (max price per block per service). */
  pricing?: AkashSdlOptions;
  /** API base URL; defaults to the public Console API. */
  baseUrl?: string;
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable sleep for tests; defaults to setTimeout. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Observation clock for exact cost evidence tests. */
  now?: () => Date;
}

/** Console `GET /v1/user/me` (only the field we read). */
interface ConsoleUser {
  id?: string;
}

/** Console `GET /v1/wallets` entry (only the fields we map). */
interface ConsoleWallet {
  id?: number | string;
  address?: string;
  /** Deployment allowance in chain micro-units (uusdc for managed wallets). */
  creditAmount?: number;
  denom?: string;
  isTrialing?: boolean;
}

/** Composite on-chain bid identity — echoed verbatim into the lease call. */
interface ConsoleBidId {
  dseq?: string | number;
  gseq?: number;
  oseq?: number;
  provider?: string;
}

interface ConsoleBid {
  bid?: {
    id?: ConsoleBidId;
    state?: string;
    price?: { denom?: string; amount?: string | number };
  };
}

/** Console `GET /v1/providers` entry (only the quality signals we screen on). */
interface ConsoleProvider {
  owner?: string;
  isAudited?: boolean;
  isOnline?: boolean;
  isValidVersion?: boolean;
  uptime7d?: number;
  leaseCount?: number;
  ipCountryCode?: string | null;
  /** The provider's own signed on-chain location declaration. Preferred over GeoIP. */
  country?: string | null;
  /**
   * The provider's own declaration that it will serve an SDL `accept:` hostname. OPTIONAL on
   * Akash — absent means "did not say", which is NOT the same as `false`.
   */
  featEndpointCustomDomain?: boolean | null;
}

interface ConsoleLease {
  id?: ConsoleBidId & { owner?: string };
  state?: string;
  created_at?: string;
  closed_on?: string;
  price?: { denom?: string; amount?: string };
  status?: {
    uris?: string[];
    services?: Record<
      string,
      {
        uris?: string[];
        observed_generation?: number;
        replicas?: number;
        updated_replicas?: number;
        ready_replicas?: number;
        available_replicas?: number;
        total?: number;
        available?: number;
      }
    >;
    forwarded_ports?: Record<
      string,
      { host?: string; externalPort?: number; proto?: string }[]
    >;
  } | null;
}

interface ConsoleDeploymentDetail {
  deployment?: {
    id?: { owner?: string; dseq?: string | number };
    state?: string;
    hash?: string;
    created_at?: string;
  };
  consoleSettings?: { sdl?: string; manifestVersion?: string };
  leases?: ConsoleLease[];
  escrow_account?: {
    state?: {
      owner?: string;
      state?: string;
      settled_at?: string;
      funds?: { denom?: string; amount?: string }[];
      transferred?: { denom?: string; amount?: string }[];
    };
  };
}

interface ConsoleDeploymentList {
  deployments?: ConsoleDeploymentDetail[];
  pagination?: { hasMore?: boolean; skip?: number; limit?: number };
}

/** Screening inputs loaded once per provision() (both reads are best-effort). */
interface ScreeningContext {
  providers: ReadonlyMap<string, AkashProviderInfo>;
  outcomes: ReadonlyMap<string, ProviderOutcomeStats>;
  /**
   * Node-owned HARD placement requirement for THIS workload (story.5050), threaded here
   * rather than through three call signatures because this struct already IS the screening
   * input bundle. Empty = unconstrained. Unlike the adapter-level latency preference this is
   * per-provision: it comes off the ProvisionSpec, which comes off the node's catalog row.
   */
  requiredCountryCodes: readonly string[];
  /**
   * Whether THIS workload serves a custom hostname, i.e. whether any global expose carries
   * `hosts` (rendered as SDL `accept:`). Per-provision like the country requirement, and for
   * the same reason: it is a property of the workload, not of the marketplace.
   */
  requiresCustomDomain: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Akash Console compute adapter — read + write halves of ComputeResourcePort over the
 * managed-wallet Console API. One shared account funds every workload (v0 billing).
 */
/**
 * A bounded, non-echoing digest of a Console error body.
 *
 * Provider bodies can carry the SDL and resolved secrets, so NO free-text value is ever taken —
 * the pre-existing no-echo guarantee is unchanged. Two things that cannot carry a secret ARE
 * taken: the body's top-level KEY NAMES (schema, not data) and the values of a short allowlist
 * of enum-like identifier fields. `message` is deliberately absent from that allowlist: it is
 * free text and is exactly what the no-echo test forbids.
 *
 * Why take anything at all — "Console request failed with HTTP 422" and nothing else is
 * undiagnosable from logs. poly's candidate-a lane retried that exact deterministic rejection
 * ~1.5x/min for five days against a PAID API, and naming the cause required redeploying the
 * actuator (bug.5247). Key names alone identify which error schema Console returned.
 */
const PROVIDER_DETAIL_VALUE_KEYS = ["code", "error", "type", "reason"] as const;
const PROVIDER_DETAIL_MAX_CHARS = 200;
const PROVIDER_BODY_MAX_CHARS = 2000;

/**
 * ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): the ONLY Console `code` values taken as structured
 * data, never parsed out of a message. A 402 carrying one of them means the managed-wallet account
 * cannot fund a deployment: a funding refusal, the same for every node and provider.
 */
const ACCOUNT_UNFUNDED_CODES: ReadonlySet<string> = new Set([
  "insufficient_balance",
  "payment_required",
]);

/** The bounded digest of an error body plus, for a 402 only, its allowlisted funding `code`. */
interface ProviderDetail {
  readonly text: string | undefined;
  readonly code: string | undefined;
}

async function readProviderDetail(response: Response): Promise<ProviderDetail> {
  const none: ProviderDetail = { text: undefined, code: undefined };
  try {
    const text = (await response.text()).slice(0, PROVIDER_BODY_MAX_CHARS);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return none;
    }
    const record = parsed as Record<string, unknown>;
    const rawCode = record.code;
    const code =
      response.status === 402 &&
      typeof rawCode === "string" &&
      ACCOUNT_UNFUNDED_CODES.has(rawCode)
        ? rawCode
        : undefined;
    const keys = Object.keys(record).sort();
    const parts = keys.length > 0 ? [`keys=${keys.join(",")}`] : [];
    for (const key of PROVIDER_DETAIL_VALUE_KEYS) {
      const value = record[key];
      // Identifier-shaped only. A long or spacey value is prose, not an enum — leave it.
      if (
        typeof value === "string" &&
        value.length <= 48 &&
        /^[\w.:-]+$/.test(value)
      ) {
        parts.push(`${key}=${value}`);
      } else if (typeof value === "number") {
        parts.push(`${key}=${value}`);
      }
    }
    const joined = parts.join(" ");
    return {
      text:
        joined === "" ? undefined : joined.slice(0, PROVIDER_DETAIL_MAX_CHARS),
      code,
    };
  } catch {
    // Unreadable or non-JSON body. Never a reason to fail the request path.
    return none;
  }
}

export class AkashComputeAdapter
  implements ComputeResourcePort, ComputeCostEvidencePort
{
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly writeTimeoutMs: number;
  private readonly deployDepositUsd: number;
  private readonly bidTimeoutMs: number;
  private readonly bidSettleMs: number;
  private readonly bidPollIntervalMs: number;
  private readonly bootSloMs: number;
  private readonly bootPollIntervalMs: number;
  private readonly maxProviderAttempts: number;
  private readonly preferredCountryCodes: readonly string[];
  private readonly outcomeStore: ProviderOutcomeStore;
  private readonly log: {
    error(fields: Record<string, unknown>, message: string): void;
    warn?(fields: Record<string, unknown>, message: string): void;
  };
  private readonly sdlOptions: AkashSdlOptions;
  private readonly now: () => Date;
  /** Provider gateway URIs by owner account — stable identity, cached per process. */
  private readonly hostUriCache = new Map<string, string>();
  /**
   * Screened country by provider account, short-TTL. A provider's declared location changes on
   * the order of never, but the UPDATE path consults it on EVERY reconcile (~60s per workload),
   * and the only read that answers it is the whole `/v1/providers` index — ~1850 entries and
   * several MB. Without this the placement gate would cost one full registry download per
   * workload per minute. Same reasoning as `descriptorCache` below.
   */
  private readonly providerCountryCache = new Map<
    string,
    { country: string | null; expiresAtMs: number }
  >();
  /**
   * Lease-log descriptors by dseq, short-TTL. Coordinates are stable for a lease's life
   * (an in-place SDL update can change `services`, hence the TTL rather than forever), and
   * the pump re-enumerates every poll — without this cache the wallet-writer would spend a
   * Console GET per lease per poll on answers that almost never change.
   */
  private readonly descriptorCache = new Map<
    string,
    { value: AkashLeaseLogDescriptor; expiresAtMs: number }
  >();
  /** Last minted logs JWT, reused for an identical provider set until ~80% of its TTL. */
  private leaseLogsToken?: {
    providersKey: string;
    token: string;
    expiresAtMs: number;
  };

  constructor(private readonly config: AkashComputeAdapterConfig) {
    this.baseUrl = (
      config.baseUrl ?? "https://console-api.akash.network"
    ).replace(/\/$/, "");
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.sleep = config.sleepImpl ?? defaultSleep;
    this.writeTimeoutMs = config.writeTimeoutMs ?? 30_000;
    // Preserve legacy request serialization. Current Console ignores this field:
    // platform defaults and automatic top-ups determine actual escrow/lifetime.
    // Recovery funding therefore needs a separately qualified policy before use.
    this.deployDepositUsd = config.deployDepositUsd ?? 0.5;
    this.bidTimeoutMs = config.bidTimeoutMs ?? 90_000;
    const rawSettleMs = config.bidSettleMs ?? 15_000;
    this.bidSettleMs = Math.max(
      0,
      Math.min(
        this.bidTimeoutMs,
        Number.isFinite(rawSettleMs) ? rawSettleMs : 15_000
      )
    );
    this.bidPollIntervalMs = config.bidPollIntervalMs ?? 3_000;
    this.bootSloMs = config.bootSloMs ?? 300_000;
    this.bootPollIntervalMs = config.bootPollIntervalMs ?? 10_000;
    this.maxProviderAttempts = config.maxProviderAttempts ?? 3;
    this.preferredCountryCodes =
      config.preferredCountryCodes ?? DEFAULT_SUBSTRATE_COUNTRY_CODES;
    this.outcomeStore = config.outcomeStore;
    this.log = config.log ?? makeLogger({ component: "AkashComputeAdapter" });
    this.now = config.now ?? (() => new Date());
    // uakt ceiling per block per service; managed wallets escrow USD but bid in chain denom.
    // signedBy anchors audited-only screening on-chain (AUDITED_PROVIDERS_ONLY).
    this.sdlOptions = {
      ...(config.pricing ?? { pricingDenom: "uakt", pricingAmount: 10_000 }),
      auditors: config.auditors ?? [AKASH_OVERCLOCK_AUDITOR],
    };
  }

  async balances(): Promise<readonly ComputeBalance[]> {
    const me = await this.request<ConsoleUser>("GET", "/v1/user/me");
    const userId = me?.id;
    if (!userId) {
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "Console /v1/user/me returned no user id"
      );
    }
    const wallets = await this.request<ConsoleWallet[]>(
      "GET",
      `/v1/wallets?userId=${encodeURIComponent(userId)}`
    );
    const asOf = new Date().toISOString();
    return (wallets ?? []).map((wallet) => ({
      provider: PROVIDER,
      accountId: String(wallet.address ?? wallet.id ?? "unknown"),
      // Managed wallets denominate the allowance in USD micro-units (`uact`/`uusdc`); a
      // self-custody `uakt` allowance is AKT. Any other denom is surfaced verbatim rather
      // than silently mislabeled as USD.
      currency: currencyForDenom(wallet.denom),
      remaining: Number(wallet.creditAmount ?? 0) / MICRO,
      asOf,
      estimatedDaysRemaining: null,
    }));
  }

  /**
   * Legacy ComputeResourcePort compatibility path. The controller never calls this method;
   * it uses provisionWithAllocation so every allocation/recovery has its own durable receipt.
   */
  async provision(p: {
    env: string;
    spec: ProvisionSpec;
  }): Promise<ProvisionOutput> {
    const sdl = buildAkashSdl(p.spec, this.sdlOptions);
    const screening = this.withPlacement(
      await this.loadScreeningContext(),
      p.spec
    );
    const tried = new Set<string>();
    let finalBootFailureStage: BootFailureStage = "status_unavailable";
    for (let attempt = 1; attempt <= this.maxProviderAttempts; attempt++) {
      const result = await this.provisionOnce(
        sdl,
        p.spec.name,
        undefined,
        screening,
        tried,
        undefined,
        retainsStorage(p.spec)
      );
      if (result.kind === "ok") return result.output;
      finalBootFailureStage = result.stage;
      if (!isProviderAttributableBootFailure(result.stage)) break;
      // slo_failed: provider recorded + excluded; loop to redeploy on the next one.
    }
    throw new AkashComputeError(
      "BOOT_SLO_TIMEOUT",
      `workload failed boot proof within ${this.bootSloMs}ms on ${tried.size} screened provider(s) ` +
        `[${[...tried].join(", ")}]; giving up after ${this.maxProviderAttempts} attempts ` +
        "(deployments closed, escrow refunding)",
      undefined,
      finalBootFailureStage
    );
  }

  /**
   * Controller-owned create: allocate exactly one dseq, durably publish it, then converge.
   * Provider retries belong to the level reconciler so every paid allocation has a receipt.
   */
  async provisionWithAllocation(
    p: {
      env: string;
      spec: ProvisionSpec;
      expectedSourceSha: string;
      idempotencyKey: string;
    },
    onAllocated: (resource: ProvisionOutput) => Promise<void>
  ): Promise<ProvisionOutput> {
    void p.env;
    void p.idempotencyKey;
    const sdl = buildAkashSdl(p.spec, this.sdlOptions);
    const result = await this.provisionOnce(
      sdl,
      p.spec.name,
      p.expectedSourceSha,
      this.withPlacement(await this.loadScreeningContext(), p.spec),
      new Set<string>(),
      onAllocated,
      retainsStorage(p.spec)
    );
    if (result.kind === "ok") return result.output;
    throw new AkashComputeError(
      "BOOT_SLO_TIMEOUT",
      "allocated workload did not satisfy the boot SLO and was closed",
      undefined,
      result.stage
    );
  }

  /** Opaque high-water mark used to recover an allocation whose POST response was lost. */
  async allocationCursor(): Promise<string> {
    const deployments = await this.listAllDeployments();
    let max = -1n;
    for (const item of deployments) {
      const raw = item.deployment?.id?.dseq;
      if (raw === undefined || !/^\d+$/.test(String(raw))) continue;
      const value = BigInt(String(raw));
      if (value > max) max = value;
    }
    return max.toString();
  }

  /**
   * Adopt only a unique post-baseline allocation, and say EXPLICITLY which of the three
   * possible worlds the wallet is in. The actuator is the sole wallet writer; manual/route
   * writes invalidate proof and intentionally force fail-closed ambiguity.
   *
   * bug.5192: this used to return `null` for "no post-baseline deployment", which the caller
   * could only read as "a paid allocation may exist and was not found" — an unresolvable
   * state that held the wallet-global writer slot forever (33h of fleet-wide create outage
   * from ONE crashed create). `null` conflated two worlds that are BOTH settled:
   *   - the transaction never landed, and
   *   - it landed and was already closed + refunded (Console's deployment list enumerates
   *     LIVE deployments; a closed one drops out of it entirely).
   * Neither is billing, so neither warrants fail-closed. Only a LIVE allocation we cannot
   * attribute does — and that is `ambiguous`.
   */
  async findAllocationSince(cursor: string): Promise<AkashAllocationProbe> {
    if (!/^-?\d+$/.test(cursor)) {
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "invalid allocation cursor"
      );
    }
    const baseline = BigInt(cursor);
    const candidates = (await this.listAllDeployments())
      // Defensive: today Console's list returns live deployments only, but a closed one
      // appearing here must never count as live spend — closed is settled by definition.
      .filter((item) => item.deployment?.state !== "closed")
      .map((item) => item.deployment?.id?.dseq)
      .filter(
        (value): value is string | number =>
          value !== undefined && /^\d+$/.test(String(value))
      )
      .map((value) => String(value))
      .filter((value) => BigInt(value) > baseline);
    const unique = [...new Set(candidates)];
    if (unique.length === 0) return { outcome: "settled" };
    if (unique.length > 1) {
      return { outcome: "ambiguous", dseqs: unique };
    }
    return {
      outcome: "adopted",
      output: await this.status({ leaseId: unique[0] as string }),
    };
  }

  /**
   * Screened country for one provider account, or null when the registry did not resolve it.
   * Reuses the SAME `effectiveCountryCode` resolution the bid screen uses (declared attribute
   * first, GeoIP as fallback) so the update gate and the bid gate can never disagree about
   * where a provider is.
   */
  async providerCountry(providerAccount: string): Promise<string | null> {
    const cached = this.providerCountryCache.get(providerAccount);
    if (cached && cached.expiresAtMs > this.now().getTime())
      return cached.country;
    const list = await this.request<ConsoleProvider[]>(
      "GET",
      "/v1/providers",
      undefined,
      this.writeTimeoutMs
    ).catch(() => undefined);
    // A FAILED read is never cached: the caller treats `null` as "cannot evaluate" and waves the
    // update through, so caching it would extend one hiccup into 30 minutes of an unenforced gate.
    if (!list) return null;
    const hit = list.find((p) => p.owner === providerAccount);
    const country = hit
      ? effectiveCountryCode({
          declared: hit.country,
          geoIp: hit.ipCountryCode,
        })
      : null;
    this.providerCountryCache.set(providerAccount, {
      country,
      expiresAtMs: this.now().getTime() + PROVIDER_COUNTRY_CACHE_TTL_MS,
    });
    return country;
  }

  async status(p: { leaseId: string }): Promise<ProvisionOutput> {
    const detail = await this.request<ConsoleDeploymentDetail>(
      "GET",
      `/v1/deployments/${encodeURIComponent(p.leaseId)}`
    );
    return provisionOutputFromDetail(p.leaseId, detail);
  }

  /** Private, read-only observation of the managed definition. Values may be opaque. */
  async readManagedDefinition(input: {
    leaseId: string;
  }): Promise<AkashTxManagedDeploymentDefinition> {
    if (!/^[0-9]+$/.test(input.leaseId))
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "managed definition requires one paid handle"
      );
    const detail = await this.request<ConsoleDeploymentDetail>(
      "GET",
      `/v1/deployments/${encodeURIComponent(input.leaseId)}`
    );
    const active = (detail?.leases ?? []).filter(
      (lease) => lease.state === "active"
    );
    const lease = active[0];
    const sdl = detail?.consoleSettings?.sdl;
    const consoleVersion = detail?.consoleSettings?.manifestVersion;
    const chainVersion = detail?.deployment?.hash;
    const digest = (value: unknown): value is string =>
      typeof value === "string" &&
      /^[A-Za-z0-9+/]{43}=$/.test(value) &&
      Buffer.from(value, "base64").length === 32 &&
      Buffer.from(value, "base64").toString("base64") === value;
    if (
      String(detail?.deployment?.id?.dseq) !== input.leaseId ||
      !this.config.expectedCostConsumerAccountId ||
      detail?.deployment?.id?.owner !==
        this.config.expectedCostConsumerAccountId ||
      detail?.deployment?.state !== "active" ||
      active.length !== 1 ||
      String(lease?.id?.dseq) !== input.leaseId ||
      !lease?.id?.provider ||
      typeof sdl !== "string" ||
      !sdl.length ||
      Buffer.byteLength(sdl, "utf8") > 256 * 1024 ||
      !digest(consoleVersion) ||
      !digest(chainVersion) ||
      consoleVersion !== chainVersion
    )
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "active paid definition and current manifest identity unavailable"
      );
    const services = Object.entries(lease.status?.services ?? {}).map(
      ([name, service]) => {
        const value = {
          name,
          observedGeneration: service.observed_generation,
          replicas: service.replicas,
          updatedReplicas: service.updated_replicas,
          readyReplicas: service.ready_replicas,
          availableReplicas: service.available_replicas,
          total: service.total,
          available: service.available,
        };
        const fields = [
          value.observedGeneration,
          value.replicas,
          value.updatedReplicas,
          value.readyReplicas,
          value.availableReplicas,
          value.total,
          value.available,
        ];
        if (
          !name ||
          fields.some(
            (count) =>
              typeof count !== "number" ||
              !Number.isSafeInteger(count) ||
              count < 0
          )
        )
          throw new AkashComputeError(
            "UNEXPECTED_SHAPE",
            "provider rollout observation incomplete"
          );
        return {
          name,
          observedGeneration: Number(value.observedGeneration),
          replicas: Number(value.replicas),
          updatedReplicas: Number(value.updatedReplicas),
          readyReplicas: Number(value.readyReplicas),
          availableReplicas: Number(value.availableReplicas),
          total: Number(value.total),
          available: Number(value.available),
        };
      }
    );
    if (services.length === 0 || services.length > 32)
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "provider rollout observation absent"
      );
    return {
      observedAt: this.now().toISOString(),
      leaseId: input.leaseId,
      ownerAccount: this.config.expectedCostConsumerAccountId,
      providerAccount: lease.id.provider,
      providerSdl: sdl,
      providerSdlSha256: createHash("sha256").update(sdl).digest("hex"),
      consoleManifestVersion: consoleVersion,
      chainManifestVersion: chainVersion,
      services,
    };
  }

  /** Exact chain-native cost evidence. No fiat conversion or payer inference occurs here. */
  async observeCost(input: {
    resourceId: string;
  }): Promise<ComputeResourceCostEvidence> {
    const detail = await this.request<ConsoleDeploymentDetail>(
      "GET",
      `/v1/deployments/${encodeURIComponent(input.resourceId)}`
    );
    return costEvidenceFromDetail(
      input.resourceId,
      detail,
      this.now(),
      this.config.expectedCostConsumerAccountId
    );
  }

  /** Update an existing deployment in place; Console keeps the same opaque resource id. */
  async update(p: {
    resourceId: string;
    env: string;
    spec: ProvisionSpec;
    expectedSourceSha: string;
    idempotencyKey: string;
  }): Promise<ProvisionOutput> {
    // Console exposes no idempotency-key field. The controller persists this key before IO
    // and blocks replay on an unknown outcome; known-handle PUT itself is idempotent.
    void p.env;
    void p.idempotencyKey;
    await this.updateAllocated({ resourceId: p.resourceId, spec: p.spec });
    return this.awaitBootServing(p.resourceId, p.expectedSourceSha);
  }

  /**
   * sha256 hex of the exact SDL bytes `updateAllocated` would PUT for this spec — same render,
   * same pricing options. Pure and deterministic, so the actuator can compare it to the receipt's
   * last-applied hash and skip a byte-identical re-PUT (bug.5238): Console re-triggers a provider
   * redeploy on EVERY PUT, and re-deploying a not-yet-serving node denies it a stable window.
   * Kept here, next to `buildAkashSdl` + `sdlOptions`, so SDL construction never crosses the port.
   */
  private allocationOptions(policy?: AkashTxAllocationPolicy): AkashSdlOptions {
    if (!policy) return this.sdlOptions;
    if (
      policy.pricingDenom !== "uact" ||
      policy.pricingAmount !== 100 ||
      policy.initialEscrowUsd !== 0.5
    )
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "invalid recovery allocation policy"
      );
    // Operation-native policy is independently owned; legacy uakt is not comparable.
    return {
      ...this.sdlOptions,
      pricingDenom: policy.pricingDenom,
      pricingAmount: policy.pricingAmount,
    };
  }

  sdlHash(
    spec: ProvisionSpec,
    allocationPolicy?: AkashTxAllocationPolicy
  ): string {
    return createHash("sha256")
      .update(buildAkashSdl(spec, this.allocationOptions(allocationPolicy)))
      .digest("hex");
  }

  /**
   * In-place SDL replacement on a handle we already own. Spends no new escrow and mints no
   * new handle, so it needs no allocation receipt. The PUT is idempotent for the ESCROW/HANDLE,
   * but NOT on the provider: Console re-triggers a redeploy on every PUT regardless of whether
   * the SDL changed, so the caller (actuator) must hash-gate an identical re-PUT — see `sdlHash`
   * and bug.5238. Returns as soon as Console accepts it; convergence is the caller's level problem.
   */
  async updateAllocated(p: {
    resourceId: string;
    spec: ProvisionSpec;
  }): Promise<void> {
    const sdl = buildAkashSdl(p.spec, this.sdlOptions);
    await this.request<ConsoleDeploymentDetail>(
      "PUT",
      `/v1/deployments/${encodeURIComponent(p.resourceId)}`,
      { data: { sdl } },
      this.writeTimeoutMs
    );
  }

  async release(p: { leaseId: string }): Promise<void> {
    await this.request(
      "DELETE",
      `/v1/deployments/${encodeURIComponent(p.leaseId)}`,
      undefined,
      this.writeTimeoutMs
    );
  }

  /** Read-only lease coordinates + service names for provider log reads (bug.5240). */
  async leaseLogDescriptor(p: {
    leaseId: string;
  }): Promise<AkashLeaseLogDescriptor> {
    const cached = this.descriptorCache.get(p.leaseId);
    if (cached && cached.expiresAtMs > this.now().getTime()) {
      return cached.value;
    }
    const detail = await this.request<ConsoleDeploymentDetail>(
      "GET",
      `/v1/deployments/${encodeURIComponent(p.leaseId)}`
    );
    const leases = detail?.leases ?? [];
    // ACTIVE_LEASE_ONLY (task.5420): no `?? leases[0]` fallback. A closed lease's coordinates
    // are a dead log source; `state` below says why there is none, and the actuator skips it.
    const lease = leases.find((l) => l.state === "active");
    const owner =
      typeof lease?.id?.provider === "string" ? lease.id.provider : undefined;
    const descriptor: AkashLeaseLogDescriptor = {
      gseq: typeof lease?.id?.gseq === "number" ? lease.id.gseq : 1,
      oseq: typeof lease?.id?.oseq === "number" ? lease.id.oseq : 1,
      ...(owner ? { providerAccount: owner } : {}),
      ...(owner
        ? await this.providerHostUri(owner).then((uri) =>
            uri ? { providerHostUri: uri } : {}
          )
        : {}),
      services: Object.keys(lease?.status?.services ?? {}),
      state: mapState(detail?.deployment?.state, leases),
    };
    // Cache only a settled answer: an active lease that lists its services, or a closed one
    // (terminal: it never gains a log source). A pending lease is booting; caching it would hide its
    // boot logs for the whole TTL. An active lease whose status lists no services yet is the same
    // boot window: the pump has nothing to label its logs with, so caching `services: []` would keep
    // every emitter unmatched for the whole TTL (task.5490, hub `lease-log-forwarding-design`).
    if (
      (descriptor.state === "active" && descriptor.services.length > 0) ||
      descriptor.state === "closed"
    ) {
      this.descriptorCache.set(p.leaseId, {
        value: descriptor,
        expiresAtMs: this.now().getTime() + DESCRIPTOR_CACHE_TTL_MS,
      });
    }
    return descriptor;
  }

  /**
   * Logs-scoped granular JWT (AEP-64) over the managed wallet. The narrowest read capability
   * the provider accepts — it can tail lease logs on the named providers and nothing else.
   */
  async mintLeaseLogsToken(p: {
    providers: readonly string[];
    ttlSeconds: number;
  }): Promise<string> {
    const providersKey = [...p.providers].sort().join(",");
    const nowMs = this.now().getTime();
    if (
      this.leaseLogsToken &&
      this.leaseLogsToken.providersKey === providersKey &&
      this.leaseLogsToken.expiresAtMs > nowMs
    ) {
      return this.leaseLogsToken.token;
    }
    const minted = await this.request<{ token?: string }>(
      "POST",
      "/v1/create-jwt-token",
      {
        data: {
          ttl: p.ttlSeconds,
          leases: {
            access: "granular",
            permissions: p.providers.map((provider) => ({
              provider,
              access: "scoped",
              scope: ["logs"],
            })),
          },
        },
      }
    );
    if (!minted?.token) {
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "Console create-jwt-token returned no token"
      );
    }
    // Reuse until 80% of the TTL: a consumer that got this token still has ≥20% of its
    // life to spend it, and the wallet-writer stops minting once per caller poll.
    this.leaseLogsToken = {
      providersKey,
      token: minted.token,
      expiresAtMs: nowMs + p.ttlSeconds * 800,
    };
    return minted.token;
  }

  /**
   * Provider gateway base URI, cached for the process lifetime — a hostUri is DNS-stable
   * infrastructure identity, and a restart is the refresh path.
   */
  private async providerHostUri(owner: string): Promise<string | undefined> {
    const cached = this.hostUriCache.get(owner);
    if (cached) return cached;
    const provider = await this.request<{
      hostUri?: string;
      host_uri?: string;
    }>("GET", `/v1/providers/${encodeURIComponent(owner)}`).catch(
      () => undefined
    );
    const uri = provider?.hostUri ?? provider?.host_uri;
    if (typeof uri === "string" && uri.length > 0) {
      this.hostUriCache.set(owner, uri);
      return uri;
    }
    return undefined;
  }

  private async listAllDeployments(): Promise<ConsoleDeploymentDetail[]> {
    const deployments: ConsoleDeploymentDetail[] = [];
    // Console's spec caps `limit` at 100 ("Deployments per page, at most 100" —
    // GET /v1/doc, 2026-09-18); 1000 draws HTTP 400 on every call, which killed the
    // create path inside readCursor for three straight lane activations (task.5132:
    // akash_tx_http_op_failed provider_rejected "Console request failed with HTTP 400").
    const limit = 100;
    for (let skip = 0; ; skip += limit) {
      const page = await this.request<ConsoleDeploymentList>(
        "GET",
        `/v1/deployments?skip=${skip}&limit=${limit}`,
        undefined,
        this.writeTimeoutMs
      );
      deployments.push(...(page?.deployments ?? []));
      if (!page?.pagination?.hasMore) return deployments;
    }
  }

  /**
   * One create→screen→lease→boot-SLO pass. Terminal failures (no bids, HTTP errors) close
   * the deployment and throw dseq-tagged; an SLO miss closes + records and returns
   * `slo_failed` so the caller can retry the next provider.
   */
  private async provisionOnce(
    sdl: string,
    workload: string,
    expectedSourceSha: string | undefined,
    screening: ScreeningContext,
    tried: Set<string>,
    onAllocated?: (resource: ProvisionOutput) => Promise<void>,
    retainStorage = false
  ): Promise<
    | { kind: "ok"; output: ProvisionOutput }
    | { kind: "slo_failed"; stage: BootFailureStage }
  > {
    const { dseq, provider } = await this.createAndLease(
      sdl,
      screening,
      tried,
      onAllocated,
      retainStorage
    );

    // Boot SLO: the lease is paying from here — the workload must PROVE registry egress by
    // serving /version plus fixed /readyz before the deadline, or the lease closes.
    // Only provider-attributable endpoint/version failures count against the provider.
    const leasedAt = Date.now();
    try {
      const output = await this.awaitBootServing(
        String(dseq),
        expectedSourceSha
      );
      await this.recordOutcome({
        computeProvider: PROVIDER,
        providerAccount: provider,
        outcome: "boot_ok",
        leaseId: String(dseq),
        workload,
        bootSeconds: Math.round((Date.now() - leasedAt) / 1000),
      });
      return { kind: "ok", output };
    } catch (error) {
      if (
        error instanceof AkashComputeError &&
        error.code === "BOOT_SLO_TIMEOUT"
      ) {
        if (retainStorage) {
          throw new AkashComputeError(
            "ALLOCATION_OUTCOME_UNKNOWN",
            `retained deployment ${dseq} did not satisfy boot proof; allocation preserved for audited recovery`
          );
        }
        await this.release({ leaseId: String(dseq) }).catch(() => {
          // best-effort close; the SLO strike below is what must land
        });
        const stage = error.bootFailureStage ?? "status_unavailable";
        if (isProviderAttributableBootFailure(stage)) {
          await this.recordOutcome({
            computeProvider: PROVIDER,
            providerAccount: provider,
            outcome: "slo_timeout",
            leaseId: String(dseq),
            workload,
            detail: `boot proof incomplete within ${this.bootSloMs}ms`,
          });
          tried.add(provider);
        }
        return {
          kind: "slo_failed",
          stage,
        };
      }
      throw error;
    }
  }

  /**
   * The irreducible paid transaction: create the deployment (escrow opens), publish the
   * allocated handle through `onAllocated` BEFORE any further IO, screen bids, and lease.
   * Returns as soon as the lease exists — boot convergence is the caller's level problem
   * (task.5095: the caller — today the node-deploy sequencer through the actuator — owns
   * retry/backoff/readiness; this call owns only the tx).
   */
  async allocateAndLease(p: {
    spec: ProvisionSpec;
    allocationPolicy?: AkashTxAllocationPolicy;
    /**
     * Durably publish the allocated handle. A throw here closes the deployment: an
     * unrecorded dseq is a paid lease nobody can ever find.
     */
    onAllocated?: (leaseId: string) => Promise<void>;
    /**
     * Ledger-derived tried set for this generation's attempt family (task.5153).
     * The caller re-invokes create per recovery attempt, so anything in-memory here
     * is empty on every call — which re-picked the same dead provider on every
     * bounded-recovery attempt. The caller derives this from allocation receipts.
     */
    excludedProviders?: ReadonlySet<string>;
    /**
     * Caller allowlist (task.5405), INTERSECTED with the configured allowlist. Only ever narrows.
     */
    allowedProviders?: ReadonlySet<string>;
  }): Promise<{ leaseId: string; providerAccount: string }> {
    const sdl = buildAkashSdl(
      p.spec,
      this.allocationOptions(p.allocationPolicy)
    );
    const { dseq, provider } = await this.createAndLease(
      sdl,
      this.withPlacement(await this.loadScreeningContext(), p.spec),
      new Set<string>(p.excludedProviders ?? []),
      p.onAllocated
        ? async (resource) => {
            await p.onAllocated?.(resource.leaseId);
          }
        : undefined,
      retainsStorage(p.spec),
      p.allocationPolicy,
      p.allowedProviders
    );
    return { leaseId: String(dseq), providerAccount: provider };
  }

  /**
   * Pre-spend check (task.5405): why a caller `allowProviders` can NEVER be satisfied against this
   * client's configured allowlist, or undefined when it can. Lets the actuator refuse BEFORE it claims
   * the wallet slot or opens an escrow.
   */
  providerPinRefusal(allow: ReadonlySet<string>): string | undefined {
    const effective = effectiveProviderPin(this.config.allowedProviders, allow);
    return "refusal" in effective ? effective.refusal : undefined;
  }

  /**
   * Create → publish handle → screen → lease. Unleased failures close with readback.
   * Retained storage is never automatically closed once lease submission starts;
   * an uncertain outcome remains recoverable through the same durable receipt.
   */
  private async createAndLease(
    sdl: string,
    screening: ScreeningContext,
    tried: Set<string>,
    onAllocated?: (resource: ProvisionOutput) => Promise<void>,
    retainStorage = false,
    allocationPolicy?: AkashTxAllocationPolicy,
    callerAllowed?: ReadonlySet<string>
  ): Promise<{ dseq: string; provider: string }> {
    const created = await this.request<{ dseq?: string; manifest?: unknown }>(
      "POST",
      "/v1/deployments",
      {
        data: {
          sdl,
          deposit: allocationPolicy?.initialEscrowUsd ?? this.deployDepositUsd,
        },
      },
      this.writeTimeoutMs
    );
    const dseq = created?.dseq;
    if (!dseq) {
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        "Console POST /v1/deployments returned no dseq"
      );
    }

    if (onAllocated) {
      try {
        await onAllocated({
          provider: PROVIDER,
          leaseId: String(dseq),
          state: "pending",
          endpoints: [],
        });
      } catch {
        // bug.5192: this is the exact path that wedged production for 33h. The deployment is
        // closed here, but the caller's durable receipt still holds the wallet-global writer
        // slot — so the close MUST be proven and reported, or nothing can ever settle it.
        const rolledBack = await this.closeAndVerify(String(dseq));
        throw new AkashComputeError(
          "UNEXPECTED_SHAPE",
          rolledBack
            ? `controller could not persist the allocated deployment handle; deployment ${dseq} closed and verified closed`
            : `controller could not persist the allocated deployment handle; deployment ${dseq} could NOT be proven closed`,
          undefined,
          undefined,
          rolledBack ? String(dseq) : undefined
        );
      }
    }

    // Before leasing there can be no provider data. After submission begins, an
    // error may hide a live stateful lease and cannot authorize its destruction.
    let leaseAttempted = false;
    let provider: string;
    try {
      if (created?.manifest === undefined) {
        throw new AkashComputeError(
          "UNEXPECTED_SHAPE",
          "Console POST /v1/deployments returned no manifest"
        );
      }
      const bid = await this.awaitScreenedBid(
        dseq,
        screening,
        tried,
        allocationPolicy,
        callerAllowed
      );
      provider = String(bid.provider);
      leaseAttempted = true;
      await this.request(
        "POST",
        "/v1/leases",
        {
          manifest: created.manifest,
          leases: [
            {
              dseq: String(bid.dseq ?? dseq),
              gseq: bid.gseq ?? 1,
              oseq: bid.oseq ?? 1,
              provider: bid.provider,
            },
          ],
        },
        this.writeTimeoutMs
      );
    } catch (error) {
      if (retainStorage && leaseAttempted) {
        throw new AkashComputeError(
          "ALLOCATION_OUTCOME_UNKNOWN",
          `retained deployment ${dseq} lease submission failed or was not acknowledged; allocation preserved for observation`
        );
      }
      // The close is best-effort, but WHETHER it closed is not: a verified close is the only
      // evidence that lets the caller settle its receipt and release the wallet slot instead
      // of holding it against spend that no longer exists (bug.5192).
      const rolledBack = await this.closeAndVerify(String(dseq));
      if (error instanceof AkashComputeError) {
        throw new AkashComputeError(
          error.code,
          rolledBack
            ? `${error.message} (deployment ${dseq} closed, escrow refunding)`
            : `${error.message} (deployment ${dseq} close UNVERIFIED)`,
          error.httpStatus,
          error.bootFailureStage,
          rolledBack ? String(dseq) : undefined
        );
      }
      throw error;
    }

    return { dseq: String(dseq), provider };
  }

  /**
   * CLOSE_BEFORE_CLEAR, at the transaction boundary (bug.5189's doctrine, bug.5192's need):
   * close the deployment, then INDEPENDENTLY re-read Console and require the read-back to say
   * it is closed. A 200 from DELETE is not proof; only the re-read is.
   *
   * Returns true ONLY when nothing can still be billing under this dseq. Every failure —
   * DELETE error, read error, or a deployment that still reads `active` — returns false, which
   * keeps the caller's receipt held and hands the case to the stale-allocation sweeper. A
   * wedged receipt is recoverable; a silently-cleared receipt over a live lease is not.
   */
  private async closeAndVerify(dseq: string): Promise<boolean> {
    try {
      await this.release({ leaseId: dseq });
    } catch {
      // Fall through: the deployment may already be closed, which the read-back settles.
    }
    try {
      const detail = await this.request<ConsoleDeploymentDetail>(
        "GET",
        `/v1/deployments/${encodeURIComponent(dseq)}`
      );
      return detail?.deployment?.state === "closed";
    } catch (error) {
      // Console has no such deployment: nothing exists to bill.
      return (
        error instanceof AkashComputeError &&
        error.code === "HTTP_ERROR" &&
        error.httpStatus === 404
      );
    }
  }

  /**
   * Poll `/v1/bids`, screen each wave (quality filter + blacklist + price-outlier + ranking
   * in ./akash-provider-screen), and pick a provider. A preferred provider
   * that passes screening leases immediately; otherwise the window runs out and the
   * best-ranked screened bid wins. NO_BIDS when zero bids ever arrive; NO_ELIGIBLE_BIDS when
   * bids arrived but screening rejected them all.
   */
  private async awaitScreenedBid(
    dseq: string,
    screening: ScreeningContext,
    tried: ReadonlySet<string>,
    allocationPolicy?: AkashTxAllocationPolicy,
    callerAllowed?: ReadonlySet<string>
  ): Promise<ConsoleBidId> {
    const deadline = Date.now() + this.bidTimeoutMs;
    const preferred = this.config.preferredProviders ?? [];
    // An EMPTY configured list collapses to `undefined` == no pin. Spelled out because `[]`
    // is TRUTHY: the old `config.allowedProviders ? new Set(...)` turned an empty list into
    // an empty Set, i.e. "no provider is permitted", which refused every bid in silence.
    // task.5405: the caller's `allowProviders` can only NARROW the configured pin (never widen it).
    // An empty intersection was already refused by `providerPinRefusal` before anything was paid; if
    // it reaches here anyway, fail loudly instead of screening against the wider set.
    const effective = effectiveProviderPin(
      this.config.allowedProviders,
      callerAllowed
    );
    if ("refusal" in effective)
      throw new AkashComputeError("NO_ELIGIBLE_BIDS", effective.refusal);
    const allowed = effective.pin;
    let sawAnyBid = false;
    let firstEligibleAt: number | undefined;
    // Carried out of the loop so NO_ELIGIBLE_BIDS can name WHICH filter refused everything.
    // Three independent filters can each empty the set; a static reason list sent operators
    // hunting the wrong one for a full bid window.
    let lastRejections: ScreenedBids["rejections"] = {};
    let lastRoster: ScreenedBids["roster"] = [];
    for (;;) {
      const bids = await this.request<ConsoleBid[]>(
        "GET",
        `/v1/bids?dseq=${encodeURIComponent(dseq)}`
      );
      const open = (bids ?? []).filter(
        (b) => b.bid?.id?.provider && (b.bid?.state ?? "open") === "open"
      );
      sawAnyBid = sawAnyBid || open.length > 0;
      const byProvider = new Map<string, ConsoleBidId>();
      const screenable: ScreenableBid[] = [];
      for (const b of open) {
        const id = b.bid?.id;
        const owner = id?.provider;
        if (!id || !owner) continue;
        if (allocationPolicy) {
          const price = b.bid?.price;
          const amount = price?.amount;
          // Cosmos decimal has up to 18 fractional digits; compare native units exactly.
          if (
            price?.denom !== allocationPolicy.pricingDenom ||
            typeof amount !== "string" ||
            !/^(0|[1-9][0-9]{0,29})(\.[0-9]{1,18})?$/.test(amount)
          )
            continue;
          const [whole = "0", fractional = ""] = amount.split(".");
          const native =
            BigInt(whole) * 10n ** 18n + BigInt(fractional.padEnd(18, "0"));
          if (
            native <= 0n ||
            native > BigInt(allocationPolicy.pricingAmount) * 10n ** 18n
          )
            continue;
        }
        byProvider.set(owner, id);
        screenable.push({
          provider: owner,
          priceAmount: Number(b.bid?.price?.amount ?? Number.POSITIVE_INFINITY),
        });
      }
      const { ranked, rejections, roster } = screenBids({
        bids: screenable,
        requiresCustomDomain: screening.requiresCustomDomain,
        providers: screening.providers,
        outcomes: screening.outcomes,
        preferredProviders: preferred,
        preferredCountryCodes: this.preferredCountryCodes,
        requiredCountryCodes: screening.requiredCountryCodes,
        allowedProviders: allowed,
        excludedProviders: tried,
        nowMs: Date.now(),
      });
      lastRejections = rejections;
      lastRoster = roster;
      const best = ranked[0];
      // A preferred provider that survived screening wins immediately; anyone else
      // waits out bidSettleMs so late competitive bids can arrive without burning the
      // full bidTimeoutMs when preferred providers are offline (task.5518).
      if (best && preferred.includes(best.provider)) {
        const id = byProvider.get(best.provider);
        if (id) return id;
      }
      const now = Date.now();
      if (best) {
        firstEligibleAt ??= now;
        if (now - firstEligibleAt >= this.bidSettleMs) {
          const id = byProvider.get(best.provider);
          if (id) return id;
        }
      } else {
        firstEligibleAt = undefined;
      }
      if (now >= deadline) {
        if (best) {
          const id = byProvider.get(best.provider);
          if (id) return id;
        }
        if (sawAnyBid) {
          // Decision evidence precedes the diagnostic roster. Caller exclusions are bounded
          // by the paid wire (16); overflow or malformed native identities carry no authority.
          // Full addresses avoid the diagnostic roster's lossy address elision.
          const excludedBidders = [
            ...new Set(
              lastRoster
                .filter((r) => r.rejection === "already_tried")
                .map((r) => r.provider)
            ),
          ];
          const excludedEvidence =
            excludedBidders.length <= 16 &&
            excludedBidders.every((p) => /^akash1[0-9a-z]{38}$/u.test(p))
              ? JSON.stringify(excludedBidders)
              : "overflow";
          throw new AkashComputeError(
            "NO_ELIGIBLE_BIDS",
            `none passed provider screening [excluded-bidders-v1:${excludedEvidence}] ` +
              `bids arrived for dseq ${dseq.slice(0, 80)} ` +
              `[refused: ${formatBidRejections(lastRejections)}]` +
              // The roster names the ADDRESSES so a dry auction is actionable without
              // re-running it: counts alone cannot tell "nobody eligible bid" from
              // "we refused the provider we were waiting for" (story.5050).
              ` [bids: ${formatBidRoster(lastRoster).slice(0, 600)}]` +
              (screening.requiredCountryCodes.length > 0
                ? ` (required placement countries: ${screening.requiredCountryCodes.join(", ")})`
                : "")
          );
        }
        throw new AkashComputeError(
          "NO_BIDS",
          `no provider bids for dseq ${dseq} within ${this.bidTimeoutMs}ms`
        );
      }
      await this.sleep(this.bidPollIntervalMs);
    }
  }

  /**
   * Hold the boot SLO: poll deployment status and require one endpoint to serve `/version`
   * plus fixed `/readyz`. Status/probe failures are tolerated inside the window;
   * the deadline is the arbiter.
   */
  private async awaitBootServing(
    dseq: string,
    expectedSourceSha: string | undefined
  ): Promise<ProvisionOutput> {
    const deadline = Date.now() + this.bootSloMs;
    let failureStage: BootFailureStage = "status_unavailable";
    for (;;) {
      const output = await this.status({ leaseId: dseq }).catch(() => null);
      if (output) {
        if (output.endpoints.length === 0) {
          failureStage = furtherBootStage(failureStage, "no_endpoint");
        } else {
          failureStage = furtherBootStage(failureStage, "version_unavailable");
        }
        for (const endpoint of output.endpoints) {
          const version = await this.probeVersion(endpoint, expectedSourceSha);
          if (version === "version_unavailable") continue;
          if (version === "source_mismatch") {
            failureStage = furtherBootStage(failureStage, "source_mismatch");
            continue;
          }
          failureStage = furtherBootStage(
            failureStage,
            "readiness_unavailable"
          );
          if (await this.probeReadiness(endpoint)) return output;
        }
      }
      if (Date.now() >= deadline) {
        throw new AkashComputeError(
          "BOOT_SLO_TIMEOUT",
          `deployment ${dseq} failed boot proof within ${this.bootSloMs}ms`,
          undefined,
          failureStage
        );
      }
      await this.sleep(this.bootPollIntervalMs);
    }
  }

  /** Unauthenticated bounded source-identity check against workload `/version`. */
  private async probeVersion(
    endpoint: string,
    expectedSourceSha: string | undefined
  ): Promise<SafeVersionProbeResult> {
    if (!this.config.fetchImpl) {
      if (expectedSourceSha)
        return safeVersionProbeResult(endpoint, expectedSourceSha);
      return (await safeVersionProbe(endpoint))
        ? "matched"
        : "version_unavailable";
    }
    const base = endpoint.startsWith("http") ? endpoint : `http://${endpoint}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(
        `${base.replace(/\/$/, "")}/version`,
        { method: "GET", signal: controller.signal }
      );
      if (!response.ok) return "version_unavailable";
      if (!expectedSourceSha) {
        await response.body?.cancel().catch(() => {});
        return "matched";
      }
      const version = (await response.json().catch(() => undefined)) as
        | { buildSha?: unknown }
        | undefined;
      if (typeof version?.buildSha !== "string") return "version_unavailable";
      return version.buildSha === expectedSourceSha
        ? "matched"
        : "source_mismatch";
    } catch {
      return "version_unavailable";
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** Unauthenticated bounded GET of the platform-standard `/readyz`. */
  private async probeReadiness(endpoint: string): Promise<boolean> {
    if (!this.config.fetchImpl) return safeReadyzProbe(endpoint);
    const base = endpoint.startsWith("http") ? endpoint : `http://${endpoint}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const url = new URL(base);
      url.pathname = "/readyz";
      url.search = "";
      url.hash = "";
      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Attach the workload's own HARD placement requirement to a marketplace screening read.
   *
   * Kept as its own seam so every provision path picks the requirement up the SAME way: a
   * path that forgot it would silently place a geo-constrained node anywhere, which is
   * exactly the failure this feature exists to stop (story.5050).
   */
  private withPlacement(
    screening: ScreeningContext,
    spec: ProvisionSpec
  ): ScreeningContext {
    return {
      ...screening,
      requiredCountryCodes: spec.placement?.requiredCountryCodes ?? [],
      // One source of truth with the SDL: buildAkashSdl emits `accept:` from exactly these
      // `hosts`, so the screen asks for the capability precisely when the manifest will use it.
      requiresCustomDomain: spec.services.some((service) =>
        (service.expose ?? []).some(
          (expose) => expose.global && (expose.hosts?.length ?? 0) > 0
        )
      ),
    };
  }

  /**
   * Load provider metadata + outcome history, each best-effort (advisory inputs only).
   *
   * `requiredCountryCodes` is deliberately NOT read here: it is per-workload catalog policy,
   * not a marketplace read, so a caller attaches it from the ProvisionSpec. Defaulting it to
   * `[]` keeps an unconstrained workload on exactly today's behaviour.
   */
  private async loadScreeningContext(): Promise<ScreeningContext> {
    const providers = new Map<string, AkashProviderInfo>();
    const list = await this.request<ConsoleProvider[]>(
      "GET",
      "/v1/providers",
      undefined,
      this.writeTimeoutMs // the provider index is large; read budget is too tight
    ).catch(() => undefined);
    for (const p of list ?? []) {
      if (!p.owner) continue;
      providers.set(p.owner, {
        owner: p.owner,
        isAudited: p.isAudited === true,
        isOnline: p.isOnline === true,
        isValidVersion: p.isValidVersion === true,
        uptime7d: Number(p.uptime7d ?? 0),
        // Resolved at the SOURCE so every downstream consumer — the hard country filter,
        // the latency preference, and the bid roster — reads one consistent country.
        countryCode: effectiveCountryCode({
          declared: p.country,
          geoIp: p.ipCountryCode,
        }),
        // Carried as a TRISTATE on purpose: `=== true`/`=== false` are the provider's
        // declaration, `undefined` is "the registry read did not say". The screen refuses
        // only on a positive `false`, so one failed marketplace read can never dry an auction.
        ...(typeof p.featEndpointCustomDomain === "boolean"
          ? { supportsCustomDomain: p.featEndpointCustomDomain }
          : {}),
      });
      if (
        countrySourcesDisagree({ declared: p.country, geoIp: p.ipCountryCode })
      ) {
        // Not an error. This is the ONLY way we notice a stale GeoIP without re-running a
        // manual audit, and a silently-wrong country refuses a provider for a country it is
        // not in (story.5050).
        this.log?.warn?.(
          {
            provider: p.owner,
            declaredCountry: p.country,
            geoIpCountry: p.ipCountryCode,
          },
          "akash_provider_country_source_disagreement"
        );
      }
    }
    const outcomes = await this.outcomeStore
      .stats(PROVIDER)
      .catch(() => new Map<string, ProviderOutcomeStats>());
    // Unconstrained by default so this seam is TOTAL: a caller that forgets `withPlacement`
    // gets today's behaviour, never an undefined requirement the screener would crash on.
    return {
      providers,
      outcomes,
      requiredCountryCodes: [],
      requiresCustomDomain: false,
    };
  }

  /** Best-effort outcome append (OUTCOME_STORE_IS_ADVISORY). */
  private async recordOutcome(
    rec: Parameters<ProviderOutcomeStore["record"]>[0]
  ): Promise<void> {
    await this.outcomeStore.record(rec).catch((error: unknown) => {
      // advisory: a history-write failure must never fail a live provision —
      // but it must be visible, or provider screening silently loses its
      // history and re-leases known-bad providers (bug.5128).
      this.log.error(
        {
          reason: "ProviderOutcomeWriteFailed",
          computeProvider: rec.computeProvider,
          providerAccount: rec.providerAccount,
          outcome: rec.outcome,
          ...(rec.leaseId ? { leaseId: rec.leaseId } : {}),
          ...(rec.workload ? { workload: rec.workload } : {}),
          causeType: error instanceof Error ? error.name : "unknown",
          causeMessage:
            error instanceof Error ? error.message : "unknown cause",
        },
        "compute_provider_outcome_write_failed"
      );
    });
  }

  /** Single Console API request with x-api-key auth, timeout, and `data`-envelope unwrap. */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutOverrideMs?: number
  ): Promise<T | undefined> {
    const timeoutMs = timeoutOverrideMs ?? this.config.timeoutMs;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "x-api-key": this.config.apiKey,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      if (!response.ok) {
        // Provider bodies are still never retained — they echo the SDL and resolved secrets.
        // What IS taken is a bounded, allowlisted scalar digest, because "HTTP 422" with no
        // cause is undiagnosable from logs alone: poly's candidate lane retried a deterministic
        // Console rejection ~1.5x/min for five days against a PAID API and nobody could say why
        // without redeploying the actuator (bug.5247).
        const detail = await readProviderDetail(response);
        throw new AkashComputeError(
          "HTTP_ERROR",
          `Console request failed with HTTP ${response.status}${
            detail.text ? ` (${detail.text})` : ""
          }`,
          response.status,
          undefined,
          undefined,
          // Structured, never parsed from the message; set only on a 402 (readProviderDetail).
          detail.code
        );
      }
      const json = (await response.json().catch(() => undefined)) as
        | { data?: T }
        | T
        | undefined;
      if (json && typeof json === "object" && "data" in json) {
        return (json as { data?: T }).data;
      }
      return json as T | undefined;
    } catch (error) {
      if (error instanceof AkashComputeError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new AkashComputeError(
          "TIMEOUT",
          `Console ${method} ${path} timeout after ${timeoutMs}ms`
        );
      }
      throw new AkashComputeError(
        "NETWORK_ERROR",
        "Console network request failed"
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function currencyForDenom(denom: string | undefined): string {
  if (denom === "uakt") return "AKT";
  if (denom === undefined || denom === "uact" || denom === "uusdc")
    return "USD";
  return denom; // unknown chain denom: label honestly, never pretend USD
}

function mapState(
  deploymentState: string | undefined,
  leases: ConsoleLease[]
): ProvisionState {
  if (deploymentState === "closed") return "closed";
  if (leases.some((lease) => lease.state === "active")) return "active";
  if (deploymentState === "active") return "pending"; // deployment open, lease not active yet
  return deploymentState === undefined ? "unknown" : "pending";
}

export type AkashComputeErrorCode =
  | "HTTP_ERROR"
  | "UNEXPECTED_SHAPE"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "NO_BIDS"
  | "NO_ELIGIBLE_BIDS"
  | "BOOT_SLO_TIMEOUT"
  | "AMBIGUOUS_ADOPTION"
  | "ALLOCATION_OUTCOME_UNKNOWN";

/** Stable error codes for the Akash Console path. */
export class AkashComputeError extends Error {
  constructor(
    public readonly code: AkashComputeErrorCode,
    message: string,
    public readonly httpStatus?: number,
    public readonly bootFailureStage?: BootFailureStage,
    /**
     * PROOF, not intent: set ONLY when the deployment this error aborted was closed AND that
     * closure was independently re-read back from Console (`deployment.state == "closed"`, or
     * a 404). A DELETE returning 200 is NOT proof — bug.5189's CLOSE_BEFORE_CLEAR doctrine
     * applies verbatim here. Callers use it to settle a durable receipt, so a false positive
     * would strand a paid lease; absent is always the safe answer.
     */
    public readonly rolledBackDseq?: string,
    /**
     * ACCOUNT_UNFUNDED_IS_NOT_AN_ATTEMPT (bug.5685): the allowlisted Console `code`
     * (`insufficient_balance` | `payment_required`) of a 402 response, structured and bounded. Set ONLY
     * when `httpStatus` is 402; absent on every other failure and on wrapped (rolled-back) errors.
     */
    public readonly providerCode?: string
  ) {
    super(message);
    this.name = "AkashComputeError";
  }

  /** True only when this failure left NOTHING billing — see `rolledBackDseq`. */
  get rolledBack(): boolean {
    return this.rolledBackDseq !== undefined;
  }
}

/**
 * What the wallet says about a possibly-lost allocation, from durable evidence alone.
 *
 * The distinction this type exists to make explicit (bug.5192): a cursor with no LIVE
 * allocation beyond it is **financially settled** — either the transaction never landed, or it
 * landed and was already closed and refunded. Both mean nothing is billing, and neither is a
 * reason to hold the wallet-global writer slot forever. Only `live` spend is undecidable.
 */
export type AkashAllocationProbe =
  /** Exactly one live allocation beyond the baseline: it is ours, adopt it. */
  | { outcome: "adopted"; output: ProvisionOutput }
  /**
   * No live allocation beyond the baseline. NOT a claim that nothing was ever created — a
   * claim that nothing created is still billing. Safe to settle the receipt and retry.
   */
  | { outcome: "settled" }
  /** More than one live allocation beyond the baseline: adoption is undecidable, fail closed. */
  | { outcome: "ambiguous"; dseqs: readonly string[] };

const BOOT_STAGE_ORDER: Readonly<Record<BootFailureStage, number>> = {
  status_unavailable: 0,
  no_endpoint: 1,
  version_unavailable: 2,
  source_mismatch: 3,
  readiness_unavailable: 4,
};

function isProviderAttributableBootFailure(stage: BootFailureStage): boolean {
  return stage === "no_endpoint" || stage === "version_unavailable";
}

function furtherBootStage(
  current: BootFailureStage,
  observed: BootFailureStage
): BootFailureStage {
  return BOOT_STAGE_ORDER[observed] > BOOT_STAGE_ORDER[current]
    ? observed
    : current;
}

function provisionOutputFromDetail(
  resourceId: string,
  detail: ConsoleDeploymentDetail | undefined
): ProvisionOutput {
  const leases = detail?.leases ?? [];
  const endpoints = leases.flatMap((lease) => {
    const direct = lease.status?.uris ?? [];
    const perService = Object.values(lease.status?.services ?? {}).flatMap(
      (svc) => svc.uris ?? []
    );
    const forwarded = Object.values(lease.status?.forwarded_ports ?? {})
      .flat()
      .flatMap((port) => {
        if (
          !port.host ||
          !/^[a-zA-Z0-9.-]+$/.test(port.host) ||
          !Number.isInteger(port.externalPort) ||
          !port.externalPort ||
          port.externalPort < 1 ||
          port.externalPort > 65535 ||
          !["TCP", "UDP"].includes((port.proto ?? "TCP").toUpperCase())
        )
          return [];
        return [
          `${(port.proto ?? "TCP").toLowerCase()}://${port.host}:${port.externalPort}`,
        ];
      });
    return [...direct, ...perService, ...forwarded];
  });
  return {
    provider: PROVIDER,
    leaseId: resourceId,
    state: mapState(detail?.deployment?.state, leases),
    endpoints: [...new Set(endpoints)],
  };
}

const MAX_PROVIDER_TEXT_LENGTH = 512;
const MAX_CHAIN_POSITION_LENGTH = 64;
const MAX_NATIVE_VALUE_LENGTH = 128;
const MAX_NATIVE_AMOUNTS = 32;

function hasAsciiControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function requiredText(
  value: unknown,
  field: string,
  maxLength = MAX_PROVIDER_TEXT_LENGTH
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response omitted ${field}`
    );
  }
  const raw = value;
  if (raw.length > maxLength) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned oversized ${field}`
    );
  }
  if (/\s/u.test(raw) || hasAsciiControl(raw)) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned invalid ${field}`
    );
  }
  return raw;
}

function requiredNativeDecimal(
  value: unknown,
  field: string,
  allowNegative = false
): string {
  const raw = requiredText(value, field, MAX_NATIVE_VALUE_LENGTH);
  const pattern = allowNegative
    ? /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/
    : /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
  if (!pattern.test(raw)) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned invalid ${field}`
    );
  }
  return raw;
}

function requiredDenom(value: unknown, field: string): string {
  const raw = requiredText(value, field, MAX_NATIVE_VALUE_LENGTH);
  if (!/^[A-Za-z0-9][A-Za-z0-9/._:-]*$/.test(raw)) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned invalid ${field}`
    );
  }
  return raw;
}

function chainPosition(
  value: unknown,
  field: string,
  zeroMeansAbsent = false
): string | undefined {
  if (
    zeroMeansAbsent &&
    (value === undefined || value === "" || value === "0")
  ) {
    return undefined;
  }
  const raw = requiredText(value, field, MAX_CHAIN_POSITION_LENGTH);
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned invalid ${field}`
    );
  }
  return raw;
}

function nativeAmounts(
  values: readonly { denom?: string; amount?: string }[] | undefined,
  field: string,
  allowNegative = false
): readonly { denom: string; amount: string }[] {
  if (!values) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response omitted ${field}`
    );
  }
  if (values.length > MAX_NATIVE_AMOUNTS) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      `Console deployment cost response returned too many ${field}`
    );
  }
  const seen = new Set<string>();
  return values.map((value, index) => {
    const denom = requiredDenom(value.denom, `${field}[${index}].denom`);
    if (seen.has(denom)) {
      throw new AkashComputeError(
        "UNEXPECTED_SHAPE",
        `Console deployment cost response duplicated ${field} denomination`
      );
    }
    seen.add(denom);
    const amount = requiredNativeDecimal(
      value.amount,
      `${field}[${index}].amount`,
      allowNegative
    );
    return { denom, amount };
  });
}

/** Map Console's chain-shaped deployment response into exact provider-neutral evidence. */
function costEvidenceFromDetail(
  resourceId: string,
  detail: ConsoleDeploymentDetail | undefined,
  observedAt: Date,
  expectedConsumerAccountId: string | undefined
): ComputeResourceCostEvidence {
  const deployment = detail?.deployment;
  const deploymentId = String(deployment?.id?.dseq ?? "");
  if (!deployment || deploymentId !== resourceId) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment cost response did not match the requested resource"
    );
  }
  const leases = detail.leases ?? [];
  const active = leases.filter((lease) => lease.state === "active");
  const lease =
    active.length === 1
      ? active[0]
      : leases.length === 1
        ? leases[0]
        : undefined;
  if (!lease) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment cost response did not identify exactly one lease"
    );
  }
  if (String(lease.id?.dseq ?? "") !== resourceId) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console lease cost response did not match the requested resource"
    );
  }
  const consumer = requiredText(deployment.id?.owner, "deployment.id.owner");
  const expectedConsumer = requiredText(
    expectedConsumerAccountId,
    "expected cost consumer account"
  );
  if (consumer !== expectedConsumer) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment cost consumer did not match the pinned actuator account"
    );
  }
  const leaseConsumer = requiredText(lease.id?.owner, "leases[0].id.owner");
  if (leaseConsumer !== consumer) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment and lease consumers disagree"
    );
  }
  const escrow = detail.escrow_account?.state;
  if (!escrow) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment cost response omitted escrow_account.state"
    );
  }
  const escrowConsumer = requiredText(
    escrow.owner,
    "escrow_account.state.owner"
  );
  if (escrowConsumer !== consumer) {
    throw new AkashComputeError(
      "UNEXPECTED_SHAPE",
      "Console deployment and escrow consumers disagree"
    );
  }
  const providerOpenedAtPosition = chainPosition(
    lease.created_at,
    "leases[0].created_at"
  );
  const providerClosedAtPosition = chainPosition(
    lease.closed_on,
    "leases[0].closed_on",
    true
  );
  const providerSettledAtPosition = chainPosition(
    escrow.settled_at,
    "escrow_account.state.settled_at",
    true
  );
  return {
    computeProvider: PROVIDER,
    resourceId,
    providerConsumerAccountId: consumer,
    providerSupplierAccountId: requiredText(
      lease.id?.provider,
      "leases[0].id.provider"
    ),
    rate: {
      amount: requiredNativeDecimal(
        lease.price?.amount,
        "leases[0].price.amount"
      ),
      denom: requiredDenom(lease.price?.denom, "leases[0].price.denom"),
      unit: "block",
    },
    ...(providerOpenedAtPosition ? { providerOpenedAtPosition } : {}),
    ...(providerClosedAtPosition ? { providerClosedAtPosition } : {}),
    escrow: {
      state: requiredText(escrow.state, "escrow_account.state.state"),
      ...(providerSettledAtPosition ? { providerSettledAtPosition } : {}),
      funds: nativeAmounts(escrow.funds, "escrow_account.state.funds", true),
      transferred: nativeAmounts(
        escrow.transferred,
        "escrow_account.state.transferred"
      ),
    },
    observedAt,
  };
}

/** The volume declaration itself requires retention even if the caller omits policy. */
function retainsStorage(spec: ProvisionSpec): boolean {
  return (
    spec.retentionPolicy === "retain" ||
    spec.services.some((service) => Boolean(service.volumes?.length))
  );
}
