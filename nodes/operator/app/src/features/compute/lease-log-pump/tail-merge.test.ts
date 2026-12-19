// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

import { describe, expect, it } from "vitest";

import { mergeTail, serviceForLogName } from "./tail-merge";

describe("mergeTail", () => {
  it("ships the whole first window", () => {
    const merged = mergeTail([], ["a", "b"], 10);
    expect(merged.newLines).toEqual(["a", "b"]);
    expect(merged.nextTail).toEqual(["a", "b"]);
  });

  it("ships only the suffix beyond the overlap", () => {
    const first = mergeTail([], ["a", "b", "c"], 10);
    const second = mergeTail(first.nextTail, ["b", "c", "d", "e"], 10);
    expect(second.newLines).toEqual(["d", "e"]);
    expect(second.nextTail).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("ships nothing when the window is fully shipped", () => {
    const merged = mergeTail(["a", "b", "c"], ["b", "c"], 10);
    expect(merged.newLines).toEqual([]);
  });

  it("treats a disjoint window as entirely new (at-least-once, never dropped)", () => {
    const merged = mergeTail(["a", "b"], ["x", "y"], 10);
    expect(merged.newLines).toEqual(["x", "y"]);
  });

  it("prefers the largest overlap for repeated identical lines", () => {
    const merged = mergeTail(["tick", "tick"], ["tick", "tick", "tick"], 10);
    // Two of the three window lines are already shipped; only one is new.
    expect(merged.newLines).toEqual(["tick"]);
  });

  it("ships a restarted container's whole window, including a novel first line", () => {
    const merged = mergeTail(
      ["boot", "ready", "crash"],
      ["OOM: heap limit", "boot", "ready", "crash"],
      500
    );
    expect(merged.newLines).toEqual([
      "OOM: heap limit",
      "boot",
      "ready",
      "crash",
    ]);
  });

  it("ships only the unseen remainder when the tail covers the window head", () => {
    const window = Array.from({ length: 250 }, (_, i) => `line ${i}`);
    expect(mergeTail(window.slice(0, 200), window, 500).newLines).toEqual(
      window.slice(200)
    );
  });

  it("ships nothing for a stale window inside the tail and keeps the tail (bug.5516)", () => {
    const tail = Array.from({ length: 10 }, (_, i) => `l${i}`);
    const merged = mergeTail(tail, ["l2", "l3", "l4"], 500);
    expect(merged.newLines).toEqual([]);
    expect(merged.nextTail).toEqual(tail);
    expect(merged.stale).toBe(true);
  });

  it("repairs a tail polluted by an earlier stale window and ships only new lines (bug.5516)", () => {
    const shipped = Array.from({ length: 10 }, (_, i) => `l${i}`);
    const polluted = [...shipped, "l3", "l4", "l5"];
    const merged = mergeTail(polluted, ["l7", "l8", "l9", "l10", "l11"], 500);
    expect(merged.newLines).toEqual(["l10", "l11"]);
    expect(merged.nextTail).toEqual([...shipped, "l10", "l11"]);
    expect(merged.stale).toBe(false);
  });

  it("treats a short coincidental head match as no overlap (bug.5516)", () => {
    const merged = mergeTail(["a", "b", "x"], ["a", "b", "new"], 500);
    expect(merged.newLines).toEqual(["a", "b", "new"]);
  });

  it("aligns an inner head match to the run that ends latest (bug.5516)", () => {
    const merged = mergeTail(
      ["p", "q", "r", "z", "p", "q", "r", "y"],
      ["p", "q", "r", "s"],
      500
    );
    expect(merged.newLines).toEqual(["s"]);
    expect(merged.nextTail).toEqual(["p", "q", "r", "z", "p", "q", "r", "s"]);
  });

  it("a stale read followed by a full read ships every line exactly once (bug.5516)", () => {
    const all = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const first = mergeTail([], all.slice(0, 20), 500);
    const stale = mergeTail(first.nextTail, all.slice(0, 8), 500);
    const full = mergeTail(stale.nextTail, all.slice(10, 30), 500);
    expect([...first.newLines, ...stale.newLines, ...full.newLines]).toEqual(
      all
    );
  });

  it("keeps repeated heartbeat lines new when the window grows past the tail (bug.5516)", () => {
    const merged = mergeTail(
      ["boot", "tick", "tick"],
      ["tick", "tick", "tick"],
      500
    );
    expect(merged.newLines).toEqual(["tick"]);
    expect(merged.stale).toBe(false);
  });

  it("bounds the tail after an inner head match (bug.5516)", () => {
    const merged = mergeTail(
      ["a", "b", "c", "d", "old1", "old2"],
      ["b", "c", "d", "e", "f"],
      4
    );
    expect(merged.newLines).toEqual(["e", "f"]);
    expect(merged.nextTail).toEqual(["c", "d", "e", "f"]);
  });

  it("bounds the retained tail", () => {
    const merged = mergeTail(["a", "b", "c"], ["c", "d", "e"], 3);
    expect(merged.nextTail).toEqual(["c", "d", "e"]);
  });
});

describe("serviceForLogName", () => {
  it("maps a pod name to its longest declared service prefix", () => {
    const services = ["app", "paper-trader"];
    expect(serviceForLogName("app-7c9f8-abcde", services)).toBe("app");
    expect(serviceForLogName("paper-trader-1a2b3-xyz", services)).toBe(
      "paper-trader"
    );
  });

  it("never mis-attributes a dashed sibling to a shorter prefix", () => {
    expect(serviceForLogName("paper-trader-1", ["paper", "paper-trader"])).toBe(
      "paper-trader"
    );
  });

  it("returns undefined when nothing matches: the raw provider name is never a label (task.5490)", () => {
    expect(serviceForLogName("mystery-0", ["app"])).toBeUndefined();
    expect(serviceForLogName("app-7c9f8-abcde", [])).toBeUndefined();
  });
});
