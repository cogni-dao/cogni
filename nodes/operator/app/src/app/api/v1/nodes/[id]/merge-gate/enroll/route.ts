// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/nodes/[id]/merge-gate/enroll`
 * Purpose: One-time bootstrap endpoint asking a sovereign node to enroll the operator's
 *   `merge-gate` service identity (`scope: "work_item:read"`) using an EdDSA service
 *   assertion JWT.
 * Scope: Kept separate from the recurring `POST /api/v1/vcs/merge` workflow so merging
 *   never silently triggers enrollment requests.
 * Invariants:
 *   - ZERO_SHARED_SECRET: authenticates via EdDSA assertion (`sub: "merge-gate"`,
 *     `aud: urn:cogni:node:<nodeId>`, `scope: "work_item:read"`).
 *   - NO_TOKEN_IN_LOGS: only logs `nodeId`, `slug`, `status`, `kid`, `enrollmentStatus`,
 *     and `durationMs`.
 *   - SELF_IS_IN_PROCESS: the operator's own node returns `in_process` with no HTTP call.
 * Side-effects: IO (DB node lookup, OpenFGA check, outbound HTTPS POST to target node)
 * Links: packages/node-contracts/src/vcs.merge-gate-enroll.v1.contract.ts,
 *   nodes/operator/app/src/bootstrap/vcs/merge-gate-signer.ts
 * @public
 */

import { mergeGateEnrollOperation } from "@cogni/node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { resolveNodeAndAuthorize } from "@/app/_lib/node-rbac";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { assertionKid } from "@/bootstrap/review/remote-knowledge";
import {
  getMergeGateSigner,
  MERGE_GATE_SCOPE,
  MERGE_GATE_SERVICE,
} from "@/bootstrap/vcs/merge-gate-signer";
import { findServiceLinkTarget, getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES } from "@/shared/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ENROLL_TIMEOUT_MS = 10_000;

function parseEnrollmentStatus(body: unknown): "pending" | "granted" {
  if (!body || typeof body !== "object") return "pending";
  const record = body as Record<string, unknown>;
  if (record.granted === true) return "granted";
  const status =
    typeof record.status === "string"
      ? record.status
      : typeof record.enrollmentStatus === "string"
        ? record.enrollmentStatus
        : typeof record.state === "string"
          ? record.state
          : "";
  if (
    status === "granted" ||
    status === "approved" ||
    status === "active" ||
    status === "enabled"
  ) {
    return "granted";
  }
  return "pending";
}

