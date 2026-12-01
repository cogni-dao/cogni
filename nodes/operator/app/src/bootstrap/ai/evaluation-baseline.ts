// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/evaluation-baseline`
 * Purpose: Bind published mission-loop contracts while preserving operator authorization metadata.
 * Scope: Node-owned composition only; no copied tool implementations or graph prompts.
 * Invariants:
 *   - HOST_POLICY_PRESERVED: every replaced contract keeps its existing operator requires gate.
 *   - RELEASE_OWNS_BEHAVIOR: the baseline tool schemas come from the immutable tools release.
 *   - TRIAGE_TOOLS_REUSE_THE_COLLABORATE_GATE (story.5108): the shared triage program's tools that the operator
 *     had no contract for (work item update, artifact record, the measured goal reads) join under `node.collaborate`,
 *     the tier `core__work_item_transition` and PATCH /api/v1/work/items/{id} already use. No new grant or scope.
 *   - OTHER_TOOLS_UNCHANGED: product/VCS tools retain their existing bindings and runtime policy.
 * Side-effects: none
 * Links: hub adopt-node-package-release, story.5111, story.5108
 * @internal
 */

import { type CatalogBoundTool, CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import { CORE_TOOL_BUNDLE as SHARED_TOOL_BUNDLE } from "@cogni/shared-ai-tools";

const baselineIds = new Set([
  "core__goal_list",
  "core__work_item_query",
  "core__knowledge_search",
  "core__edo_decide",
  "core__get_current_time",
]);
/** The shared triage program's tools the operator bundle did not carry. */
const triageIds = [
  "core__work_item_update",
  "core__work_item_artifact_record",
  "core__goal_progress",
  "core__metric_list",
  "core__metric_read",
  "core__metric_history",
] as const;
const sharedById = new Map(
  SHARED_TOOL_BUNDLE.map((tool) => [tool.contract.name, tool])
);

const triageTools: readonly CatalogBoundTool[] = triageIds.map((id) => {
  const shared = sharedById.get(id);
  if (!shared) throw new Error(`Missing shared triage tool: ${id}`);
  return {
    ...shared,
    contract: { ...shared.contract, requires: "node.collaborate" },
  };
});

export const OPERATOR_CORE_TOOL_BUNDLE: readonly CatalogBoundTool[] = [
  ...CORE_TOOL_BUNDLE.map((local) => {
    if (!baselineIds.has(local.contract.name)) return local;
    const shared = sharedById.get(local.contract.name);
    if (!shared)
      throw new Error(`Missing shared evaluation tool: ${local.contract.name}`);
    if (local.contract.requires === undefined) {
      throw new Error(
        `Missing operator policy for shared evaluation tool: ${local.contract.name}`
      );
    }
    return {
      ...shared,
      contract: { ...shared.contract, requires: local.contract.requires },
    };
  }),
  ...triageTools,
];
