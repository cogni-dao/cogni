// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/cli-main`
 * Purpose: The container entry contract of the node migrator: DATABASE_URL and NODE_NAME from the environment, the migrations folder as argv[2], and the same exit codes the per-fork migrators used.
 * Scope: Argument and environment handling only; every migration decision lives in `runMigrations`. Does not call process.exit.
 * Invariants:
 *   - EXIT_CODES_STAY: missing input returns 2; a failure prints `FATAL(<node>): <code>` and returns 1.
 * Side-effects: IO (stdout, stderr)
 * Links: https://cognidao.org/work/items/story.5036, ./run.ts
 * @public
 */

// biome-ignore-all lint/suspicious/noConsole: container entry point; stdout and stderr are the only log surface
// biome-ignore-all lint/style/noProcessEnv: container entry point reads DATABASE_URL + NODE_NAME directly; no env wrapper to hide behind

import { diagnosticCode, runMigrations } from "./run";

/** Returns the process exit code. The image shim sets `process.exitCode` from it. */
export async function main(
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<number> {
  const nodeName = env.NODE_NAME?.trim() || "unknown";
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error(`FATAL(${nodeName}): DATABASE_URL is required`);
    return 2;
  }
  const migrationsFolder = argv[2];
  if (!migrationsFolder) {
    console.error(`FATAL(${nodeName}): argv[2] migrations dir is required`);
    return 2;
  }
  try {
    await runMigrations({ databaseUrl, migrationsFolder, nodeName, env });
    return 0;
  } catch (err) {
    // Driver errors can carry SQL/parameters. Diagnostics carry only a code.
    console.error(`FATAL(${nodeName}): ${diagnosticCode(err)}`);
    return 1;
  }
}
