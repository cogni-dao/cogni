// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/meta/operator-uses-published-knowledge-store`
 * Purpose: Keep the operator's private knowledge store gone: one published package serves it.
 * Scope: Reads tracked files and the workspace layout. Does not test runtime behavior.
 * Invariants: ONE_KNOWLEDGE_STORE: no `packages/knowledge-store` workspace and no file names the
 *   private package `@cogni/operator-knowledge-store`; the operator imports `@cogni-dao/knowledge-store`.
 * Side-effects: IO (git ls-files, file system reads)
 * Notes: The forbidden name is built from parts so this file does not name it whole.
 * Links: https://cognidao.org/knowledge/operator-knowledge-defork, subtask.5042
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
const PRIVATE_NAME = ["@cogni", "operator-knowledge-store"].join("/");
const SELF =
  "nodes/operator/app/tests/meta/operator-uses-published-knowledge-store.test.ts";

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
        existsSync(join(REPO_ROOT, file)) &&
        statSync(join(REPO_ROOT, file)).isFile()
    );
}

describe("the operator serves knowledge from the published store", () => {
  it("has no private knowledge store workspace", () => {
    expect(existsSync(join(REPO_ROOT, "packages/knowledge-store"))).toBe(false);
  });

  it("names the private package in no tracked file", () => {
    const offenders = trackedFiles().filter((file) =>
      readFileSync(join(REPO_ROOT, file), "utf8").includes(PRIVATE_NAME)
    );
    expect(offenders).toEqual([]);
  });
});
