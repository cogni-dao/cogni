// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/delivery-kpis`
 * Purpose: The operator's node-local goal-metric calculators for delivery health (task.5442, story.5137):
 *   `deploy.serving-drift@1` (lanes not serving what was shipped), `deploy.first-try@1` (share of finished
 *   releases that activated on attempt 1; bug.5617), `deploy.release-success@1` (share that EVENTUALLY
 *   activated, plus the raw finished count: the guardrail beside first-try) and `deploy.lead-time@1`
 *   (p50/p90 minutes from release POST to first activation), `deploy.drain-time@1`, and
 *   `deploy.closing-stuck@1` (attempts stuck in phase `closing` past `stuckMinutes`; task.5563). Registered through `@cogni-dao/metrics`
 *   `createGoalMetrics({ nodeCalculators })`.
 * Scope: Pure classification and the calculator objects. Reads go through `DeliveryKpiSourcePort`;
 *   this module does no IO itself.
 * Invariants:
 *   - RELEASE_STORE_ONLY: facts come from the operator Postgres release store and HTTP probes, never
 *     Prometheus (hub goal-metrics-vs-telemetry).
 *   - FINISHED_IS_AN_EVENT: a release finishes when it first activates (success) or the sequencer parks it
 *     (failure). The window counts finish instants in `[end - days, end)`. A release replaced before it
 *     finished (superseded) or still in flight counts as neither, EXCEPT for first-try: a superseded
 *     release with a failed attempt is a first-try miss (a re-POST over a failing release must not hide
 *     the failure; bug.5617).
 *   - FIRST_TRY: a success is first-try when its first activated attempt is attempt 1 and no attempt failed
 *     before it. First-try = first-try successes / (success + failure + superseded-with-failure).
 *   - DURABLE_FINISH_INSTANTS: a failure is timed only by the write-once `attempts.parked_at` or the
 *     write-once admission refusal, never by the repeating `release_parked` step.
 *   - EVERY_SUCCESS_IS_TIMED: lead = (`attempts.activated_at`, else the first persisted `activated/ok`
 *     step time) - `releases.created_at`, for every success that has either instant.
 *   - UNTIMED_SUCCESS_TOLERANCE: a served release with neither instant (an old row, or the step fell off the
 *     100-step timeline) cannot be timed or classified first-try. It is counted (`untimed_success`), left
 *     out of lead-time samples and of the first-try numerator AND denominator, and reported in evidence.
 *     Only when untimed successes exceed 10% of all successes in the window is the reading unknown
 *     (`incomplete_or_invalid_source`): a few old rows must not blank a KPI, a broken writer must (bug.5617).
 *   - UNKNOWN_IS_A_RESULT: zero lanes, zero finished releases, a truncated read or a probe that could not
 *     run yields an incomplete sample with a reason, never a pass and never zero.
 *   - EGRESS_CONTROL: drift probes the operator's own public `/livez` first. If that fails, or every
 *     probed lane gets no HTTP answer, the reading is unknown (`source_failed`), never N bad lanes.
 *   - SHARED_SNAPSHOT: drift reads the per-tick probe snapshot it shares with the fleet calculators
 *     (`fleet-probe-snapshot.ts`), so a lane's readyz is probed once per tick (task.5457).
 *   - IDS_USE_DASHES: calculator ids match `MetricSpecSchema.calculatorId` (no underscores).
 * Side-effects: none (calculators call the injected source)
 * Links: ports/delivery-kpi.port.ts, adapters/server/node-deploy/delivery-kpi-source.adapter.ts,
 *   bootstrap/capabilities/goal-metrics.ts, task.5442
 * @public
 */

import type {
  MetricCalculator,
  MetricSample,
} from "@cogni-dao/metrics/contracts";
import { z } from "zod";
import type {
  DeliveryDrainFacts,
  DeliveryKpiSourcePort,
  DeliveryLaneFacts,
  DeliveryProbeResult,
  DeliveryReleaseFacts,
  DeliveryScope,
} from "@/ports";
import {
  createFleetProbeSnapshots,
  type FleetProbeSnapshots,
  MAX_DRIFT_LANES,
  SNAPSHOT_BUDGET,
} from "./fleet-probe-snapshot";

