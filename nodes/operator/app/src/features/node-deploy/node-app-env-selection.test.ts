// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/node-app-env-selection.test`
 * Purpose: Pin the workload identity env of an opted-in app (task.5539): the three keys for an opted-in attempt, none for
 *   any other, the URL from the issuing operator and not the lane's DOMAIN, and the keys reserved against a bucket value
 *   or a declared variable.
 * Side-effects: none
 */

import { COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS } from "@cogni/repo-spec";
import { describe, expect, it } from "vitest";
import { nodeAppEnv, runtimeOwnedEnvKeys } from "./node-app-env";
import { mintWorkloadToken } from "./workload-identity";

const NODE_ID = "4b06359a-0000-4000-8000-000000000001";
const ATTEMPT_ID = "11111111-2222-4333-8444-555555555555";
const KEYS = [
  "COGNI_WORKLOAD_TOKEN",
  "COGNI_ATTEMPT_ID",
  "COGNI_SELECTION_URL",
] as const;

const base = {
  env: "candidate-a",
  slug: "poly",
  nodeId: NODE_ID,
  sourceSha: "a".repeat(40),
  publicHost: "poly-test.cognidao.org",
  operatorDomain: "test.cognidao.org",
  port: 3200,
  substrateHost: "cogni.vm.cognidao.org",
} as const;

const bucket = (): Record<string, string> =>
  Object.fromEntries(
    [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, "DATABASE_MIGRATION_URL"].map(
      (k) => [k, `v-${k}`]
    )
  );

const token = mintWorkloadToken("r".repeat(64), {
  nodeId: NODE_ID,
  env: "candidate-a",
  workload: "app",
  attemptId: ATTEMPT_ID,
});

describe("workload identity env (task.5539)", () => {
  it("gives an opted-in attempt exactly the three keys", () => {
    const withSel = nodeAppEnv({
      ...base,
      secrets: bucket(),
      workloadSelection: {
        attemptId: ATTEMPT_ID,
        token,
        domain: "cognidao.org",
      },
    });
    const without = nodeAppEnv({ ...base, secrets: bucket() });
    expect(withSel.COGNI_WORKLOAD_TOKEN).toBe(token);
    expect(withSel.COGNI_ATTEMPT_ID).toBe(ATTEMPT_ID);
    expect(Object.keys(withSel).filter((k) => !(k in without))).toEqual([
      ...KEYS,
    ]);
  });

  it("points COGNI_SELECTION_URL at the issuing operator, not the lane's DOMAIN", () => {
    const env = nodeAppEnv({
      ...base,
      secrets: bucket(),
      workloadSelection: {
        attemptId: ATTEMPT_ID,
        token,
        domain: "cognidao.org",
      },
    });
    expect(env.DOMAIN).toBe("test.cognidao.org");
    expect(env.COGNI_SELECTION_URL).toBe(
      "https://cognidao.org/api/v1/deploy/workloads/selection"
    );
  });

  it("gives an app that did not opt in none of the keys, even if a bucket value names one", () => {
    const forged = {
      ...bucket(),
      COGNI_WORKLOAD_TOKEN: "forged",
      COGNI_ATTEMPT_ID: "forged",
      COGNI_SELECTION_URL: "https://evil.example",
    };
    const env = nodeAppEnv({
      ...base,
      secrets: forged,
      secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, ...KEYS],
    });
    for (const key of KEYS) expect(env).not.toHaveProperty(key);
  });

  it("beats a forged bucket value for an opted-in attempt", () => {
    const env = nodeAppEnv({
      ...base,
      secrets: {
        ...bucket(),
        COGNI_WORKLOAD_TOKEN: "forged",
        COGNI_ATTEMPT_ID: "forged",
        COGNI_SELECTION_URL: "https://evil.example",
      },
      secretKeys: [...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS, ...KEYS],
      workloadSelection: {
        attemptId: ATTEMPT_ID,
        token,
        domain: "cognidao.org",
      },
    });
    expect(env.COGNI_WORKLOAD_TOKEN).toBe(token);
    expect(env.COGNI_ATTEMPT_ID).toBe(ATTEMPT_ID);
    expect(env.COGNI_SELECTION_URL).toBe(
      "https://cognidao.org/api/v1/deploy/workloads/selection"
    );
  });

  it("reserves the three keys so a manifest variable cannot name one", () => {
    const owned = runtimeOwnedEnvKeys("app", [
      ...COGNI_NODE_APP_V1_REQUIRED_SECRET_KEYS,
    ]);
    for (const key of KEYS) expect(owned.has(key)).toBe(true);
    const worker = runtimeOwnedEnvKeys("worker", []);
    for (const key of KEYS) expect(worker.has(key)).toBe(false);
  });
});
