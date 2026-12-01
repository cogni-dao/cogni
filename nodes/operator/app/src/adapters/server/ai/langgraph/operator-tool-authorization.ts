// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/ai/langgraph/operator-tool-authorization`
 * Purpose: Bind the Operator's existing node/FGA policy to the shared provider's host restriction.
 * Scope: Host authorization and audit only; the package owns tool execution and principal/subject guards.
 * Invariants: COLLABORATE_IS_CODE_ONLY; FGA_USES_REVIEWED_NODE; PER_CALL_ACTING_IDENTITY.
 * Side-effects: IO through the existing AuthorizationPort; structured audit logs.
 * Links: hub agent-run-authority, story.0085
 * @internal
 */
import type {
  ToolAuthzDecisionRecord,
  ToolAuthzRequirement,
} from "@cogni/ai-core";
import {
  type AuthorizationPort,
  type AuthzDecision,
  authzNodeResource,
  authzToolResource,
} from "@cogni/authorization-core";
import type { HostToolAuthorization } from "@cogni-dao/langgraph-graphs/inproc";
import { getExecutionScope } from "../execution-scope";
import { withRunNodeAuthorization } from "../run-node-authorization";

export function operatorToolAuthorization(
  policyById: ReadonlyMap<string, ToolAuthzRequirement | undefined>,
  authorization: AuthorizationPort | undefined,
  graphId: string,
  onDecision: (record: ToolAuthzDecisionRecord) => void
): HostToolAuthorization {
  return async (call) => {
    // The package binds its resolved principal and the original subject before this call.
    const scope = getExecutionScope();
    const actorId = scope.principalId
      ? `agent:${scope.principalId}`
      : undefined;
    const subjectId = scope.subjectUserId
      ? `user:${scope.subjectUserId}`
      : undefined;
    const tenantId = scope.billing.billingAccountId;
    const nodeId = scope.codeSubject?.nodeId ?? scope.nodeId;
    const covered = policyById.has(call.toolId);
    const requires = policyById.get(call.toolId);
    const policy =
      requires === "node.collaborate"
        ? "v0_collaborate"
        : requires
          ? "openfga_node"
          : "legacy_tool";
    // Preserve the existing undeclared-tool compatibility path.
    if (covered && requires === undefined && !authorization)
      return { decision: "allow" };
    let decision: AuthzDecision;
    if (!covered) {
      decision = {
        decision: "deny",
        code: "authz_unavailable",
        checks: [],
        reason: "missing_policy_coverage",
      };
    } else if (
      !actorId ||
      (requires !== undefined && !nodeId) ||
      (!tenantId && requires !== "node.collaborate")
    ) {
      decision = {
        decision: "deny",
        code: "authz_unavailable",
        checks: [],
        reason:
          !nodeId && requires !== undefined
            ? "missing_node"
            : "missing_identity",
      };
    } else if (requires === "node.collaborate") {
      decision = { decision: "allow", code: "authz_allowed", checks: [] };
    } else if (!authorization) {
      decision = {
        decision: "deny",
        code: "authz_unavailable",
        checks: [],
        reason: "no_authz_adapter",
      };
    } else {
      const port = withRunNodeAuthorization(authorization, scope.principalId);
      try {
        decision = await port.check({
          actorId,
          ...(subjectId ? { subjectId } : {}),
          action: requires ?? "tool.execute",
          resource: requires
            ? authzNodeResource(nodeId ?? "")
            : authzToolResource(call.toolId),
          context: {
            tenantId,
            runId: call.runId,
            toolCallId: call.toolCallId,
            graphId,
            ...(requires && nodeId ? { nodeId } : {}),
            ...(requires && scope.grantId ? { grantId: scope.grantId } : {}),
          },
        });
      } catch {
        decision = {
          decision: "deny",
          code: "authz_unavailable",
          checks: [],
          reason: "check_threw",
        };
      }
    }
    try {
      onDecision({
        toolName: call.toolId,
        toolCallId: call.toolCallId,
        decision:
          decision.decision === "allow"
            ? "allow"
            : decision.code === "authz_denied"
              ? "deny"
              : "unavailable",
        code: decision.code,
        policy,
        ...(decision.decision === "deny" && decision.reason !== undefined
          ? { reason: decision.reason }
          : {}),
        ...(actorId ? { actorId } : {}),
        ...(nodeId ? { nodeId } : {}),
        graphId,
        ...(scope.grantId ? { grantId: scope.grantId } : {}),
      });
    } catch {
      /* Audit failures must not change authority. */
    }
    return decision.decision === "allow"
      ? { decision: "allow" }
      : decision.code === "authz_unavailable"
        ? { decision: "unavailable", code: "authz_unavailable" }
        : { decision: "deny", code: "authz_denied" };
  };
}
