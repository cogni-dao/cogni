// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@/proxy`
 * Purpose: Next.js 16 proxy (formerly middleware) for route protection.
 * Scope: Root-level proxy. Enforces session auth on /api/v1/* routes and page-level routing (redirect unauthenticated users away from app routes, redirect authenticated users from landing to /chat). Does not handle public infrastructure endpoints (e.g., /api/metrics, /api/health).
 * Invariants: /api/v1/public/* accessible without auth; /api/v1/* with cogni_ag_sk_v1_ bearer
 *   passes through (route handler validates token); other /api/v1/* require session. A cogni_wl_v1_ workload
 *   bearer passes only for GET /api/v1/deploy/workloads/selection and is 401 on every other path.
 *   Single authority for auth routing — no client-side redirect logic.
 * Side-effects: none
 * Links: src/app/_lib/auth/request-identity.ts
 * @public
 */

/* eslint-disable boundaries/no-unknown-files */

import { randomUUID } from "node:crypto";
import {
  isWellFormedRevocableKey,
  REVOCABLE_KEY_PREFIX,
} from "@cogni-dao/agent-grants/credentials";
import { type NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

import { authOptions, authSecret } from "@/auth";
import { getNodeId } from "@/shared/config";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";

/** App routes that require authentication — unauthenticated visitors are redirected to the sign-in prompt. */
const APP_ROUTES = [
  "/chat",
  "/profile",
  "/credits",
  "/dashboard",
  "/gov",
  "/knowledge",
  "/metrics",
  "/nodes",
  "/schedules",
  "/setup",
  "/work",
  "/activity",
];

// NOT an APP_ROUTE: `/identity/attest*` is the node-facing identity broker. It
// deliberately carries no operator session — the attested GitHub account comes from
// a fresh GitHub authorization, never from whoever happens to be signed in here
// (task.5024). Gating it on a session is what let an ambient account decide a node's
// binding on the 2026-08-19 candidate.

function isAppRoute(pathname: string): boolean {
  return APP_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );
}

// The signed-key prefix is wire format; the revocable-key prefix has ONE definition, in the package.
const AGENT_BEARER_PREFIXES = [
  "Bearer cogni_ag_sk_v1_",
  `Bearer ${REVOCABLE_KEY_PREFIX}`,
];
// Workload identity bearer (task.5539, hub `workload-identity-token`): a node allocation's own token, NOT an agent key, so it
// is listed apart and agent resolution never sees it. Admitted for GET on the exact paths below and refused (401)
// on every other /api/v1 path, session or not. A new workload call adds its path here in its own change.
// The prefix and path mirror `features/node-deploy/workload-identity.ts`; the proxy does not import it (no node:crypto here).
const WORKLOAD_BEARER_PREFIXES = ["Bearer cogni_wl_v1_"];
const WORKLOAD_BEARER_PATHS = ["/api/v1/deploy/workloads/selection"];
const SIGN_IN_PARAM = "signIn";
const CALLBACK_PARAM = "callbackUrl";

function isPublicApiRoute(pathname: string): boolean {
  // Agent register is the one bootstrap seam left open: register → key →
  // everything else (cognition included) requires that principal.
  return (
    pathname.startsWith("/api/v1/public/") ||
    pathname === "/api/v1/agent/register"
  );
}

function isAgentApiRoute(pathname: string): boolean {
  // Any /api/v1/* route may accept machine bearer tokens — route handlers
  // do the actual token validation and return 401 for invalid/missing creds.
  return pathname.startsWith("/api/v1/");
}

/**
 * A revocable-key bearer whose shape or checksum fails (CHECKSUM_BEFORE_DB). Refused at the perimeter, so it never reaches a route handler,
 * the credential store or its pool. The format has ONE definition, in the package.
 */
function hasMalformedRevocableBearer(req: NextRequest): boolean {
  const authorization = req.headers.get("authorization");
  const bearerPrefix = `Bearer ${REVOCABLE_KEY_PREFIX}`;
  if (!authorization?.startsWith(bearerPrefix)) return false;
  return !isWellFormedRevocableKey(authorization.slice("Bearer ".length));
}

function hasAgentBearer(req: NextRequest): boolean {
  const authorization = req.headers.get("authorization");
  if (!authorization) return false;
  return AGENT_BEARER_PREFIXES.some((prefix) =>
    authorization.startsWith(prefix)
  );
}

function hasWorkloadBearer(req: NextRequest): boolean {
  const authorization = req.headers.get("authorization");
  if (!authorization) return false;
  const lowered = authorization.toLowerCase();
  return WORKLOAD_BEARER_PREFIXES.some((prefix) =>
    lowered.startsWith(prefix.toLowerCase())
  );
}

/** A workload bearer is admitted only for GET on an exact listed path: no HEAD, no trailing slash, no encoded segment. */
function isWorkloadBearerAdmitted(req: NextRequest): boolean {
  return (
    req.method === "GET" &&
    WORKLOAD_BEARER_PATHS.includes(req.nextUrl.pathname) &&
    !req.nextUrl.pathname.includes("%")
  );
}

