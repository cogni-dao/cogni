// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/goal-loop/attribution`
 * Purpose: The named system attribution of the goal loop's EDO writes.
 * Scope: One value. The goal loop is the operator's own scheduled mechanism, not a person's request, so its writes name the system principal as actor and carry no requester or run.
 * Invariants:
 *   - HOST_BUILDS_IT: built here from a host constant; no request field feeds it.
 * Side-effects: none
 * Links: hub activity-attribution
 * @internal
 */

import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared";
import { routeAttribution, type WriteAttribution } from "@cogni/work-items";

export const GOAL_LOOP_ATTRIBUTION: WriteAttribution = routeAttribution(
  COGNI_SYSTEM_PRINCIPAL_USER_ID
);
