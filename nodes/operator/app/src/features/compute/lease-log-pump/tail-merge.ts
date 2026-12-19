// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/compute/lease-log-pump/tail-merge`
 * Purpose: Pure tail-window reconciliation for poll-based log reading (bug.5240). The Akash
 *   provider lease-logs endpoint carries no timestamps and no cursor — each poll returns the
 *   CURRENT last-N window of a container's stdout. Turning consecutive windows into an
 *   append-only stream is exactly the classic tail-merge problem: find the longest suffix of
 *   what we already shipped that prefixes the new window; everything after it is new.
 * Scope: Pure functions only. No IO, no clock, no labels — the pump owns those.
 * Invariants:
 *   - AT_LEAST_ONCE_NEVER_INVENTED: when no overlap exists (more lines were written between
 *     polls than the window holds, or the container restarted) the WHOLE window is treated as
 *     new. Duplicates are acceptable for diagnosis; silently dropped lines are not.
 *   - STALE_WINDOW_IS_NOT_NEW (bug.5516): a read cut at the reader's idle or hard limit returns
 *     only the OLDEST part of the window (frames arrive oldest first). Such a window sits inside
 *     the retained tail, not at its end. It ships nothing and leaves the tail as it was. A window
 *     whose head matches a run inside the tail ships only what follows that run, and the tail is
 *     cut back to that run, which also repairs a tail an earlier stale window polluted.
 *   - BOUNDED_MEMORY: the retained tail is capped at `maxTail` lines per stream; the merge
 *     never grows state proportional to log volume.
 * Side-effects: none
 * Links: ./lease-log-pump, bug.5240, bug.5516, task.5144, task.5490
 * @internal
 */

export interface TailMergeResult {
  /** Lines not yet shipped, in order. */
  readonly newLines: readonly string[];
  /** Tail window to retain for the next poll. Commit ONLY after a successful push. */
  readonly nextTail: readonly string[];
  /** True when the whole window was already shipped inside the tail (a stale read, bug.5516). */
  readonly stale: boolean;
}

/** A head match shorter than this (and shorter than the window) is treated as coincidence. */
const MIN_INNER_MATCH = 3;

/**
 * Merge a freshly polled window into a previously shipped tail.
 *
 * Overlap is the longest `k` where the last `k` retained lines equal the first `k` window
 * lines. Scanning starts from the largest candidate so a window of repeated identical lines
 * resolves to the most-already-shipped interpretation (fewest duplicates).
 */
export function mergeTail(
  prevTail: readonly string[],
  window: readonly string[],
  maxTail: number
): TailMergeResult {
  const bound = Math.min(prevTail.length, window.length);
  let overlap = 0;
  for (let k = bound; k > 0; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      if (prevTail[prevTail.length - k + i] !== window[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = k;
      break;
    }
  }
  if (overlap > 0 || window.length === 0) {
    return appendTail(prevTail, window.slice(overlap), maxTail, false);
  }

  // No end-anchored overlap. Find the longest window head that equals one unbroken run of the
  // tail at any position; ties go to the run that ends latest (STALE_WINDOW_IS_NOT_NEW).
  let best = 0;
  let bestEnd = 0;
  for (let start = 0; start < prevTail.length; start++) {
    let k = 0;
    while (
      k < window.length &&
      start + k < prevTail.length &&
      prevTail[start + k] === window[k]
    ) {
      k += 1;
    }
    if (k > 0 && k >= best) {
      best = k;
      bestEnd = start + k;
    }
  }
  if (best === window.length) {
    return { newLines: [], nextTail: prevTail, stale: true };
  }
  if (best >= MIN_INNER_MATCH) {
    return appendTail(
      prevTail.slice(0, bestEnd),
      window.slice(best),
      maxTail,
      false
    );
  }
  return appendTail(prevTail, window, maxTail, false);
}

function appendTail(
  tail: readonly string[],
  newLines: readonly string[],
  maxTail: number,
  stale: boolean
): TailMergeResult {
  const combined = [...tail, ...newLines];
  return {
    newLines,
    nextTail: combined.slice(Math.max(0, combined.length - maxTail)),
    stale,
  };
}

/**
 * Map a provider log-entry `name` (pod name, `<service>-<replicaset>-<pod>` on k8s-backed
 * providers) to its SDL service. Longest declared-service prefix wins so `paper-trader-…`
 * never mis-attributes to a hypothetical `paper` service. An unmatched name returns
 * `undefined`: the pump never writes a provider name it cannot match, because a pod hash as the
 * `service` label starts a new stream per pod (task.5490, hub `lease-log-forwarding-design`). The
 * caller skips that emitter for the tick and keeps its cursor.
 */
export function serviceForLogName(
  name: string,
  services: readonly string[]
): string | undefined {
  let best: string | undefined;
  for (const service of services) {
    if (name === service || name.startsWith(`${service}-`)) {
      if (!best || service.length > best.length) best = service;
    }
  }
  return best;
}
