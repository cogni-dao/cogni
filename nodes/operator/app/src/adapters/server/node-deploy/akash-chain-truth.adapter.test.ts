// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/node-deploy/akash-chain-truth.adapter.test`
 * Purpose: Verify multi-LCD fallback, monotonic close reads (`expectClosed`), shared wall-clock
 *   deadline capping, legacy `baseUrl` / blank `baseUrls` normalization, and failure warning logs
 *   for `AkashChainTruth` (task.5562).
 * Side-effects: none (fetch mocked)
 */

import { describe, expect, it, vi } from "vitest";

import {
  AkashChainTruth,
  DEFAULT_AKASH_REST_URLS,
} from "./akash-chain-truth.adapter";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeLog() {
  const warns: { fields: Record<string, unknown>; msg: string }[] = [];
  return {
    warns,
    log: {
      warn(fields: Record<string, unknown>, msg: string) {
        warns.push({ fields, msg });
      },
    },
  };
}

describe("AkashChainTruth", () => {
  it("falls back to secondary LCD when primary fails and logs akash_chain_truth_lcd_failed", async () => {
    const called: string[] = [];
    const { warns, log } = makeLog();
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const parsed = new URL(url);
      called.push(parsed.host);
      if (parsed.origin === "https://lcd1.example") {
        return jsonResponse({ error: "boom" }, 503);
      }
      return jsonResponse({
        leases: [{ lease: { state: "closed" } }],
      });
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["https://lcd1.example/", "https://lcd2.example"],
      log,
      fetchImpl,
    });

    await expect(truth.deploymentState("12345")).resolves.toBe("closed");
    expect(called).toEqual(["lcd1.example", "lcd2.example"]);
    expect(warns).toEqual([
      {
        fields: {
          host: "lcd1.example",
          dseq: "12345",
          error: "akash rest /akash/market/v1beta5/leases/list -> 503",
        },
        msg: "akash_chain_truth_lcd_failed",
      },
    ]);
  });

  it("uses monotonic close scan when expectClosed is true (lagging active LCD1, closed LCD2)", async () => {
    const called: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const parsed = new URL(url);
      called.push(parsed.host);
      if (parsed.origin === "https://lcd1.example") {
        return jsonResponse({ leases: [{ lease: { state: "active" } }] });
      }
      return jsonResponse({ leases: [{ lease: { state: "closed" } }] });
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["https://lcd1.example", "https://lcd2.example"],
      fetchImpl,
    });

    await expect(
      truth.deploymentState("12345", { expectClosed: true })
    ).resolves.toBe("closed");
    expect(called).toEqual(["lcd1.example", "lcd2.example"]);
  });

  it("returns active immediately when expectClosed is true and remaining LCDs fail", async () => {
    const { warns, log } = makeLog();
    const fetchImpl: typeof fetch = async (input) => {
      if (new URL(String(input)).origin === "https://lcd1.example") {
        return jsonResponse({ leases: [{ lease: { state: "active" } }] });
      }
      throw new Error("socket reset");
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["https://lcd1.example", "https://lcd2.example"],
      log,
      fetchImpl,
    });

    await expect(
      truth.deploymentState("12345", { expectClosed: true })
    ).resolves.toBe("active");
    expect(warns.map((w) => w.msg)).toEqual(["akash_chain_truth_lcd_failed"]);
  });

  it("returns active immediately when expectClosed is false or omitted", async () => {
    const called: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      const parsed = new URL(url);
      called.push(parsed.host);
      if (parsed.origin === "https://lcd1.example") {
        return jsonResponse({ leases: [{ lease: { state: "active" } }] });
      }
      return jsonResponse({ leases: [{ lease: { state: "closed" } }] });
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["https://lcd1.example", "https://lcd2.example"],
      fetchImpl,
    });

    await expect(truth.deploymentState("12345")).resolves.toBe("active");
    await expect(
      truth.deploymentState("12345", { expectClosed: false })
    ).resolves.toBe("active");
    expect(called).toEqual(["lcd1.example", "lcd1.example"]);
  });

  it("logs akash_chain_truth_all_lcds_failed and returns unknown when every LCD fails", async () => {
    const { warns, log } = makeLog();
    const fetchImpl: typeof fetch = async () => {
      throw new Error("dns failed");
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["https://lcd1.example", "https://lcd2.example"],
      log,
      fetchImpl,
    });

    await expect(truth.deploymentState("999")).resolves.toBe("unknown");
    expect(warns.map((w) => w.msg)).toEqual([
      "akash_chain_truth_lcd_failed",
      "akash_chain_truth_lcd_failed",
      "akash_chain_truth_all_lcds_failed",
    ]);
    expect(warns[2]?.fields).toEqual({
      dseq: "999",
      tried: 2,
      lastError: "dns failed",
    });
  });

  it("caps total elapsed wait across hanging LCDs with totalTimeoutMs", async () => {
    const called: string[] = [];
    const { warns, log } = makeLog();
    const fetchImpl: typeof fetch = async (input, init) => {
      called.push(new URL(String(input)).host);
      return await new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason ?? new Error("aborted"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(signal.reason ?? new Error("aborted")),
          { once: true }
        );
      });
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: [
        "https://lcd1.example",
        "https://lcd2.example",
        "https://lcd3.example",
        "https://lcd4.example",
      ],
      timeoutMs: 40,
      totalTimeoutMs: 70,
      log,
      fetchImpl,
    });

    const start = Date.now();
    await expect(truth.deploymentState("777")).resolves.toBe("unknown");
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(300);
    expect(called.length).toBeLessThan(4);
    expect(warns.at(-1)?.msg).toBe("akash_chain_truth_all_lcds_failed");
  });

  it("supports legacy single baseUrl compatibility", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const parsed = new URL(String(input));
      expect(parsed.origin).toBe("https://legacy.example");
      expect(parsed.pathname.startsWith("/akash/market/")).toBe(true);
      return jsonResponse({
        leases: [{ lease: { state: "insufficient_funds" } }],
      });
    });
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrl: "https://legacy.example/",
      fetchImpl,
    });

    await expect(truth.deploymentState("42")).resolves.toBe(
      "insufficient_funds"
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("falls back to DEFAULT_AKASH_REST_URLS when baseUrls contains only blanks", async () => {
    const called: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      called.push(new URL(String(input)).origin);
      return jsonResponse({ leases: [{ lease: { state: "closed" } }] });
    };
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      baseUrls: ["", "   "],
      fetchImpl,
    });

    await expect(truth.deploymentState("42")).resolves.toBe("closed");
    expect(called).toEqual([DEFAULT_AKASH_REST_URLS[0]]);
  });

  it("returns unknown without fetching for non-numeric dseq", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const truth = new AkashChainTruth({
      owner: "akash1owner",
      fetchImpl,
    });

    await expect(truth.deploymentState("not-a-dseq")).resolves.toBe("unknown");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