export { MAX_DRIFT_LANES, PROBE_TIMEOUT_MS } from "./fleet-probe-snapshot";

export const SERVING_DRIFT_ID = "deploy.serving-drift@1";
export const RELEASE_SUCCESS_ID = "deploy.release-success@1";
export const FIRST_TRY_ID = "deploy.first-try@1";
export const LEAD_TIME_ID = "deploy.lead-time@1";
export const DRAIN_TIME_ID = "deploy.drain-time@1";
export const CLOSING_STUCK_ID = "deploy.closing-stuck@1";

/** Most closing attempts one read returns; more is a truncated (unknown) reading. */
export const MAX_CLOSING_ATTEMPTS = 500;
/** Evidence refs list at most this many stuck closing attempts. */
const MAX_CLOSING_EVIDENCE = 5;

/** Most releases one window read returns; more is a truncated (unknown) reading. */
export const MAX_WINDOW_RELEASES = 5000;
/** Evidence refs list at most this many bad lanes. */
const MAX_LANE_EVIDENCE = 20;
/** Above this share of untimed successes among all successes a reading is unknown, not estimated. */
export const MAX_UNTIMED_SUCCESS_SHARE = 0.1;
/** Evidence refs list at most this many envs. */
const MAX_ENV_EVIDENCE = 10;

const scopeShape = {
  nodeId: z.uuid().optional(),
  env: z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/)
    .optional(),
};
const daysSchema = z.number().int().min(1).max(28).default(7);

// ---------------------------------------------------------------------------------------------
// Release classification (KPIs 2 and 3)
// ---------------------------------------------------------------------------------------------

export type ReleaseOutcome =
  | {
      readonly kind: "success";
      readonly at: Date;
      /** Release POST to first activation. Every success has one. */
      readonly leadMs: number;
      /** First activated attempt is attempt 1 and no attempt failed before it. */
      readonly firstTry: boolean;
    }
  | { readonly kind: "failure"; readonly at: Date }
  /**
   * Finished, but no durable instant. `success`: served with no activation column or step (impossible by
   * construction; counted so lead time never drops it silently). Otherwise parked only by a step from
   * before the write-once `parked_at`. Excluded from rates, counted.
   */
  | { readonly kind: "untimed"; readonly success: boolean }
  /** Replaced by a newer release before it finished; `hadFailure` = an attempt failed before that. */
  | { readonly kind: "superseded"; readonly hadFailure: boolean }
  /** Still current and unfinished. */
  | { readonly kind: "in_flight" }
  /** Finished outside the window. */
  | { readonly kind: "outside" };

const within = (at: Date, from: Date, to: Date) =>
  at.getTime() >= from.getTime() && at.getTime() < to.getTime();

/** Classify one release against the half-open window `[from, to)`. */
export function classifyRelease(
  r: DeliveryReleaseFacts,
  from: Date,
  to: Date
): ReleaseOutcome {
  // First activation wins: it is the moment the deploy finished, whatever happened after. The column is
  // write-once; the persisted step is the fallback for attempts that activated before the column existed.
  const activated = r.activatedAt ?? r.activatedStepAt;
  if (activated) {
    if (!within(activated, from, to)) return { kind: "outside" };
    return {
      kind: "success",
      at: activated,
      leadMs: Math.max(0, activated.getTime() - r.createdAt.getTime()),
      firstTry: r.firstActivatedAttempt === 1 && !r.failedBeforeActivation,
    };
  }
  if (r.served) return { kind: "untimed", success: true };
  // Only the write-once park instant (or the write-once admission refusal) times a failure; the
  // repeating `release_parked` step does not (it drifts once the first one leaves the timeline).
  if (r.parkedAt)
    return within(r.parkedAt, from, to)
      ? { kind: "failure", at: r.parkedAt }
      : { kind: "outside" };
  if (r.parkStepSeen) return { kind: "untimed", success: false };
  return r.current
    ? { kind: "in_flight" }
    : { kind: "superseded", hadFailure: r.failedBeforeActivation };
}

