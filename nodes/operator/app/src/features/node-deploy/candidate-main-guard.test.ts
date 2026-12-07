// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/node-deploy/candidate-main-guard` (test)
 * Purpose: Pin the pure CANDIDATE_CONTAINS_MAIN decisions (bug.5684): which POSTs are guarded, and the strict
 *   verdict on a compare (behind and diverged refuse; ahead and identical admit; the node's own opt-out admits
 *   a behind head; an uncomparable head is never admitted).
 * Side-effects: none
 */

import { describe, expect, it } from "vitest";
import {
  candidateMainScope,
  decideCandidateMain,
} from "./candidate-main-guard";

const guardedInput = {
  env: "candidate-a",
  testEnv: false,
  databaseReset: false,
  desiredSameSha: false,
};

const compared = (
  status: "ahead" | "behind" | "diverged" | "identical",
  aheadBy: number,
  behindBy: number
) => ({
  kind: "compared" as const,
  defaultBranch: "main",
  mainSha: "b".repeat(40),
  status,
  aheadBy,
  behindBy,
});

describe("candidateMainScope", () => {
  it("guards a plain candidate-a node-lane POST", () => {
    expect(candidateMainScope(guardedInput)).toEqual({ guarded: true });
  });

  it.each([
    "preview",
    "production",
  ])("never guards %s (merge bursts, legitimate prod rollback)", (env) => {
    expect(candidateMainScope({ ...guardedInput, env })).toEqual({
      guarded: false,
      outcome: "out_of_scope",
    });
  });

  it("exempts a test env, a database reset and a same-sha re-POST, each with its own outcome", () => {
    expect(candidateMainScope({ ...guardedInput, testEnv: true })).toEqual({
      guarded: false,
      outcome: "exempt_test_env",
    });
    expect(
      candidateMainScope({ ...guardedInput, databaseReset: true })
    ).toEqual({ guarded: false, outcome: "exempt_reset" });
    expect(
      candidateMainScope({ ...guardedInput, desiredSameSha: true })
    ).toEqual({ guarded: false, outcome: "exempt_same_sha" });
  });

  it("a non-candidate env stays out of scope even when an exemption also holds", () => {
    expect(
      candidateMainScope({ ...guardedInput, env: "preview", testEnv: true })
    ).toEqual({ guarded: false, outcome: "out_of_scope" });
  });
});

describe("decideCandidateMain", () => {
  it("refuses a head behind the default branch, carrying the numbers", () => {
    expect(
      decideCandidateMain({
        compare: compared("behind", 0, 3),
        optedOut: false,
      })
    ).toEqual({
      outcome: "refused",
      defaultBranch: "main",
      mainSha: "b".repeat(40),
      behindBy: 3,
      aheadBy: 0,
    });
  });

  it("refuses a diverged head (it lacks main commits even though it has its own)", () => {
    expect(
      decideCandidateMain({
        compare: compared("diverged", 2, 1),
        optedOut: false,
      }).outcome
    ).toBe("refused");
  });

  it("admits a head that is ahead of, or identical to, the default branch", () => {
    expect(
      decideCandidateMain({
        compare: compared("ahead", 4, 0),
        optedOut: false,
      }).outcome
    ).toBe("admitted");
    expect(
      decideCandidateMain({
        compare: compared("identical", 0, 0),
        optedOut: false,
      }).outcome
    ).toBe("admitted");
  });

  it("the node's own opt-out admits a behind head, reported as opted_out", () => {
    expect(
      decideCandidateMain({
        compare: compared("behind", 0, 3),
        optedOut: true,
      }).outcome
    ).toBe("opted_out");
    expect(
      decideCandidateMain({
        compare: compared("diverged", 2, 1),
        optedOut: true,
      }).outcome
    ).toBe("opted_out");
  });

  it("an opt-out never turns a head that already contains main into anything but admitted", () => {
    expect(
      decideCandidateMain({
        compare: compared("ahead", 1, 0),
        optedOut: true,
      }).outcome
    ).toBe("admitted");
  });

  it("an uncomparable head is not admitted, opt-out or not", () => {
    for (const optedOut of [false, true])
      expect(
        decideCandidateMain({ compare: { kind: "head_not_found" }, optedOut })
      ).toEqual({ outcome: "head_not_comparable" });
  });
});
