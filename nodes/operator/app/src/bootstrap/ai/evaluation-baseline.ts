// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/ai/evaluation-baseline`
 * Purpose: Bind published mission-loop contracts while preserving operator authorization metadata.
 * Scope: Node-owned composition only; no copied tool implementations or graph prompts.
 * Invariants:
 *   - HOST_POLICY_PRESERVED: every replaced contract keeps its existing operator requires gate.
 *   - RELEASE_OWNS_BEHAVIOR: the baseline tool schemas come from the immutable tools release.
 *   - SHARED_WORK_ITEM_WRITES_JOIN: core__work_item_update and core__work_item_artifact_record come from the shared bundle with the
 *     node.collaborate tier the retired transition tool carried; the shared contracts' own requires scope is replaced, never extended.
 *   - OTHER_TOOLS_UNCHANGED: product/VCS tools retain their existing bindings and runtime policy.
 * Side-effects: none
 * Links: hub adopt-node-package-release, story.5111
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
/** The shared work-item write tools the operator adds to its bundle; each takes `OPERATOR_WORK_ITEM_WRITE_REQUIRES`. */
export const SHARED_WORK_ITEM_WRITE_IDS = [
  "core__work_item_update",
  "core__work_item_artifact_record",
] as const;
/** The tier the retired work-item transition tool declared. */
export const OPERATOR_WORK_ITEM_WRITE_REQUIRES = "node.collaborate" as const;
const sharedById = new Map(
  SHARED_TOOL_BUNDLE.map((tool) => [tool.contract.name, tool])
);

const sharedWorkItemWrites: readonly CatalogBoundTool[] =
  SHARED_WORK_ITEM_WRITE_IDS.map((id) => {
    const shared = sharedById.get(id);
    if (!shared) throw new Error(`Missing shared work-item tool: ${id}`);
    return {
      ...shared,
      contract: {
        ...shared.contract,
        requires: OPERATOR_WORK_ITEM_WRITE_REQUIRES,
      },
    } as CatalogBoundTool;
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
  ...sharedWorkItemWrites,
];
