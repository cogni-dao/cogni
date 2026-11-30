// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni-dao/node-migrator/tests/fixtures/run-cases`
 * Purpose: Run the shared divergence fixtures (divergence-cases.json) through ANY implementation of the pure functions, so the package and the operator's pinned twin are judged by the same cases.
 * Scope: Test helper only; no database, no process env.
 * Invariants: The harness converts JSON to the functions' argument types and nothing else, so a behavior difference between two implementations shows up as a different outcome for the same case.
 * Side-effects: none
 * Links: https://cognidao.org/work/items/story.5036, tests/packages/node-migrator/parity.test.ts
 * @internal
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface DivergenceCase {
  readonly name: string;
  readonly fn: string;
  readonly args: readonly unknown[];
  readonly returns?: unknown;
  /** The package's outcome where it documents a different default than the operator twin. */
  readonly packageReturns?: unknown;
  readonly throws?: string;
}

export type Outcome = { returns: unknown } | { throws: string };

// biome-ignore lint/suspicious/noExplicitAny: an implementation under test is a bag of functions, typed or not
export type Implementation = Record<string, any>;

export const cases: readonly DivergenceCase[] = (
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL("./divergence-cases.json", import.meta.url)),
      "utf8"
    )
  ) as { cases: DivergenceCase[] }
).cases;

function toAccepted(raw: unknown): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  for (const [when, hashes] of Object.entries(
    (raw ?? {}) as Record<string, string[]>
  ))
    out.set(Number(when), new Set(hashes));
  return out;
}

/** Call `c.fn` on `impl` and describe what happened: its return value, or the refusal code it threw. */
export function runCase(impl: Implementation, c: DivergenceCase): Outcome {
  const fn = impl[c.fn];
  if (typeof fn !== "function") throw new Error(`missing export ${c.fn}`);
  const args =
    c.fn === "firstDivergentIndex"
      ? [c.args[0], c.args[1], toAccepted(c.args[2])]
      : [...c.args];
  try {
    return { returns: fn(...args) };
  } catch (error) {
    return { throws: String((error as { code?: unknown }).code) };
  }
}

/** `who` is "package" for @cogni-dao/node-migrator, "twin" for the operator's pinned copy. */
export const expected = (
  c: DivergenceCase,
  who: "package" | "twin" = "package"
): Outcome => {
  if (c.throws !== undefined) return { throws: c.throws };
  const value =
    who === "package" && c.packageReturns !== undefined
      ? c.packageReturns
      : c.returns;
  return { returns: value === undefined ? null : value };
};
