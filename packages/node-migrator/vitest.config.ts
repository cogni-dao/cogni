// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/vitest.config`
 * Purpose: Vitest configuration for node-migrator package tests.
 * Scope: Package-local pure-function tests only; does not need a database.
 * Invariants: Tests import only this package's `./src`.
 * Side-effects: none
 * Links: vitest.workspace.ts
 * @internal
 */

import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "node-migrator",
    globals: true,
    environment: "node",
    include: ["tests/**/*.{test,spec}.ts"],
    exclude: ["node_modules", "dist"],
  },
});
