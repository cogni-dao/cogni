// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/operator-graphs`
 * Purpose: Compose operator-owned product graphs with the shared triage program the operator adopts from node-template.
 * Scope: Catalog binding only; shared graph and tool implementations stay in immutable packages.
 * Invariants:
 *   - OPERATOR_CATALOG_IS_LOCAL
 *   - WORK_PRIORITIZER_IS_SHARED (story.5108): the `work-prioritizer` slot is node-template's triage program, not a
 *     local graph. It scores and routes items through core__work_item_update and core__work_item_artifact_record
 *     and files no EDO. The operator keeps no copy of it.
 *   - SHARED_PROGRAM_SHARES_ITS_RUNNER: the shared program's run hooks, model tiers and guide reads live in the
 *     shared package's in-process runner, so a shared graph factory runs through `createSharedInProcGraphRunner` (a local graph
 *     keeps the local runner, whose runtime context is a different module instance).
 * Side-effects: none
 * Links: hub adopt-node-package-release, mission-loop-expert, story.5108
 * @public
 */

import {
  DEFAULT_LANGGRAPH_GRAPH_ID,
  type LangGraphCatalog,
  OPERATOR_LANGGRAPH_CATALOG,
  OPERATOR_LANGGRAPH_GRAPH_IDS,
} from "@cogni/langgraph-graphs";

import {
  createInProcGraphRunner as createSharedInProcGraphRunner,
  LANGGRAPH_CATALOG as SHARED_LANGGRAPH_CATALOG,
} from "@cogni/shared-langgraph-graphs";

const sharedWorkPrioritizer = SHARED_LANGGRAPH_CATALOG["work-prioritizer"];
if (!sharedWorkPrioritizer)
  throw new Error("Shared release is missing work-prioritizer");
export const LANGGRAPH_CATALOG: LangGraphCatalog = {
  ...OPERATOR_LANGGRAPH_CATALOG,
  // The shared and local catalog types are structurally one shape from two package instances.
  "work-prioritizer":
    sharedWorkPrioritizer as unknown as LangGraphCatalog[string],
};

/** Whether `factory` is a graph of the shared package, which must run on the shared package's runner. */
export function isSharedGraphFactory(factory: unknown): boolean {
  return Object.values(SHARED_LANGGRAPH_CATALOG).some(
    (entry) => entry.graphFactory === factory
  );
}
export { createSharedInProcGraphRunner };
export {
  DEFAULT_LANGGRAPH_GRAPH_ID,
  OPERATOR_LANGGRAPH_GRAPH_IDS as LANGGRAPH_GRAPH_IDS,
};
export * from "@cogni/langgraph-graphs/graphs";
