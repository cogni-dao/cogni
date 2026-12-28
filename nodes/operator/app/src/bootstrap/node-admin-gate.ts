// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/node-admin-gate`
 * Purpose: The ONE node-admin check for the DAO-goal privileges (task.5286, dao-goals-design):
 *   starting a goal and, through the published contribution service, every hub merge. Each is an OpenFGA `node.administer` check
 *   on THIS node, run before the side effect. Work-item priority is not gated here (task.5306).
 * Scope: Pure helper over an injected AuthorizationPort. Returns a typed decision; callers own the
 *   HTTP body, logging and error mapping. No second authority, no new role, no model change.
 * Invariants:
 *   - GOAL_CHANGE_IS_NODE_ADMIN: the relation is the existing `admin`
 *     (`relationForAuthzAction("node.administer")`) on `node:<nodeId>`.
 *   - CHECK_BEFORE_SIDE_EFFECT: callers run this before any write.
 *   - FAIL_CLOSED_WITH_DISTINCTION: deny → 403 `authz_denied`; no adapter, a missing actor, an
 *     adapter-reported outage or a thrown check → 503 `authz_unavailable`. Never conflated.
 * Side-effects: IO (one OpenFGA check via the injected port)
 * Links: https://cognidao.org/knowledge/authz-port-contract, src/app/_lib/node-rbac.ts, task.5286, task.5306
 * @public
 */

import {
  type AuthorizationPort,
  authzNodeResource,
} from "@cogni/authorization-core";
import type { NodeAdminAuthority } from "@cogni-dao/knowledge-store";

export type NodeAdminDenied = {
  readonly ok: false;
  readonly status: 403;
  readonly errorCode: "authz_denied";
};

export type NodeAdminUnavailable = {
  readonly ok: false;
  readonly status: 503;
  readonly errorCode: "authz_unavailable";
  readonly reason: string;
};

export type NodeAdminGate =
  | { readonly ok: true }
  | NodeAdminDenied
  | NodeAdminUnavailable;

const DENIED: NodeAdminDenied = {
  ok: false,
  status: 403,
  errorCode: "authz_denied",
};

export function nodeAdminUnavailable(reason: string): NodeAdminUnavailable {
  return { ok: false, status: 503, errorCode: "authz_unavailable", reason };
}

/**
 * Check that `userId` holds `node.administer` on `nodeId`.
 * `userId` is the bare user id (agents register as users); the actor is `user:<userId>`.
 */
export async function checkNodeAdmin(
  authorization: AuthorizationPort | undefined,
  input: { readonly userId: string | undefined; readonly nodeId: string }
): Promise<NodeAdminGate> {
  if (!authorization) return nodeAdminUnavailable("no_authz_adapter");
  if (!input.userId) return nodeAdminUnavailable("missing_actor");

  let decision: Awaited<ReturnType<AuthorizationPort["check"]>>;
  try {
    decision = await authorization.check({
      actorId: `user:${input.userId}`,
      action: "node.administer",
      resource: authzNodeResource(input.nodeId),
      context: { tenantId: input.nodeId, nodeId: input.nodeId },
    });
  } catch {
    return nodeAdminUnavailable("check_threw");
  }

  if (decision.decision === "allow") return { ok: true };
  return decision.code === "authz_unavailable"
    ? nodeAdminUnavailable(decision.reason ?? "authz_unavailable")
    : DENIED;
}

/** JSON body for a failed gate — the same vocabulary as the other node-scoped routes. */
export function nodeAdminFailureBody(
  gate: NodeAdminDenied | NodeAdminUnavailable,
  action: string
): { error: string; errorCode: string; action: string } {
  return gate.errorCode === "authz_denied"
    ? { error: "not authorized", errorCode: gate.errorCode, action }
    : {
        error: "authorization unavailable",
        errorCode: gate.errorCode,
        action,
      };
}

/**
 * The published contribution service's node-admin authority (MERGE_IS_NODE_ADMIN), answered by
 * this node's one `node.administer` check. The port is read per call: the container builds the
 * authorization adapter after the knowledge store.
 */
export function createNodeAdminAuthority(
  authorization: () => AuthorizationPort | undefined,
  nodeId: string
): NodeAdminAuthority {
  return {
    check: async (actor) => {
      const gate = await checkNodeAdmin(authorization(), {
        userId: actor.userId,
        nodeId,
      });
      if (gate.ok) return { ok: true };
      return gate.errorCode === "authz_denied"
        ? { ok: false, errorCode: "authz_denied" }
        : { ok: false, errorCode: "authz_unavailable", reason: gate.reason };
    },
  };
}
