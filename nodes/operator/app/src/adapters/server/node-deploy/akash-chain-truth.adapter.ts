// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/node-deploy/akash-chain-truth.adapter`
 * Purpose: Independent chain truth for a deployment, read from public Akash REST nodes with
 *   multi-LCD fallback, so the sequencer can (a) confirm a close without trusting the writer that
 *   closed it and (b) see `insufficient_funds` — a lease the chain closed for lack of escrow
 *   (task.5400, task.5562, rule `receipt-is-not-liveness`).
 * Scope: Read-only GET of the market lease list for `(owner, dseq)`. No credentials.
 * Invariants:
 *   - LEASE_STATE_IS_THE_TRUTH: `active` iff any lease of the dseq is active; `insufficient_funds` iff
 *     the dseq's leases are insufficient_funds; otherwise `closed`. No lease at all falls back to the
 *     deployment's own state, and an unreadable or absent answer is `unknown`, never `closed`.
 *   - MONOTONIC_CLOSE_READ: when `options.expectClosed` is true, an `active` answer does not stop
 *     fallback scanning so a lagging LCD cannot mask a confirmed `closed` or `insufficient_funds`.
 * Side-effects: IO (HTTPS to public Akash REST endpoints)
 * @internal
 */

import type { ChainTruthPort } from "@/ports";
import type { ChainTruthReadOptions } from "../../../ports/node-deploy.port";

export const DEFAULT_AKASH_REST_URLS = [
  "https://api.akashnet.net",
  "https://akash-rest.publicnode.com",
  "https://akash-api.polkachu.com",
  "https://rest.cosmos.directory/akash",
] as const;

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 20_000;

export interface AkashChainTruthConfig {
  /** The Akash account that owns the deployments (public on-chain address). */
  readonly owner: string;
  readonly baseUrls?: readonly string[];
  /** Legacy single-URL override (used only when `baseUrls` is omitted). */
  readonly baseUrl?: string;
  /** Per-request HTTP timeout in ms (default 8_000). */
  readonly timeoutMs?: number;
  /** Shared wall-clock deadline across all LCD attempts in ms (default 20_000). */
  readonly totalTimeoutMs?: number;
  readonly log?: { warn(fields: Record<string, unknown>, msg: string): void };
  readonly fetchImpl?: typeof fetch;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export class AkashChainTruth implements ChainTruthPort {
  private readonly bases: readonly string[];
  private readonly timeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly cfg: AkashChainTruthConfig) {
    const raw =
      cfg.baseUrls !== undefined
        ? cfg.baseUrls
        : cfg.baseUrl !== undefined
          ? [cfg.baseUrl]
          : DEFAULT_AKASH_REST_URLS;
    const normalized = [
      ...new Set(
        raw.map((u) => u.trim().replace(/\/+$/, "")).filter((u) => u.length > 0)
      ),
    ];
    this.bases =
      normalized.length > 0 ? normalized : [...DEFAULT_AKASH_REST_URLS];
    this.timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.totalTimeoutMs = cfg.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  private async get(
    base: string,
    path: string,
    deadlineAt: number
  ): Promise<unknown | undefined> {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error("akash rest total timeout exceeded");
    const res = await this.fetchImpl(`${base}${path}`, {
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, remaining)),
    });
    if (res.status === 404) return undefined;
    if (!res.ok)
      throw new Error(`akash rest ${path.split("?")[0]} -> ${res.status}`);
    return res.json();
  }

  private async queryBase(
    base: string,
    externalName: string,
    deadlineAt: number
  ): Promise<"active" | "closed" | "insufficient_funds" | "unknown"> {
    const owner = encodeURIComponent(this.cfg.owner);
    const leases = (await this.get(
      base,
      `/akash/market/v1beta5/leases/list?filters.owner=${owner}&filters.dseq=${externalName}`,
      deadlineAt
    )) as { leases?: { lease?: { state?: string } }[] } | undefined;
    const states = (leases?.leases ?? []).map((l) => l.lease?.state ?? "");
    if (states.includes("active")) return "active";
    if (states.length > 0)
      return states.every((s) => s === "insufficient_funds")
        ? "insufficient_funds"
        : "closed";
    const dep = (await this.get(
      base,
      `/akash/deployment/v1beta4/deployments/info?id.owner=${owner}&id.dseq=${externalName}`,
      deadlineAt
    )) as { deployment?: { state?: string } } | undefined;
    const state = dep?.deployment?.state;
    if (state === "active") return "active";
    if (state === "closed") return "closed";
    return "unknown";
  }

  async deploymentState(
    externalName: string,
    options?: ChainTruthReadOptions
  ): Promise<"active" | "closed" | "insufficient_funds" | "unknown"> {
    if (!/^\d+$/.test(externalName)) return "unknown";
    const deadlineAt = Date.now() + this.totalTimeoutMs;
    const expectClosed = options?.expectClosed === true;
    let sawActive = false;
    let validResponses = 0;
    let failedCount = 0;
    let lastError: string | undefined;

    for (const base of this.bases) {
      if (deadlineAt - Date.now() <= 0) break;
      try {
        const state = await this.queryBase(base, externalName, deadlineAt);
        validResponses++;
        if (expectClosed) {
          if (state === "closed" || state === "insufficient_funds")
            return state;
          if (state === "active") sawActive = true;
        } else if (state !== "unknown") {
          return state;
        }
      } catch (err) {
        failedCount++;
        lastError = err instanceof Error ? err.message : String(err);
        this.cfg.log?.warn(
          { host: hostOf(base), dseq: externalName, error: lastError },
          "akash_chain_truth_lcd_failed"
        );
      }
    }

    if (validResponses === 0 && failedCount > 0) {
      this.cfg.log?.warn(
        { dseq: externalName, tried: failedCount, lastError },
        "akash_chain_truth_all_lcds_failed"
      );
      return "unknown";
    }
    return sawActive ? "active" : "unknown";
  }
}
