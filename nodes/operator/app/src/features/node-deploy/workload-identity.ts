// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/workload-identity`
 * Purpose: The ONE owner of the workload identity token (task.5539, hub `workload-identity-token`). An opted-in node
 *   app attempt carries `COGNI_WORKLOAD_TOKEN`; the operator that released it recomputes the token to learn which
 *   node, env, workload and attempt is calling. Selection is the first use; a later workload-to-operator call reuses it.
 * Scope: Pure derive, parse and verify. No IO, no store, no env read. The route checks the attempt; this module only
 *   proves the claims were minted by this operator's root.
 * Invariants:
 *   - DEDICATED_ROOT: the root is `WORKLOAD_IDENTITY_ROOT`. It is never `METRICS_TOKEN` or a signing seed, and no caller
 *     falls back to another secret. A blank root cannot mint or verify.
 *   - TOKEN_IS_DERIVED: `cogni_wl_v1_<nodeId>.<env>.<workload>.<attemptId>.<hex>` where the hex is
 *     `HMAC-SHA256(root, "workload-identity:v1:<nodeId>:<env>:<workload>:<attemptId>")`. Nothing is stored.
 *   - STRICT_PARSE_BEFORE_MAC: five dot-separated parts, each in its own bounded alphabet, the MAC exactly 64
 *     lowercase hex. A malformed token never reaches the HMAC, and an unverified claim is never returned.
 *   - CONSTANT_TIME: the MAC compare is `timingSafeEqual` over equal-length buffers.
 *   - NEVER_ECHOED: no function here puts a token or a claim of an unverified token into an error.
 * Side-effects: none
 * Links: app/api/v1/deploy/workloads/selection/route.ts, features/node-deploy/lease-metrics.ts (the pattern),
 *   https://cognidao.org/knowledge/workload-identity-token
 * @public
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** The bearer value prefix. The perimeter (`proxy.ts`) names the same prefix as `WORKLOAD_BEARER_PREFIXES`. */
export const WORKLOAD_TOKEN_PREFIX = "cogni_wl_v1_";

const MESSAGE_PREFIX = "workload-identity:v1";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_RE = /^[a-z][a-z0-9-]{0,31}$/;
const WORKLOAD_RE = /^[a-z][a-z0-9-]{0,62}$/;
const ATTEMPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MAC_RE = /^[0-9a-f]{64}$/;
/** Longest token the parser looks at: prefix + uuid + env + workload + uuid + mac + 4 dots, with headroom. */
const MAX_TOKEN_CHARS = 400;

/** What a verified token names. */
export interface WorkloadClaims {
  readonly nodeId: string;
  readonly env: string;
  readonly workload: string;
  readonly attemptId: string;
}

function claimsValid(c: WorkloadClaims): boolean {
  return (
    UUID_RE.test(c.nodeId) &&
    ENV_RE.test(c.env) &&
    WORKLOAD_RE.test(c.workload) &&
    ATTEMPT_ID_RE.test(c.attemptId)
  );
}

function mac(root: string, c: WorkloadClaims): string {
  // Trimmed like the sequencer's file read, so the route and the lease derive from the same bytes.
  return createHmac("sha256", root.trim())
    .update(
      `${MESSAGE_PREFIX}:${c.nodeId}:${c.env}:${c.workload}:${c.attemptId}`,
      "utf8"
    )
    .digest("hex");
}

/**
 * The token of one attempt. Same inputs always give the same token. Throws on a blank root or a claim outside its
 * alphabet: a token the verifier would refuse is never minted.
 */
export function mintWorkloadToken(
  root: string,
  claims: WorkloadClaims
): string {
  if (!root.trim()) throw new Error("workload identity root is required");
  if (!claimsValid(claims)) throw new Error("workload claims are malformed");
  return `${WORKLOAD_TOKEN_PREFIX}${claims.nodeId}.${claims.env}.${claims.workload}.${claims.attemptId}.${mac(root, claims)}`;
}

/** Why a token was refused. A bounded code: it never carries token material. */
export type WorkloadTokenRefusal = "malformed" | "bad_mac";

export type WorkloadTokenVerdict =
  | { readonly ok: true; readonly claims: WorkloadClaims }
  | { readonly ok: false; readonly reason: WorkloadTokenRefusal };

/**
 * Parse a token without any secret. Returns the CLAIMED values (not yet proven) or undefined when the shape is wrong.
 * Exported for tests of the shape; a caller must use `verifyWorkloadToken`.
 */
export function parseWorkloadToken(
  token: string
): { claims: WorkloadClaims; mac: string } | undefined {
  if (
    token.length > MAX_TOKEN_CHARS ||
    !token.startsWith(WORKLOAD_TOKEN_PREFIX)
  )
    return undefined;
  const parts = token.slice(WORKLOAD_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 5) return undefined;
  const [nodeId, env, workload, attemptId, tokenMac] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const claims = { nodeId, env, workload, attemptId };
  if (!claimsValid(claims) || !MAC_RE.test(tokenMac)) return undefined;
  return { claims, mac: tokenMac };
}

/** True when the token has the exact shape. No secret is needed, so a route can tell a malformed token (401) from a
 *  well-formed one it cannot check because the root is missing (503). */
export function isWellFormedWorkloadToken(token: string): boolean {
  return parseWorkloadToken(token) !== undefined;
}

/**
 * Verify a token against the root: strict parse first (no HMAC for a malformed token), then a constant-time MAC compare.
 * A blank root refuses every token (`bad_mac`), never admits one; the route answers 503 before it gets here.
 */
export function verifyWorkloadToken(
  root: string,
  token: string
): WorkloadTokenVerdict {
  const parsed = parseWorkloadToken(token);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (!root.trim()) return { ok: false, reason: "bad_mac" };
  const expected = Buffer.from(mac(root, parsed.claims), "utf8");
  const given = Buffer.from(parsed.mac, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return { ok: false, reason: "bad_mac" };
  return { ok: true, claims: parsed.claims };
}

/** Attempt phases in which a token still reads (bound-service-account semantics: it dies with its attempt). */
export const WORKLOAD_TOKEN_LIVE_PHASES: ReadonlySet<string> = new Set([
  "proving",
  "proven",
  "active",
  "retiring",
]);

/** The path of the selection read, the one path the perimeter admits a workload bearer on. */
export const WORKLOAD_SELECTION_PATH = "/api/v1/deploy/workloads/selection";

/** `COGNI_SELECTION_URL`: the issuing operator's selection route. */
export function workloadSelectionUrl(operatorDomain: string): string {
  return `https://${operatorDomain}${WORKLOAD_SELECTION_PATH}`;
}