export interface ReleaseWindowSummary {
  readonly success: number;
  /** Successes that activated on attempt 1 with no earlier failed attempt. */
  readonly firstTry: number;
  readonly failure: number;
  readonly superseded: number;
  /** Superseded releases that had a failed attempt: first-try misses with no finish instant. */
  readonly supersededFailed: number;
  readonly inFlight: number;
  readonly untimed: number;
  /** Served releases with no activation instant at all (a subset of `untimed`; should be 0). */
  readonly untimedSuccess: number;
  /** Lead time (ms) of EVERY success. */
  readonly leadMs: readonly number[];
}

/** Untimed successes exceed the tolerated share of all successes (timed + untimed). */
export const tooManyUntimed = (s: ReleaseWindowSummary) =>
  s.untimedSuccess > 0 &&
  s.untimedSuccess / (s.success + s.untimedSuccess) > MAX_UNTIMED_SUCCESS_SHARE;

/** The first-try denominator: finished releases plus superseded releases that had failed. */
export const firstTryEligible = (s: ReleaseWindowSummary) =>
  s.success + s.failure + s.supersededFailed;

export function summarizeReleases(
  rows: readonly DeliveryReleaseFacts[],
  from: Date,
  to: Date
): ReleaseWindowSummary {
  let success = 0;
  let firstTry = 0;
  let failure = 0;
  let superseded = 0;
  let supersededFailed = 0;
  let inFlight = 0;
  let untimed = 0;
  let untimedSuccess = 0;
  const leadMs: number[] = [];
  for (const r of rows) {
    const o = classifyRelease(r, from, to);
    if (o.kind === "success") {
      success++;
      if (o.firstTry) firstTry++;
      leadMs.push(o.leadMs);
    } else if (o.kind === "failure") failure++;
    // Neither-bucket counts speak about releases recorded inside the window only. A superseded release
    // has no finish instant, so it lands in the window of its CREATION time: one created before `from` and
    // replaced inside the window is not counted here (it belonged to the earlier window), even when it
    // had a failed attempt.
    else if (r.createdAt.getTime() >= from.getTime()) {
      if (o.kind === "superseded") {
        superseded++;
        if (o.hadFailure) supersededFailed++;
      } else if (o.kind === "in_flight") inFlight++;
      else if (o.kind === "untimed") {
        untimed++;
        if (o.success) untimedSuccess++;
      }
    }
  }
  return {
    success,
    firstTry,
    failure,
    superseded,
    supersededFailed,
    inFlight,
    untimed,
    untimedSuccess,
    leadMs,
  };
}

export interface DrainWindowSummary {
  readonly drainMs: readonly number[];
  readonly stoppedExcluded: number;
  readonly withoutRetiring: number;
  readonly untimed: number;
  readonly outside: number;
}

export function summarizeDrains(
  rows: readonly DeliveryDrainFacts[],
  from: Date,
  to: Date
): DrainWindowSummary {
  const drainMs: number[] = [];
  let stoppedExcluded = 0;
  let withoutRetiring = 0;
  let untimed = 0;
  let outside = 0;
  for (const r of rows) {
    if (r.stopped) {
      stoppedExcluded++;
      continue;
    }
    if (!r.retiringAt) {
      withoutRetiring++;
      continue;
    }
    if (r.retiredAt) {
      if (within(r.retiredAt, from, to)) {
        drainMs.push(
          Math.max(0, r.retiredAt.getTime() - r.retiringAt.getTime())
        );
      } else {
        outside++;
      }
      continue;
    }
    if (within(r.updatedAt, from, to)) untimed++;
    else outside++;
  }
  return { drainMs, stoppedExcluded, withoutRetiring, untimed, outside };
}

