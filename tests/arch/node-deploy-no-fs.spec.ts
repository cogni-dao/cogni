// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/arch/node-deploy-no-fs`
 * Purpose: Verifies ESLint blocks filesystem imports and preserves feature layer restrictions in non-test node-deploy modules.
 * Scope: Covers fs, node:fs, fs/promises, node:fs/promises, and inherited FEATURES_RESTRICTED_IMPORT_PATTERNS in eslint.config.mjs. Does NOT test dependency-cruiser layer rules.
 * Invariants: Non-test features/node-deploy modules cannot import fs APIs or forbidden layer paths; test files and repo-spec imports stay permitted.
 * Side-effects: IO (creates temporary ESLint fixture files via runEslint)
 * Links: eslint.config.mjs, eslint/ui-governance.config.mjs, nodes/operator/app/src/features/node-deploy/deployment-envs.ts
 * @public
 */

import { describe, expect, it } from "vitest";

import { lintFixture } from "../lint/eslint/runEslint";

describe("node-deploy filesystem import guard", () => {
  it.each([
    [
      'import { readFileSync } from "node:fs"; export const r = readFileSync;',
      "node:fs",
    ],
    ['import fs from "fs"; export const r = fs.readFileSync;', "fs"],
    [
      'import { readFile } from "node:fs/promises"; export const r = readFile;',
      "node:fs/promises",
    ],
    [
      'import { readFile } from "fs/promises"; export const r = readFile;',
      "fs/promises",
    ],
  ])("blocks %s (%s) in non-test node-deploy feature modules", async (code, specifier) => {
    const { errors, messages } = await lintFixture(
      "nodes/operator/app/src/features/node-deploy/probe.ts",
      code,
      { focusRulePrefixes: ["no-restricted-imports"] }
    );
    expect(
      errors,
      `Expected no-restricted-imports error for ${specifier}`
    ).toBeGreaterThan(0);
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(
      true
    );
  });

  it("allows node:fs imports in node-deploy test files", async () => {
    const { errors, warnings } = await lintFixture(
      "nodes/operator/app/src/features/node-deploy/probe.test.ts",
      'import { readFileSync } from "node:fs"; export const r = readFileSync;',
      { focusRulePrefixes: ["no-restricted-imports"] }
    );
    expect(errors).toBe(0);
    expect(warnings).toBe(0);
  });

  it("allows pure @cogni/repo-spec imports in non-test node-deploy modules", async () => {
    const { errors, warnings } = await lintFixture(
      "nodes/operator/app/src/features/node-deploy/probe.ts",
      'import { extractNodeDeploymentEnvs } from "@cogni/repo-spec"; export const fn = extractNodeDeploymentEnvs;',
      { focusRulePrefixes: ["no-restricted-imports"] }
    );
    expect(errors).toBe(0);
    expect(warnings).toBe(0);
  });

  it.each([
    [
      'import { Button } from "@/components/vendor/ui-primitives/shadcn/button"; export const b = Button;',
      "@/components/vendor/**",
    ],
    ['import { cn } from "@/styles/ui"; export const c = cn;', "@/styles/**"],
    [
      'import { x } from "@/adapters/server/foo"; export const v = x;',
      "@/adapters/**",
    ],
    [
      'import { c } from "@/bootstrap/container"; export const x = c;',
      "@/bootstrap/**",
    ],
    ['import { y } from "@/core/foo"; export const z = y;', "@/core/**"],
  ])("preserves inherited feature pattern %s (%s) in non-test node-deploy modules", async (code, pattern) => {
    const { errors, messages } = await lintFixture(
      "nodes/operator/app/src/features/node-deploy/probe.ts",
      code,
      { focusRulePrefixes: ["no-restricted-imports"] }
    );
    expect(
      errors,
      `Expected no-restricted-imports error for ${pattern}`
    ).toBeGreaterThan(0);
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(
      true
    );
  });
});
