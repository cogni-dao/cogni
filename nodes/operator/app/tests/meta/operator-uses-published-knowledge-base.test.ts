// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/meta/operator-uses-published-knowledge-base`
 * Purpose: Keep the operator's private knowledge schema copy gone: the published package serves it.
 * Scope: Reads tracked files and the workspace layout. Does not test runtime behavior.
 * Invariants: ONE_KNOWLEDGE_SCHEMA: no `packages/knowledge-base` workspace and no tracked file names
 *   the private package `@cogni/knowledge-base` (the separate `@cogni/knowledge-base-ui` stays);
 *   the operator imports `@cogni-dao/knowledge-base`. Lockfile fixtures are opaque snapshots and skipped.
 * Side-effects: IO (git ls-files, file system reads)
 * Notes: The forbidden name is built from parts so this file does not name it whole.
 * Links: https://cognidao.org/knowledge/operator-knowledge-defork, subtask.5043
 * @public
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);
const PRIVATE_NAME = new RegExp(
  `${["@cogni", "knowledge-base"].join("/")}(?![\\w-])`
);
const SELF =
  "nodes/operator/app/tests/meta/operator-uses-published-knowledge-base.test.ts";

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  })
    .toString("utf8")
    .split("\0")
    .filter(
      (file) =>
        file &&
        file !== SELF &&
        !file.includes("/__fixtures__/") &&
        existsSync(join(REPO_ROOT, file)) &&
        statSync(join(REPO_ROOT, file)).isFile()
    );
}

describe("the operator takes its knowledge schema from the published package", () => {
  it("has no private knowledge-base workspace", () => {
    expect(existsSync(join(REPO_ROOT, "packages/knowledge-base"))).toBe(false);
  });

  it("names the private package in no tracked file", () => {
    const offenders = trackedFiles().filter((file) =>
      PRIVATE_NAME.test(readFileSync(join(REPO_ROOT, file), "utf8"))
    );
    expect(offenders).toEqual([]);
  });
});
