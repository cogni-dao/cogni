// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/migration-divergence-binding`
 * Purpose: Only the candidate-a operator overlay may ask the migrator to reset a divergent database.
 * Scope: Static scan of infra/ for the two reset bindings; does not touch a cluster or the network.
 * Invariants: Base, preview and production leave MIGRATION_DIVERGENCE unset, which means refuse.
 * Side-effects: IO (reads infra/)
 * Links: https://cognidao.org/work/items/story.5036, scripts/db/migrate.mjs
 * @internal
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";

const root = path.resolve(__dirname, "../..");
const BINDINGS = [
  "MIGRATION_DIVERGENCE",
  "MIGRATION_RESET_ABANDON_ALLOCATIONS",
] as const;
const CANDIDATE = "infra/k8s/overlays/candidate-a/operator/kustomization.yaml";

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
  it("appears only under infra/k8s/overlays/candidate-a", () => {
    const offenders = files("infra").filter(
      (file) =>
        !file.startsWith("infra/k8s/overlays/candidate-a/") &&
        BINDINGS.some((name) =>
          readFileSync(path.join(root, file), "utf8").includes(name)
        )
    );
    expect(offenders).toEqual([]);
  });

  it("is set to reset, with the test-fleet abandon binding, on the candidate-a migrate initContainer only", () => {
    const kustomization = yaml.parse(
      readFileSync(path.join(root, CANDIDATE), "utf8")
    ) as { patches: { target?: { name?: string }; patch?: string }[] };
    const ops = kustomization.patches
      .filter((p) => p.target?.name === "node-app" && p.patch)
      .flatMap(
        (p) =>
          yaml.parse(p.patch as string) as {
            op: string;
            path: string;
            value?: { name?: string; value?: string };
          }[]
      )
      .filter((op) => BINDINGS.some((name) => op.value?.name === name));
    expect(ops.map((op) => [op.path, op.value])).toEqual([
      [
        "/spec/template/spec/initContainers/0/env/1",
        { name: "MIGRATION_DIVERGENCE", value: "reset" },
      ],
      [
        "/spec/template/spec/initContainers/0/env/2",
        { name: "MIGRATION_RESET_ABANDON_ALLOCATIONS", value: "test-fleet" },
      ],
    ]);
  });
});
