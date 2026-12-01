// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/migration-divergence-binding`
 * Purpose: No manifest may ask the migrator to reset a divergent database (design v12, explicit-only).
 * Scope: Static scan of infra/ for the two reset bindings; does not touch a cluster or the network.
 * Invariants: Every env leaves MIGRATION_DIVERGENCE unset, which means refuse. A reset happens only through
 *   the explicit reset request (POST /api/v1/deploy/databases/reset), never through a manifest.
 * Side-effects: IO (reads infra/)
 * Links: https://cognidao.org/work/items/story.5036, scripts/db/migrate.mjs
 * @internal
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const BINDINGS = [
  "MIGRATION_DIVERGENCE",
  "MIGRATION_RESET_ABANDON_ALLOCATIONS",
] as const;

function files(relative: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, relative))) {
    const child = `${relative}/${entry}`;
    if (statSync(path.join(root, child)).isDirectory())
      out.push(...files(child));
    else out.push(child);
  }
  return out;
}

describe("migration divergence reset binding (story.5036)", () => {
  it("appears in no manifest under infra/, candidate-a included", () => {
    const offenders = files("infra").filter((file) =>
      BINDINGS.some((name) =>
        readFileSync(path.join(root, file), "utf8").includes(name)
      )
    );
    expect(offenders).toEqual([]);
  });
});
