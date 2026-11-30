// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/packages/node-migrator/parity`
 * Purpose: Prove the operator's pinned twin (scripts/db/migration-divergence.mjs) and the published `@cogni-dao/node-migrator` decide identically, by running the SAME fixture cases through both.
 * Scope: Pure functions and exported constants only; does not touch a database. The operator migrator is COPY'd standalone into its image and cannot import the package, so the twin stays until it adopts it.
 * Invariants: TWIN_PARITY: every shared case yields the same outcome from both implementations.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036, packages/node-migrator/tests/fixtures/divergence-cases.json
 * @internal
 */

import { describe, expect, it } from "vitest";
import * as pkg from "../../../packages/node-migrator/src/divergence";
import {
  cases,
  expected,
  runCase,
} from "../../../packages/node-migrator/tests/fixtures/run-cases";
import * as twin from "../../../scripts/db/migration-divergence.mjs";

describe("operator twin vs @cogni-dao/node-migrator", () => {
  for (const c of cases)
    it(`${c.fn}: ${c.name}`, () => {
      const fromTwin = runCase(twin, c);
      expect(fromTwin).toEqual(expected(c, "twin"));
      const fromPackage = runCase(pkg, c);
      expect(fromPackage).toEqual(expected(c, "package"));
      // Identical everywhere except the cases that DECLARE a package-only default (packageReturns).
      if (c.packageReturns === undefined) expect(fromPackage).toEqual(fromTwin);
    });

  it("differs only in the documented default: unset or empty MIGRATION_DIVERGENCE", () => {
    const differing = cases.filter((c) => c.packageReturns !== undefined);
    expect(differing.length).toBeGreaterThan(0);
    for (const c of differing) {
      expect(c.fn).toBe("resolveDivergenceMode");
      expect(String(c.args[0] ?? "").trim()).toBe("");
      expect(runCase(twin, c)).toEqual({ returns: "refuse" });
      expect(runCase(pkg, c)).toEqual({ returns: "report" });
    }
  });

  it("shares the constants the wipe and the allocation guard depend on", () => {
    const constants = (m: typeof pkg | typeof twin) => ({
      DIVERGENCE_MODES: m.DIVERGENCE_MODES,
      RESET_ENVIRONMENT: m.RESET_ENVIRONMENT,
      ABANDON_ALLOCATIONS_BINDING: m.ABANDON_ALLOCATIONS_BINDING,
      OPEN_ALLOCATION_STATES: m.OPEN_ALLOCATION_STATES,
      WIPE_LOCK_TIMEOUT: m.WIPE_LOCK_TIMEOUT,
      WIPE_MAX_TRIES: m.WIPE_MAX_TRIES,
      PRESERVED_FOREIGN_FUNCTION: m.PRESERVED_FOREIGN_FUNCTION,
    });
    expect(constants(pkg)).toEqual(constants(twin));
  });

  it("quotes identifiers identically", () => {
    for (const name of ["users", 'we"ird', ""])
      expect(pkg.quoteIdent(name)).toBe(twin.quoteIdent(name));
  });
});