function signInRedirectUrl(req: NextRequest): URL {
  const url = new URL("/", req.url);
  const callbackUrl = `${req.nextUrl.pathname}${req.nextUrl.search}`;
  url.searchParams.set(SIGN_IN_PARAM, "1");
  url.searchParams.set(CALLBACK_PARAM, callbackUrl);
  return url;
}

// Perimeter denials are rejected here, before any route handler runs, so the
// request-scoped logger (wrapRouteHandlerWithLogging) never observes them —
// leaving auth failures invisible in Loki. Emit a structured denial event from
// the proxy instead. Lazy + fully guarded: observability must never crash the
// auth decision (or middleware init / tests).
let perimeterLogger: ReturnType<typeof makeLogger> | undefined;
function perimeterLog(): ReturnType<typeof makeLogger> {
  if (!perimeterLogger) {
    let nodeId = "unknown";
    try {
      nodeId = getNodeId();
    } catch {
      // repo-spec unavailable (e.g. test env) — fall back to "unknown".
    }
    perimeterLogger = makeLogger({ nodeId });
  }
  return perimeterLogger;
}

/** Why an unauthenticated /api/v1 request was rejected at the perimeter. */
type PerimeterDenyReason = "no_session" | "no_auth_secret" | "bad_key_format";

function logPerimeterDenial(
  req: NextRequest,
  reason: PerimeterDenyReason
): void {
  try {
    // Direct logger call (not logEvent): AUTH_PERIMETER_DENIED is an
    // operator-local event, and logEvent only types the shared registry —
    // the same pattern as ADAPTER_GITHUB_REPO_WRITE_ERROR / NODE_*_COMPLETE.
    perimeterLog().info(
      {
        event: EVENT_NAMES.AUTH_PERIMETER_DENIED,
        reqId: randomUUID(),
        routeId: "auth.perimeter",
        route: req.nextUrl.pathname,
        method: req.method,
        reason,
        status: 401,
      },
      EVENT_NAMES.AUTH_PERIMETER_DENIED
    );
  } catch {
    // Never let an observability failure break the auth perimeter.
  }
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl;
  const isPublicApi = isPublicApiRoute(pathname);
  const isAgentBearerRequest = isAgentApiRoute(pathname) && hasAgentBearer(req);

  // Workload bearer: exact path only; anywhere else in /api/v1 it is refused here, even with a session cookie and on a public path.
  if (isAgentApiRoute(pathname) && hasWorkloadBearer(req)) {
    if (isWorkloadBearerAdmitted(req)) return NextResponse.next();
    logPerimeterDenial(req, "bad_key_format");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Allow public namespace without authentication
  if (isPublicApi) {
    return NextResponse.next();
  }

  if (isAgentApiRoute(pathname) && hasMalformedRevocableBearer(req)) {
    logPerimeterDenial(req, "bad_key_format");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Resolve token once — reused for both page and API checks.
  // Only call getToken when the route actually needs auth checking.
  const needsAuth =
    pathname === "/" ||
    isAppRoute(pathname) ||
    (pathname.startsWith("/api/v1/") && !isAgentBearerRequest);
  const tokenSecret = authSecret || authOptions.secret;

  if (
    !tokenSecret &&
    pathname.startsWith("/api/v1/") &&
    !isAgentBearerRequest
  ) {
    logPerimeterDenial(req, "no_auth_secret");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const token =
    tokenSecret && needsAuth
      ? await getToken({ req, secret: tokenSecret })
      : null;

  const isLoggedIn = !!token;

  // --- Page-level routing (single authority, replaces client-side redirects) ---

  // Authenticated on landing page → redirect to /chat
  if (pathname === "/" && isLoggedIn) {
    return NextResponse.redirect(new URL("/chat", req.url));
  }

  // Unauthenticated on app routes → redirect to sign-in prompt with callback
  if (isAppRoute(pathname) && !isLoggedIn) {
    return NextResponse.redirect(signInRedirectUrl(req));
  }

  // --- API route protection ---

  // Protect /api/v1/* routes (except /api/v1/public/* which was early-returned above)
  // IMPORTANT: All route handlers under /api/v1 must still call getServerSession() server-side.
  // This proxy provides early rejection for unauthenticated requests, but handlers
  // are responsible for their own auth enforcement.
  // Public unauthenticated endpoints must use /api/v1/public/* namespace.
  if (pathname.startsWith("/api/v1/")) {
    if (isAgentBearerRequest) {
      return NextResponse.next();
    }
    if (!isLoggedIn) {
      logPerimeterDenial(req, "no_session");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  return NextResponse.next();
}

export const config = {
  // Run proxy on page routes (landing + app) and API routes for uniform auth perimeter
  matcher: [
    "/",
    "/chat/:path*",
    "/profile/:path*",
    "/credits/:path*",
    "/dashboard/:path*",
    "/gov/:path*",
    "/knowledge/:path*",
    "/metrics/:path*",
    "/nodes/:path*",
    "/schedules/:path*",
    "/setup/:path*",
    "/work/:path*",
    "/activity/:path*",
    "/identity/:path*",
    "/api/v1/:path*",
  ],
};