export const POST = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "nodes.merge_gate.enroll",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!context) throw new Error("context required for dynamic routes");
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const startedAt = performance.now();
    const durationMs = () => Math.round(performance.now() - startedAt);
    const { id } = await context.params;

    // Validate optional empty JSON body gracefully (empty request body allowed).
    const rawText = await request.text();
    if (rawText.trim().length > 0) {
      let jsonBody: unknown;
      try {
        jsonBody = JSON.parse(rawText);
      } catch {
        return NextResponse.json(
          { error: "invalid JSON body", errorCode: "validation_error" },
          { status: 400 }
        );
      }
      if (!mergeGateEnrollOperation.input.safeParse(jsonBody).success) {
        return NextResponse.json(
          { error: "invalid request body", errorCode: "validation_error" },
          { status: 400 }
        );
      }
    }

    const gate = await resolveNodeAndAuthorize({
      id,
      userId: sessionUser.id,
      action: "node.flight",
    });
    if (!gate.ok) {
      ctx.log.warn(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          outcome: "error",
          errorCode: gate.errorCode,
          status: gate.status,
          slug: gate.slug ?? id,
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(
        { error: gate.errorCode, errorCode: gate.errorCode },
        { status: gate.status }
      );
    }

    const { nodeId, slug } = gate.node;
    if (nodeId === getNodeId()) {
      const payload = mergeGateEnrollOperation.output.parse({
        nodeId,
        slug,
        targetOrigin: null,
        service: MERGE_GATE_SERVICE,
        scope: MERGE_GATE_SCOPE,
        enrollmentStatus: "in_process",
        nextAction:
          "Operator uses in-process merge-readiness evaluation; no remote enrollment required.",
      });
      ctx.log.info(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          slug,
          status: 200,
          enrollmentStatus: "in_process",
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(payload, { status: 200 });
    }

    const target = findServiceLinkTarget(nodeId);
    if (!target) {
      ctx.log.warn(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          slug,
          status: 422,
          errorCode: "merge_gate_target_unlisted",
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(
        {
          error: `Node '${slug}' (${nodeId}) is not listed in service-links.yaml`,
          errorCode: "merge_gate_target_unlisted",
        },
        { status: 422 }
      );
    }

    const env = serverEnv();
    const signerResult = await getMergeGateSigner({
      mergeGateSeedHex: env.MERGE_GATE_SIGNING_SEED,
      gitReviewSeedHex: env.GIT_REVIEW_SIGNING_SEED,
      appBaseUrl: env.APP_BASE_URL,
    });
    if (!signerResult.ok) {
      ctx.log.warn(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          slug,
          status: 503,
          errorCode: "merge_gate_signer_unavailable",
          reason: signerResult.reason,
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(
        {
          error: "merge-gate signing key is not configured",
          errorCode: "merge_gate_signer_unavailable",
        },
        { status: 503 }
      );
    }

    const authHeader = await signerResult.signer.authorizationHeader({
      service: MERGE_GATE_SERVICE,
      audienceNodeId: nodeId,
      scope: MERGE_GATE_SCOPE,
    });
    const kid = assertionKid({ authorization: authHeader });

    const enrollUrl = `${target.origin.replace(/\/$/, "")}/api/v1/public/agent/service-enrollments`;
    let upstream: Response;
    try {
      upstream = await fetch(enrollUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: authHeader,
        },
        body: JSON.stringify({ scope: MERGE_GATE_SCOPE }),
        signal: AbortSignal.timeout(ENROLL_TIMEOUT_MS),
      });
    } catch {
      ctx.log.warn(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          slug,
          status: 502,
          kid,
          errorCode: "merge_gate_enroll_unreachable",
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(
        {
          error: "target node service-enrollments endpoint unreachable",
          errorCode: "merge_gate_enroll_unreachable",
        },
        { status: 502 }
      );
    }

    let upstreamBody: unknown = null;
    try {
      upstreamBody = await upstream.json();
    } catch {
      upstreamBody = null;
    }

    if (!upstream.ok && upstream.status !== 409) {
      ctx.log.warn(
        {
          event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
          reqId: ctx.reqId,
          routeId: ctx.routeId,
          nodeId,
          slug,
          status: upstream.status,
          kid,
          errorCode: "merge_gate_enroll_failed",
          durationMs: durationMs(),
        },
        EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
      );
      return NextResponse.json(
        {
          error: `target node rejected merge-gate enrollment (HTTP ${upstream.status})`,
          errorCode: "merge_gate_enroll_failed",
        },
        { status: 502 }
      );
    }

    const enrollmentStatus =
      upstream.status === 409 ? "pending" : parseEnrollmentStatus(upstreamBody);
    const httpStatus =
      enrollmentStatus === "granted" ||
      upstream.status === 200 ||
      upstream.status === 409
        ? 200
        : 201;

    const payload = mergeGateEnrollOperation.output.parse({
      nodeId,
      slug,
      targetOrigin: target.origin,
      service: MERGE_GATE_SERVICE,
      scope: MERGE_GATE_SCOPE,
      enrollmentStatus,
      nextAction:
        enrollmentStatus === "granted"
          ? `Enrollment is active for ${MERGE_GATE_SERVICE} (${MERGE_GATE_SCOPE}).`
          : `Ask a node admin to toggle ${MERGE_GATE_SERVICE} (${MERGE_GATE_SCOPE}) On in ${target.origin.replace(/\/$/, "")}/admin/ai-access`,
    });

    ctx.log.info(
      {
        event: EVENT_NAMES.VCS_MERGE_GATE_ENROLLED,
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        nodeId,
        slug,
        status: upstream.status,
        kid,
        enrollmentStatus,
        durationMs: durationMs(),
      },
      EVENT_NAMES.VCS_MERGE_GATE_ENROLLED
    );

    return NextResponse.json(payload, { status: httpStatus });
  }
);
