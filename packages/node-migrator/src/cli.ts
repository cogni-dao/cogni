#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/cli`
 * Purpose: The runnable entry. A node image's `/app/app/migrate.mjs` is the one-line shim `import "@cogni-dao/node-migrator/cli";`, so the start wrapper (`node migrate.mjs <migrations dir>`) does not change.
 * Scope: Runs `main()` at import and sets `process.exitCode`; does not hold logic. Also the package `bin`.
 * Invariants: Importing this module runs the migrator; package.json `sideEffects` names this file.
 * Side-effects: IO (runs the migrator)
 * Links: https://cognidao.org/work/items/story.5036, ./cli-main.ts
 * @public
 */

import { main } from "./cli-main";

process.exitCode = await main();