/** Nearest-rank percentile (q in 1..100) of a non-empty list. */
export function percentile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((q / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

// ---------------------------------------------------------------------------------------------
// Serving drift (KPI 1)
// ---------------------------------------------------------------------------------------------

export type LaneVerdict =
  | { readonly bad: false }
  | {
      readonly bad: true;
      readonly reason:
        | "no_active_attempt"
        | "stuck_release"
        | "unreachable/network"
        | "unreachable/timeout"
        | "unreachable/invalid_target"
        | "version_status"
        | "sha_mismatch"
        | "readyz_status";
    };

/** Lane verdict that needs no probe, or undefined when the lane must be probed. */
export function laneVerdictBeforeProbe(
  lane: DeliveryLaneFacts,
  nowMs: number,
  stuckMs: number
): LaneVerdict | undefined {
  if (!lane.activeReleaseId || !lane.expectedSha)
    return { bad: true, reason: "no_active_attempt" };
  // The desired release has had no active attempt for too long: the deploy is stuck.
  if (
    lane.desiredReleaseId !== lane.activeReleaseId &&
    nowMs - lane.desiredCreatedAt.getTime() > stuckMs
  )
    return { bad: true, reason: "stuck_release" };
  return undefined;
}

export function buildShaOf(body: string): string | undefined {
  try {
    const v = (JSON.parse(body) as { buildSha?: unknown }).buildSha;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Verdict from the two probes. A probe that could not run never reaches here (it throws). */
export function laneVerdictFromProbes(
  expectedSha: string,
  version: DeliveryProbeResult,
  ready: DeliveryProbeResult
): LaneVerdict {
  if (version.kind === "unreachable") return unreachable(version.code);
  if (version.status !== 200) return { bad: true, reason: "version_status" };
  if (buildShaOf(version.body) !== expectedSha)
    return { bad: true, reason: "sha_mismatch" };
  if (ready.kind === "unreachable") return unreachable(ready.code);
  if (ready.status !== 200) return { bad: true, reason: "readyz_status" };
  return { bad: false };
}

function unreachable(code: string): LaneVerdict {
  return {
    bad: true,
    reason:
      code === "timeout"
        ? "unreachable/timeout"
        : code === "invalid_target"
          ? "unreachable/invalid_target"
          : "unreachable/network",
  };
}

/** No HTTP answer at all (connect failure or timeout): what an operator egress outage looks like. */
export function isTransportFailure(v: LaneVerdict): boolean {
  return (
    v.bad &&
    (v.reason === "unreachable/network" || v.reason === "unreachable/timeout")
  );
}

// ---------------------------------------------------------------------------------------------
// Calculators
// ---------------------------------------------------------------------------------------------

const unknownSample = (
  unit: string,
  reason: NonNullable<MetricSample["reason"]>,
  sourceWatermarks: MetricSample["sourceWatermarks"],
  evidenceRefs: string[]
): MetricSample => ({
  value: 0,
  unit,
  complete: false,
  reason,
  sourceWatermarks,
  evidenceRefs,
});

const scopeOf = (p: {
  nodeId?: string | undefined;
  env?: string | undefined;
}): DeliveryScope => ({
  ...(p.nodeId ? { nodeId: p.nodeId } : {}),
  ...(p.env ? { env: p.env } : {}),
});

const scopeRef = (s: DeliveryScope) =>
  `scope:node=${s.nodeId ?? "*"},env=${s.env ?? "*"}`;

export interface DeliveryCalculatorOptions {
  /**
   * The operator's own public host (from `APP_BASE_URL`). Each drift reading probes its `/livez` first:
   * when the operator cannot reach itself through the public edge, its egress is unverified and the
   * reading is unknown. Undefined = never verifiable, so drift is always unknown.
   */
  readonly controlHost: string | undefined;
  readonly now?: () => number;
  /**
   * The per-tick probe snapshots drift reads (task.5457). Pass the instance the fleet calculators share so
   * a lane is probed once per tick; absent, drift owns a private one.
   */
  readonly snapshots?: FleetProbeSnapshots;
}

export function createDeliveryCalculators(
  source: DeliveryKpiSourcePort,
  options: DeliveryCalculatorOptions
): MetricCalculator[] {
  const now = options.now ?? Date.now;
  const snapshots =
    options.snapshots ??
    createFleetProbeSnapshots(source, {
      controlHost: options.controlHost,
      now,
    });
  // ---- KPI 1: serving drift ----------------------------------------------------------------
  const driftParams = z.strictObject({
    ...scopeShape,
    stuckMinutes: z.number().int().min(5).max(1440).default(30),
  });
  const servingDrift: MetricCalculator = {
    id: SERVING_DRIFT_ID,
    unit: "lanes",
    display: "progress",
    paramsSchema: driftParams,
    // One lane read, one control probe, then one read per probed lane (its two probes run inside it): the
    // shared snapshot budget. Only the first snapshot consumer of a tick pays it.
    budget: SNAPSHOT_BUDGET,
    async compute(params, ctx) {
      const p = driftParams.parse(params);
      const scope = scopeOf(p);
      const snap = await snapshots.get(scope, ctx);
      const watermarks = [
        { source: "node_workload_desired", asOf: snap.lanesAsOf.toISOString() },
      ];
      if (snap.truncated)
        return unknownSample(
          "lanes",
          "incomplete_or_invalid_source",
          watermarks,
          [scopeRef(scope), `deploy:lanes>${MAX_DRIFT_LANES}`]
        );
      if (snap.laneCount === 0)
        return unknownSample("lanes", "zero_denominator", watermarks, [
          scopeRef(scope),
          "deploy:lanes=0",
        ]);
      // EGRESS_CONTROL: an operator that cannot reach its own public host cannot judge anyone else's
      // (hub starvation-not-a-verdict). Unknown, never N bad lanes.
      const egressUnverified = (detail: string) =>
        unknownSample("lanes", "source_failed", watermarks, [
          scopeRef(scope),
          `deploy:egress_unverified:${detail}`,
        ]);
      if (snap.egressUnverified) return egressUnverified(snap.egressUnverified);
      const nowMs = now();
      const stuckMs = p.stuckMinutes * 60_000;
      const verdicts = snap.lanes.map(({ lane, version, ready }) => {
        const early = laneVerdictBeforeProbe(lane, nowMs, stuckMs);
        if (early) return { lane, verdict: early, probed: false };
        return {
          lane,
          probed: true,
          verdict: laneVerdictFromProbes(
            lane.expectedSha as string,
            version,
            ready
          ),
        };
      });
      const probed = verdicts.filter((v) => v.probed);
      // Every probed lane got no HTTP answer at all: an egress outage looks exactly like this, and the
      // control probe may have passed just before it. Unknown, never a fleet-wide red.
      if (
        probed.length > 0 &&
        probed.every((v) => isTransportFailure(v.verdict))
      )
        return egressUnverified(`all_${probed.length}_lanes_unreachable`);
      const bad = verdicts.filter((v) => v.verdict.bad);
      return {
        value: bad.length,
        unit: "lanes",
        complete: true,
        sourceWatermarks: [
          ...watermarks,
          {
            source: "http_probe",
            asOf: new Date(snap.takenAtMs).toISOString(),
          },
        ],
        evidenceRefs: [
          scopeRef(scope),
          `deploy:lanes=${snap.laneCount},bad=${bad.length}`,
          ...bad
            .slice(0, MAX_LANE_EVIDENCE)
            .map(
              ({ lane, verdict }) =>
                `lane:${lane.nodeId}/${lane.env}/${lane.workload}:${verdict.bad ? verdict.reason : "ok"}`
            ),
        ],
      };
    },
  };

  // Releases that finished in the window may have been recorded up to one window earlier.
  const readWindow = (
    scope: DeliveryScope,
    ctx: Parameters<MetricCalculator["compute"]>[1]
  ) => {
    const from = new Date(ctx.window.start);
    const to = new Date(ctx.window.end);
    const recordedFrom = new Date(
      from.getTime() - (to.getTime() - from.getTime())
    );
    return ctx
      .read((signal, budget) =>
        source.releases({
          recordedFrom,
          to,
          scope,
          maxRows: budget.maxRows,
          signal,
        })
      )
      .then((read) => ({
        read,
        summary: summarizeReleases(read.rows, from, to),
        watermarks: [
          { source: "node_workload_releases", asOf: read.asOf.toISOString() },
        ],
      }));
  };
  const windowBudget = {
    timeoutMs: 8000,
    maxSourceCalls: 1,
    maxRows: MAX_WINDOW_RELEASES,
    maxResponseBytes: 2_097_152,
  };

  // ---- KPI 2: release success: EVENTUAL success (+ raw finished count guardrail) -----------
  const successParams = z.strictObject({
    ...scopeShape,
    output: z.enum(["percent", "finished"]),
    days: daysSchema,
    /** Below this many finished releases the percent is unknown (`insufficient_history`). */
    minFinished: z.number().int().min(1).max(1000).default(30),
  });
  const releaseSuccess: MetricCalculator = {
    id: RELEASE_SUCCESS_ID,
    historicalWindows: true,
    unit: "%",
    unitFor: (params) =>
      successParams.parse(params).output === "percent" ? "%" : "releases",
    displayFor: (params) =>
      successParams.parse(params).output === "percent" ? "slo" : "volume",
    windowSeconds: (params) => successParams.parse(params).days * 86_400,
    paramsSchema: successParams,
    budget: windowBudget,
    async compute(params, ctx) {
      const p = successParams.parse(params);
      const scope = scopeOf(p);
      const unit = p.output === "percent" ? "%" : "releases";
      const { read, summary: s, watermarks } = await readWindow(scope, ctx);
      const finished = s.success + s.failure;
      const evidence = [
        scopeRef(scope),
        `deploy:success=${s.success},failure=${s.failure},finished=${finished}`,
        `deploy:first_try=${s.firstTry}`,
        `deploy:superseded=${s.superseded},in_flight=${s.inFlight},untimed=${s.untimed}`,
      ];
      if (read.truncated)
        return unknownSample(
          unit,
          "incomplete_or_invalid_source",
          watermarks,
          evidence
        );
      if (p.output === "finished")
        return {
          value: finished,
          unit,
          complete: true,
          sourceWatermarks: watermarks,
          evidenceRefs: evidence,
        };
      if (finished === 0)
        return unknownSample(unit, "zero_denominator", watermarks, evidence);
      if (finished < p.minFinished)
        return unknownSample(unit, "insufficient_history", watermarks, [
          ...evidence,
          `deploy:min_finished=${p.minFinished}`,
        ]);
      return {
        value: Math.round((10_000 * s.success) / finished) / 100,
        unit,
        complete: true,
        sourceWatermarks: watermarks,
        evidenceRefs: evidence,
      };
    },
  };

  // ---- KPI 2b: first-try success (bug.5617) -------------------------------------------------
  const firstTryParams = z.strictObject({
    ...scopeShape,
    output: z.enum(["percent", "count"]),
    /** Fractional on purpose: `1` is a 24 h window, the fast signal that moves within a day. */
    days: z
      .number()
      .min(1 / 24)
      .max(28)
      .default(7),
    /** Below this many eligible releases the percent is unknown (`insufficient_history`). */
    minFinished: z.number().int().min(1).max(1000).default(10),
  });
  const firstTry: MetricCalculator = {
    id: FIRST_TRY_ID,
    historicalWindows: true,
    unit: "%",
    unitFor: (params) =>
      firstTryParams.parse(params).output === "percent" ? "%" : "releases",
    displayFor: (params) =>
      firstTryParams.parse(params).output === "percent" ? "slo" : "volume",
    windowSeconds: (params) =>
      Math.round(firstTryParams.parse(params).days * 86_400),
    paramsSchema: firstTryParams,
    budget: windowBudget,
    async compute(params, ctx) {
      const p = firstTryParams.parse(params);
      const scope = scopeOf(p);
      const unit = p.output === "percent" ? "%" : "releases";
      const { read, summary: s, watermarks } = await readWindow(scope, ctx);
      const eligible = firstTryEligible(s);
      const from = new Date(ctx.window.start);
      const to = new Date(ctx.window.end);
      const byEnv = new Map<string, DeliveryReleaseFacts[]>();
      for (const r of read.rows)
        byEnv.set(r.env, [...(byEnv.get(r.env) ?? []), r]);
      const envEvidence = [...byEnv.keys()]
        .sort()
        .slice(0, MAX_ENV_EVIDENCE)
        .map((env) => {
          const e = summarizeReleases(byEnv.get(env) ?? [], from, to);
          return `env:${env}:first_try=${e.firstTry},eligible=${firstTryEligible(e)}`;
        });
      const evidence = [
        scopeRef(scope),
        `deploy:first_try=${s.firstTry},eligible=${eligible}`,
        `deploy:success=${s.success},failure=${s.failure},superseded_failed=${s.supersededFailed}`,
        `deploy:superseded=${s.superseded},in_flight=${s.inFlight},untimed=${s.untimed},untimed_success=${s.untimedSuccess}`,
        ...envEvidence,
      ];
      if (read.truncated)
        return unknownSample(
          unit,
          "incomplete_or_invalid_source",
          watermarks,
          evidence
        );
      if (p.output === "count")
        return {
          value: eligible,
          unit,
          complete: true,
          sourceWatermarks: watermarks,
          evidenceRefs: evidence,
        };
      // UNTIMED_SUCCESS_TOLERANCE: untimed successes are out of numerator and denominator; too many = unknown.
      if (tooManyUntimed(s))
        return unknownSample(
          unit,
          "incomplete_or_invalid_source",
          watermarks,
          evidence
        );
      if (eligible === 0)
        return unknownSample(unit, "zero_denominator", watermarks, evidence);
      if (eligible < p.minFinished)
        return unknownSample(unit, "insufficient_history", watermarks, [
          ...evidence,
          `deploy:min_finished=${p.minFinished}`,
        ]);
      return {
        value: Math.round((10_000 * s.firstTry) / eligible) / 100,
        unit,
        complete: true,
        sourceWatermarks: watermarks,
        evidenceRefs: evidence,
      };
    },
  };

  // ---- KPI 3: lead time ---------------------------------------------------------------------
  const leadParams = z.strictObject({
    ...scopeShape,
    quantile: z.union([z.literal(50), z.literal(90)]),
    days: daysSchema,
  });
  const leadTime: MetricCalculator = {
    id: LEAD_TIME_ID,
    historicalWindows: true,
    unit: "min",
    display: "progress",
    windowSeconds: (params) => leadParams.parse(params).days * 86_400,
    paramsSchema: leadParams,
    budget: windowBudget,
    async compute(params, ctx) {
      const p = leadParams.parse(params);
      const scope = scopeOf(p);
      const { read, summary: s, watermarks } = await readWindow(scope, ctx);
      const evidence = [
        scopeRef(scope),
        `deploy:lead_samples=${s.leadMs.length},untimed_success=${s.untimedSuccess}`,
      ];
      // UNTIMED_SUCCESS_TOLERANCE: percentiles come from the timed successes; too many untimed = unknown.
      if (read.truncated || tooManyUntimed(s))
        return unknownSample(
          "min",
          "incomplete_or_invalid_source",
          watermarks,
          evidence
        );
      if (s.leadMs.length === 0)
        return unknownSample("min", "zero_denominator", watermarks, evidence);
      const minutes = percentile(s.leadMs, p.quantile) / 60_000;
      return {
        value: Math.round(minutes * 10) / 10,
        unit: "min",
        complete: true,
        sourceWatermarks: watermarks,
        evidenceRefs: evidence,
      };
    },
  };

  // ---- KPI 4: blue/green drain time (task.5518) ---------------------------------------------
  const drainParams = z.strictObject({
    ...scopeShape,
    quantile: z.union([z.literal(50), z.literal(90)]),
    days: daysSchema,
  });
  const drainTime: MetricCalculator = {
    id: DRAIN_TIME_ID,
    historicalWindows: true,
    unit: "min",
    display: "progress",
    windowSeconds: (params) => drainParams.parse(params).days * 86_400,
    paramsSchema: drainParams,
    budget: windowBudget,
    async compute(params, ctx) {
      const p = drainParams.parse(params);
      const scope = scopeOf(p);
      const from = new Date(ctx.window.start);
      const to = new Date(ctx.window.end);
      const read = await ctx.read((signal, budget) =>
        source.retiredDrains({
          from,
          to,
          scope,
          maxRows: budget.maxRows,
          signal,
        })
      );
      const s = summarizeDrains(read.rows, from, to);
      const watermarks = [
        { source: "node_workload_attempts", asOf: read.asOf.toISOString() },
      ];
      const evidence = [
        scopeRef(scope),
        `deploy:drain_samples=${s.drainMs.length},untimed=${s.untimed},stopped_excluded=${s.stoppedExcluded}`,
      ];
      const tooManyUntimedDrains =
        s.untimed > 0 &&
        s.untimed / (s.drainMs.length + s.untimed) > MAX_UNTIMED_SUCCESS_SHARE;
      if (read.truncated || tooManyUntimedDrains)
        return unknownSample(
          "min",
          "incomplete_or_invalid_source",
          watermarks,
          evidence
        );
      if (s.drainMs.length === 0)
        return unknownSample("min", "zero_denominator", watermarks, evidence);
      const minutes = percentile(s.drainMs, p.quantile) / 60_000;
      return {
        value: Math.round(minutes * 10) / 10,
        unit: "min",
        complete: true,
        sourceWatermarks: watermarks,
        evidenceRefs: evidence,
      };
    },
  };

  // ---- KPI 5: stuck closing attempts (task.5563) --------------------------------------------
  const closingParams = z.strictObject({
    ...scopeShape,
    stuckMinutes: z.number().int().min(1).max(1440).default(5),
  });
  const closingStuck: MetricCalculator = {
    id: CLOSING_STUCK_ID,
    unit: "attempts",
    display: "progress",
    paramsSchema: closingParams,
    budget: {
      timeoutMs: 8000,
      maxSourceCalls: 1,
      maxRows: MAX_CLOSING_ATTEMPTS,
      maxResponseBytes: 524_288,
    },
    async compute(params, ctx) {
      const p = closingParams.parse(params);
      const scope = scopeOf(p);
      const read = await ctx.read((signal, budget) =>
        source.closingAttempts({
          scope,
          maxRows: budget.maxRows,
          signal,
        })
      );
      const watermarks = [
        { source: "node_workload_attempts", asOf: read.asOf.toISOString() },
      ];
      if (read.truncated)
        return unknownSample(
          "attempts",
          "incomplete_or_invalid_source",
          watermarks,
          [
            scopeRef(scope),
            `deploy:closing>${MAX_CLOSING_ATTEMPTS}`,
            "deploy:truncated=true",
          ]
        );
      const thresholdMs = p.stuckMinutes * 60_000;
      const stuck = read.rows.filter(
        (row) => read.asOf.getTime() - row.updatedAt.getTime() >= thresholdMs
      );
      return {
        value: stuck.length,
        unit: "attempts",
        complete: true,
        sourceWatermarks: watermarks,
        evidenceRefs: [
          scopeRef(scope),
          `deploy:closing=${read.rows.length},stuck=${stuck.length},threshold_min=${p.stuckMinutes}`,
          ...stuck
            .slice(0, MAX_CLOSING_EVIDENCE)
            .map(
              (row) =>
                `attempt:${row.nodeId}/${row.env}/${row.workload}:${row.externalName ?? row.attemptId}`
            ),
        ],
      };
    },
  };

  return [
    servingDrift,
    releaseSuccess,
    leadTime,
    firstTry,
    drainTime,
    closingStuck,
  ];
}
