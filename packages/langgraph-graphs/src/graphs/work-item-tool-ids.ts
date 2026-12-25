// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/langgraph-graphs/graphs/work-item-tool-ids`
 * Purpose: The ids of the two shared work-item write tools the operator graphs select.
 * Scope: String constants only. Does NOT define or bind the tools; they come from the shared `@cogni-dao/ai-tools` release, bound by the operator app.
 * Invariants:
 *   - LOCAL_IDS_NOT_A_DEPENDENCY: this private package has no shared ai-tools dependency (a new importer would need its own
 *     `@cogni-dao/*` peer keys), so the two ids are repeated here; the operator's tool-bundle unit test fails when either drifts from the release.
 * Side-effects: none
 * Links: hub adopt-node-package-release
 * @public
 */

/** `core__work_item_update`: patch an item's status, scores and labels through the store's gates. */
export const WORK_ITEM_UPDATE_NAME = "core__work_item_update" as const;

/** `core__work_item_artifact_record`: record the artifact a status gate needs. */
export const WORK_ITEM_ARTIFACT_RECORD_NAME =
  "core__work_item_artifact_record" as const;
