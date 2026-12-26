// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/review/remote-transport-seam`
 * Purpose: Bound the CD10 seam of task.5448. Linked-node review fails closed: no transport factory, so no target is available
 *   and the review route answers 503, even though the installed shared ai-tools exports `createRemoteKnowledgeTransport`.
 * Scope: The real registry and the real review route guard, no fakes.
 * Invariants:
 *   - Owner operator story.5167; expiry 2027-01-31.
 *   - Closing proof: the lookup is replaced by a static import of the shared transport and this test is deleted with it.
 * Side-effects: none
 * Links: src/bootstrap/review/remote-knowledge.ts, task.5448
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
  getRemoteReaderRegistry,
  resetRemoteReaderRegistry,
  resolveTransportFactory,
} from "@/bootstrap/review/remote-knowledge";

describe("runtime transport seam (CD10, task.5448)", () => {
  it("returns no factory, so no linked node is available and the review answers 503", () => {
    expect(resolveTransportFactory()).toBeUndefined();
    resetRemoteReaderRegistry();
    expect(
      getRemoteReaderRegistry().available({
        alias: "seam-probe",
        nodeId: "00000000-0000-4000-8000-000000000000",
        origin: "https://seam-probe.example",
      })
    ).toBe(false);
  });
});
