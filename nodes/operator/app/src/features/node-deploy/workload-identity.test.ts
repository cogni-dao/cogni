// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/workload-identity.test`
 * Purpose: Pin the workload identity token (task.5539): mint and verify round trip, a forged MAC, each claim swapped,
 *   a truncated token, the wrong prefix, and the derivation the hub names.
 * Side-effects: none
 */

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isWellFormedWorkloadToken,
  mintWorkloadToken,
  verifyWorkloadToken,
  WORKLOAD_TOKEN_PREFIX,
  workloadSelectionUrl,
} from "./workload-identity";

const ROOT = "a".repeat(64);
const OTHER_ROOT = "b".repeat(64);
const claims = {
  nodeId: "4b06359a-0000-4000-8000-000000000001",
  env: "candidate-a",
  workload: "app",
  attemptId: "11111111-2222-4333-8444-555555555555",
};
const token = () => mintWorkloadToken(ROOT, claims);

describe("workload identity token", () => {
  it("round-trips: the verifier names the claims the minter signed", () => {
    expect(verifyWorkloadToken(ROOT, token())).toEqual({ ok: true, claims });
  });

  it("is the hub derivation: HMAC-SHA256 over workload-identity:v1:<node>:<env>:<workload>:<attempt>", () => {
    const mac = createHmac("sha256", ROOT)
      .update(
        `workload-identity:v1:${claims.nodeId}:${claims.env}:${claims.workload}:${claims.attemptId}`
      )
      .digest("hex");
    expect(token()).toBe(
      `cogni_wl_v1_${claims.nodeId}.${claims.env}.${claims.workload}.${claims.attemptId}.${mac}`
    );
  });

  it("trims the root like the sequencer's file read", () => {
    expect(mintWorkloadToken(`${ROOT}\n`, claims)).toBe(token());
    expect(verifyWorkloadToken(`${ROOT}\n`, token()).ok).toBe(true);
  });

  it("refuses a MAC minted under another root", () => {
    expect(verifyWorkloadToken(OTHER_ROOT, token())).toEqual({
      ok: false,
      reason: "bad_mac",
    });
  });

  it("refuses a forged MAC (last hex digit changed)", () => {
    const t = token();
    const forged = `${t.slice(0, -1)}${t.endsWith("0") ? "1" : "0"}`;
    expect(verifyWorkloadToken(ROOT, forged)).toEqual({
      ok: false,
      reason: "bad_mac",
    });
  });

  it.each([
    ["nodeId", { nodeId: "4b06359a-0000-4000-8000-000000000002" }],
    ["env", { env: "production" }],
    ["workload", { workload: "other" }],
    ["attemptId", { attemptId: "11111111-2222-4333-8444-555555555556" }],
  ])("refuses a token whose %s was swapped after minting", (_name, swap) => {
    const parts = token().slice(WORKLOAD_TOKEN_PREFIX.length).split(".");
    const swapped = { ...claims, ...swap };
    const forged = `${WORKLOAD_TOKEN_PREFIX}${swapped.nodeId}.${swapped.env}.${swapped.workload}.${swapped.attemptId}.${parts[4]}`;
    expect(verifyWorkloadToken(ROOT, forged)).toEqual({
      ok: false,
      reason: "bad_mac",
    });
  });

  it.each([
    ["truncated", () => token().slice(0, -10)],
    ["no mac", () => token().split(".").slice(0, 4).join(".")],
    ["extra part", () => `${token()}.extra`],
    ["wrong prefix", () => token().replace("cogni_wl_v1_", "cogni_wl_v2_")],
    ["agent prefix", () => token().replace("cogni_wl_v1_", "cogni_ag_sk_v1_")],
    ["uppercase mac", () => token().toUpperCase()],
    ["empty", () => ""],
    ["prefix only", () => WORKLOAD_TOKEN_PREFIX],
    ["too long", () => `${token()}${"0".repeat(500)}`],
  ])("is malformed (never reaches the HMAC): %s", (_name, make) => {
    const t = make();
    expect(isWellFormedWorkloadToken(t)).toBe(false);
    expect(verifyWorkloadToken(ROOT, t)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses every token under a blank root and never mints one", () => {
    expect(verifyWorkloadToken("  ", token()).ok).toBe(false);
    expect(() => mintWorkloadToken("", claims)).toThrow();
  });

  it("never mints a token its own verifier would refuse", () => {
    expect(() =>
      mintWorkloadToken(ROOT, { ...claims, workload: "has.dot" })
    ).toThrow();
    expect(() =>
      mintWorkloadToken(ROOT, { ...claims, attemptId: "has.dot" })
    ).toThrow();
  });

  it("derives COGNI_SELECTION_URL from the issuing operator host", () => {
    expect(workloadSelectionUrl("cognidao.org")).toBe(
      "https://cognidao.org/api/v1/deploy/workloads/selection"
    );
  });
});
