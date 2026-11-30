// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/tsup.config`
 * Purpose: Build configuration for the node-migrator package.
 * Scope: Build tooling only. Does not contain runtime code.
 * Invariants: ESM for Node 22; drizzle-orm and postgres stay external peers; the CLI keeps its shebang.
 * Side-effects: IO
 * Links: https://cognidao.org/knowledge/publish-shared-runtime-core
 * @internal
 */

import { defineConfig } from "tsup";

export const tsupConfig = defineConfig({
  entry: ["src/index.ts", "src/cli.ts"],
  format: ["esm"],
  dts: false,
  clean: true,
  sourcemap: true,
  platform: "node",
  target: "node22",
});

export default tsupConfig;
