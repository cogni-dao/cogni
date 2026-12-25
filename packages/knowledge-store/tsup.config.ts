// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/operator-knowledge-store/tsup.config`
 * Purpose: Build configuration for knowledge-store package.
 * Scope: Build tooling only; does not contain runtime code.
 * Invariants: Output must be ESM with type declarations. Separate entrypoints per subpath.
 * Side-effects: IO
 * Links: https://node-template.cognidao.org/knowledge/package-isolation-rules
 * @internal
 */

import { defineConfig } from "tsup";

export const tsupConfig = defineConfig({
  entry: [
    "src/index.ts",
    "src/domain/contribution-schemas.ts",
    "src/domain/goal-loop.ts",
    "src/adapters/doltgres/index.ts",
    "src/adapters/fake/index.ts",
  ],
  format: ["esm"],
  dts: false,
  clean: false,
  sourcemap: true,
  platform: "node",
  noExternal: ["@cogni-dao/doltgres-admission"],
  external: ["@cogni/ai-tools", "drizzle-orm", "postgres", "zod"],
});

// biome-ignore lint/style/noDefaultExport: required by tsup
export default tsupConfig;
