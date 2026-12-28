// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-contribution-confidence-hint`
 * Purpose: the 2xx response of a contribution create and commit names the confidence guide and
 *   the confidence stored per written row; an out-of-range confidencePct is a 400 before any write (task.0296).
 * Scope: handleCreate and handleAppendCommit with a mocked container. No Doltgres.
 * Side-effects: none
 * Links: src/app/api/v1/knowledge/contributions/_handlers.ts, task.0296
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
const appendCommit = vi.fn();
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    knowledgeContributionService: { create, appendCommit },
    log: { warn: vi.fn() },
  }),
}));

import {
  handleAppendCommit,
  handleCreate,
} from "@/app/api/v1/knowledge/contributions/_handlers";

const session = {
  id: "agent-1",
  walletAddress: "0x070075F1389Ae1182aBac722B36CA12285d0c949",
  displayName: null,
} as never;
const entry = (confidencePct?: number) => ({
  id: "bootstrap-atom",
  domain: "meta",
  title: "Bootstrap atom",
  content: "Refined body.",
  ...(confidencePct === undefined ? {} : { confidencePct }),
});
const body = (confidencePct?: number) =>
  JSON.stringify({
    message: "refine atom",
    edits: [
      {
        op: "update",
        targetRowId: "bootstrap-atom",
        entry: entry(confidencePct),
      },
    ],
  });
const request = (confidencePct?: number) =>
  new Request("https://hub.example/api/v1/knowledge/contributions", {
    method: "POST",
    body: body(confidencePct),
  });
const rows = [{ rowId: "bootstrap-atom", op: "update", confidencePct: 90 }];

beforeEach(() => {
  create.mockReset();
  appendCommit.mockReset();
});

describe("confidence guide hint on contribution writes", () => {
  it("create returns the guide and the stored value per row, without leaking writtenRows", async () => {
    create.mockResolvedValue({
      contributionId: "contrib-1",
      writtenRows: rows,
    });
    const res = await handleCreate(request(), session);
    const json = await res.json();
    expect(res.status).toBe(201);
    expect(json.confidenceGuide).toEqual({
      id: "knowledge-confidence-guide",
      url: "https://node-template.cognidao.org/knowledge/knowledge-confidence-guide",
      rows,
    });
    expect("writtenRows" in json).toBe(false);
    expect(json.contributionId).toBe("contrib-1");
  });

  it("commit returns the same hint", async () => {
    appendCommit.mockResolvedValue({
      contributionId: "contrib-1",
      seq: 2,
      writtenRows: rows,
    });
    const res = await handleAppendCommit(
      new Request(
        "https://hub.example/api/v1/knowledge/contributions/contrib-1/commits",
        {
          method: "POST",
          body: body(70),
        }
      ),
      "contrib-1",
      session
    );
    const json = await res.json();
    expect(res.status).toBe(201);
    expect(json.confidenceGuide.rows).toEqual(rows);
    expect(json.confidenceGuide.id).toBe("knowledge-confidence-guide");
  });

  it("answers an empty rows list when the write was replayed", async () => {
    create.mockResolvedValue({ contributionId: "contrib-1" });
    const json = await (await handleCreate(request(), session)).json();
    expect(json.confidenceGuide.rows).toEqual([]);
  });

  it.each([
    0, 96, 100, 12.5,
  ])("rejects confidencePct %s with a 400 before any write", async (value) => {
    const res = await handleCreate(request(value), session);
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });
});
