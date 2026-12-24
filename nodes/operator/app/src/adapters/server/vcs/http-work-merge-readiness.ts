// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/vcs/http-work-merge-readiness`
 * Purpose: EdDSA-signed HTTP client implementing `WorkMergeReadinessPort` against a
 *   sovereign node's `GET /api/v1/work/items/{id}/merge-readiness` endpoint.
 * Scope: Signs a fresh short-lived assertion per call (`sub: "merge-gate"`,
 *   `aud: urn:cogni:node:<nodeId>`, `scope: "work_item:read"`), validates the wire
 *   receipt via `MergeReadinessReceiptSchema`, and maps failures to typed results.
 * Invariants:
 *   - SIGN_PER_CALL: fresh JWT per HTTP request; zero shared secrets.
 *   - NO_TOKEN_IN_LOGS: never logs Authorization headers, raw JWTs, or seeds.
 *   - FAIL_CLOSED_TIMEOUT: 10s AbortSignal deadline on every upstream request.
 * Side-effects: IO (HTTPS GET to target node)
 * Links: nodes/operator/app/src/bootstrap/vcs/merge-gate-signer.ts,
 *   nodes/operator/app/src/ports/work-merge-readiness.port.ts
 * @internal
 */

import { MergeReadinessReceiptSchema } from "@cogni/node-contracts";
import type {
  CheckWorkMergeReadinessInput,
  WorkMergeReadinessPort,
  WorkMergeReadinessResult,
} from "@/ports";

export interface HttpWorkMergeReadinessDeps {
  readonly service: string;
  readonly scope: string;
  readonly findTargetOrigin: (nodeId: string) => string | undefined;
  readonly authorizationHeader: (request: {
    readonly service: string;
    readonly audienceNodeId: string;
    readonly scope: string;
  }) => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const WORK_ITEM_ID_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/i;

function isSafeWorkItemId(id: string): boolean {
  return WORK_ITEM_ID_PATTERN.test(id) && !id.includes("..");
}

export function createHttpWorkMergeReadiness(
  deps: HttpWorkMergeReadinessDeps
): WorkMergeReadinessPort {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async check(
      input: CheckWorkMergeReadinessInput
    ): Promise<WorkMergeReadinessResult> {
      if (!isSafeWorkItemId(input.workItemId)) {
        return {
          ok: false,
          reason: "invalid_input",
          status: 400,
          errorCode: "invalid_input",
          message: `invalid workItemId '${input.workItemId}'`,
        };
      }
      const origin = deps.findTargetOrigin(input.nodeId);
      if (!origin) {
        return {
          ok: false,
          reason: "unavailable",
          message: `Node ${input.nodeId} is not listed in service-links.yaml`,
        };
      }

      let authHeader: string;
      try {
        authHeader = await deps.authorizationHeader({
          service: deps.service,
          audienceNodeId: input.nodeId,
          scope: deps.scope,
        });
      } catch {
        return {
          ok: false,
          reason: "unavailable",
          message: "merge-gate signing key is unavailable",
        };
      }

      const params = new URLSearchParams({
        prUrl: input.prUrl,
        headSha: input.headSha,
      });
      const url = `${origin.replace(/\/$/, "")}/api/v1/work/items/${encodeURIComponent(input.workItemId)}/merge-readiness?${params.toString()}`;

      let response: Response;
      try {
        response = await fetchFn(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: authHeader,
          },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return {
          ok: false,
          reason: "unavailable",
          message: "upstream merge-readiness endpoint unreachable or timed out",
        };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          reason: "not_authorized",
          status: response.status,
          message: `node rejected merge-gate credential (HTTP ${response.status}); enroll via POST /api/v1/nodes/{id}/merge-gate/enroll and approve in /admin/ai-access`,
        };
      }
      if (response.status === 404) {
        return {
          ok: false,
          reason: "not_found",
          status: 404,
          message: `work item ${input.workItemId} not found on node ${input.nodeId}`,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          reason: "unavailable",
          status: response.status,
          message: `upstream merge-readiness returned HTTP ${response.status}`,
        };
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        return {
          ok: false,
          reason: "invalid_response",
          status: response.status,
          message: "upstream merge-readiness returned invalid JSON",
        };
      }

      const parsed = MergeReadinessReceiptSchema.safeParse(rawBody);
      if (!parsed.success) {
        return {
          ok: false,
          reason: "invalid_response",
          status: response.status,
          message: "upstream merge-readiness receipt failed schema validation",
        };
      }

      return { ok: true, receipt: parsed.data };
    },
  };
}
