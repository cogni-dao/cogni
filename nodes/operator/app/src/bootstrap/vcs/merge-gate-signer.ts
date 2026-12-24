// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/vcs/merge-gate-signer`
 * Purpose: EdDSA service-assertion signer for the operator's `merge-gate` client.
 *   Signs short-lived per-call JWT assertions (`sub: "merge-gate"`,
 *   `aud: urn:cogni:node:<nodeId>`, `scope: "work_item:read"`).
 * Scope: Uses `MERGE_GATE_SIGNING_SEED` when configured, falling back to
 *   `GIT_REVIEW_SIGNING_SEED` so existing environments with the review JWKS key
 *   work immediately without adding a new secret.
 * Invariants:
 *   - FAIL_CLOSED: unset/malformed seed or non-canonical https issuer returns a
 *     typed failure (`seed_missing | seed_invalid | issuer_invalid`), never throws.
 *   - NO_SECRET_IN_RESULTS: no return value, error, or log carries the seed.
 *   - BUILT_ONCE: cached per `(issuer, seedHex)`; failed builds are evicted.
 * Side-effects: none (Web Crypto key derivation only)
 * Links: nodes/operator/app/src/bootstrap/review/git-review-signer.ts,
 *   nodes/operator/app/src/app/.well-known/jwks.json/route.ts
 * @internal
 */

import {
  createServiceAssertionSignerFromSeed,
  type ServiceAssertionSigner,
} from "@cogni-dao/agent-grants/service-auth";
import { canonicalOperatorOrigin } from "@/bootstrap/review/git-review-signer";

/** The service slug merge-gate signs as (`sub`). */
export const MERGE_GATE_SERVICE = "merge-gate" as const;
/** The only scope merge-gate requests from linked nodes. */
export const MERGE_GATE_SCOPE = "work_item:read" as const;

export type MergeGateSignerResult =
  | { readonly ok: true; readonly signer: ServiceAssertionSigner }
  | {
      readonly ok: false;
      readonly reason: "seed_missing" | "seed_invalid" | "issuer_invalid";
    };

let cache:
  | { readonly key: string; readonly signer: Promise<ServiceAssertionSigner> }
  | undefined;

/**
 * Resolve the effective hex seed (`MERGE_GATE_SIGNING_SEED` overriding
 * `GIT_REVIEW_SIGNING_SEED` when set).
 */
export function resolveMergeGateSigningSeed(env: {
  readonly MERGE_GATE_SIGNING_SEED?: string | undefined;
  readonly GIT_REVIEW_SIGNING_SEED?: string | undefined;
}): string | undefined {
  return env.MERGE_GATE_SIGNING_SEED ?? env.GIT_REVIEW_SIGNING_SEED;
}

/**
 * Cached merge-gate signer built on first use.
 * Explicit parameters allow unit tests to construct signers without mutating env.
 */
export async function getMergeGateSigner(input: {
  readonly mergeGateSeedHex?: string | undefined;
  readonly gitReviewSeedHex?: string | undefined;
  readonly appBaseUrl: string | undefined;
}): Promise<MergeGateSignerResult> {
  const seedHex = resolveMergeGateSigningSeed({
    MERGE_GATE_SIGNING_SEED: input.mergeGateSeedHex,
    GIT_REVIEW_SIGNING_SEED: input.gitReviewSeedHex,
  });
  if (!seedHex) return { ok: false, reason: "seed_missing" };
  const issuer = canonicalOperatorOrigin(input.appBaseUrl);
  if (!issuer) return { ok: false, reason: "issuer_invalid" };

  const key = `${issuer}\n${seedHex}`;
  let entry = cache;
  if (!entry || entry.key !== key) {
    const signer = createServiceAssertionSignerFromSeed({
      issuer,
      seedHex,
    });
    entry = { key, signer };
    cache = entry;
    const built = entry;
    signer.catch(() => {
      if (cache === built) cache = undefined;
    });
  }
  try {
    return { ok: true, signer: await entry.signer };
  } catch {
    return { ok: false, reason: "seed_invalid" };
  }
}

/** Test seam: forget the cached signer. */
export function resetMergeGateSignerCache(): void {
  cache = undefined;
}
