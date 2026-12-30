// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/contribution-diff-citations`
 * Purpose: Prove the inbox diff lists citation edges and never calls an edge-only inbox empty.
 * Scope: ContributionDiff over a stubbed diff response. Does not use a live network.
 * Invariants: CITATION_DIFF_FOR_REVIEW, EVERY_DIFF_EDGE_LISTED.
 * Side-effects: global (stubbed fetch)
 * Links: bug.0011
 * @vitest-environment jsdom
 * @internal
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContributionDiff } from "@/app/(app)/knowledge/_components/ContributionDiff";

vi.mock("@/components", () => ({
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function respond(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body))
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ContributionDiff citations", () => {
  it("lists every edge of an edge-only inbox and never says no changes", async () => {
    respond({
      contributionId: "contrib-1",
      branch: "contrib/1",
      entries: [],
      citations: [
        {
          changeType: "added",
          citingId: "a-entry",
          citedId: "task.0059",
          citationType: "tracks",
          context: null,
        },
        {
          changeType: "removed",
          citingId: "a-entry",
          citedId: "b-entry",
          citationType: "supports",
          context: "old",
        },
      ],
    });
    render(<ContributionDiff contributionId="contrib-1" />);

    // Collapsed by default: summary bar counts 1 entry and 2 link changes; edges expand on demand.
    expect(await screen.findByText("1 entry")).toBeTruthy();
    expect(screen.getByText("2 link changes")).toBeTruthy();
    expect(
      screen.queryByRole("list", { name: "Link changes for a-entry" })
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand a-entry" }));

    // One card for the citing entry; both edges inside it.
    const section = await screen.findByRole("list", {
      name: "Link changes for a-entry",
    });
    // The card header plus each sentence row name the citing entry.
    expect(screen.getAllByText("a-entry")).toHaveLength(3);
    expect(within(section).getAllByRole("listitem")).toHaveLength(2);
    expect(
      within(section)
        .getByRole("link", { name: "link + a-entry tracks task.0059" })
        .getAttribute("href")
    ).toBe("/work/items/task.0059");
    expect(
      within(section)
        .getByRole("link", { name: "link − a-entry supports b-entry" })
        .getAttribute("href")
    ).toBe("/knowledge/b-entry");
    expect(screen.queryByText(/No changes detected/)).toBeNull();
  });

  it("hides a confidence move whose served value did not change", async () => {
    const row = {
      id: "agent-human-boundary",
      title: "Human boundary",
      content: "Unchanged body",
      useWhen: null,
      metricSpec: null,
      kpiBindings: null,
      entryType: "design",
      domain: "meta",
    };
    respond({
      contributionId: "c",
      branch: "b",
      entries: [
        {
          changeType: "modified",
          rowId: "agent-human-boundary",
          before: { ...row, confidencePct: 50 },
          after: { ...row, confidencePct: 50 },
          changedFields: ["confidencePct"],
        },
      ],
      citations: [],
    });
    render(<ContributionDiff contributionId="c" />);
    await screen.findByText("agent-human-boundary");
    expect(screen.queryByText(/confidence 50% → 50%/)).toBeNull();
  });

  it("shows each entry once, with its confidence move and links inside its card", async () => {
    const row = {
      id: "agent-development",
      title: "Add an agent graph",
      content: "Unchanged body",
      useWhen: null,
      metricSpec: null,
      kpiBindings: null,
      entryType: "guide",
      domain: "build-agents",
    };
    respond({
      contributionId: "c",
      branch: "b",
      entries: [
        {
          changeType: "modified",
          rowId: "agent-development",
          before: { ...row, confidencePct: 40 },
          after: { ...row, confidencePct: 55 },
          changedFields: ["confidencePct"],
        },
        {
          changeType: "modified",
          rowId: "tagged-entry",
          before: { ...row, id: "tagged-entry", confidencePct: 40 },
          after: {
            ...row,
            id: "tagged-entry",
            content: "Tagged body",
            confidencePct: 55,
          },
          changedFields: ["confidencePct", "tags"],
        },
      ],
      citations: [
        {
          changeType: "added",
          citingId: "frontend-development",
          citedId: "agent-development",
          citationType: "extends",
          context: null,
        },
      ],
    });
    render(<ContributionDiff contributionId="c" />);

    // Collapsed by default with summary bar and row diffstat.
    expect(await screen.findByText("3 entries")).toBeTruthy();
    expect(screen.getByText("1 link change")).toBeTruthy();
    expect(screen.queryByText("Tagged body")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Expand agent-development" })
    ).toBeNull();

    // Expand all reveals unified diff, metadata, and link changes.
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    await screen.findByText("Tagged body");
    // Its card header, plus the one link row that cites it.
    expect(screen.getAllByText("agent-development")).toHaveLength(2);
    expect(screen.getAllByText(/confidence 40% → 55%/)).toHaveLength(2);
    // A confidence-only row shows no body and no "modified" badge; the modified
    // `tagged-entry` card defaults to unified diff showing its before/after lines.
    const articles = screen.getAllByRole("article");
    const confidenceOnlyCard = articles.find((el) =>
      within(el).queryByRole("link", { name: "agent-development" })
    );
    expect(confidenceOnlyCard).toBeTruthy();
    expect(
      within(confidenceOnlyCard as HTMLElement).queryByText("Unchanged body")
    ).toBeNull();
    expect(screen.getAllByText("modified")).toHaveLength(1);
    expect(screen.queryByText(/^Changed:/)).toBeNull();
    // The citing entry has its own card holding its link.
    expect(screen.getAllByText("frontend-development")).toHaveLength(2);
    expect(
      screen.getByRole("link", {
        name: "link + frontend-development extends agent-development",
      })
    ).toBeTruthy();
  });

  it("hides the clean static link check banner and labels failures plainly", async () => {
    respond({
      contributionId: "c-clean",
      branch: "contrib/c-clean",
      entries: [],
      citations: [
        {
          changeType: "added",
          citingId: "a-entry",
          citedId: "b-entry",
          citationType: "supports",
          context: null,
        },
      ],
      parity: {
        ok: true,
        checkedEntries: 1,
        sameHubLinks: 1,
        missingCitations: 0,
        missingTargets: 0,
        unlinkedCitations: 0,
        issues: [],
      },
    });
    const { unmount } = render(<ContributionDiff contributionId="c-clean" />);
    await screen.findByText("1 entry");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/parity clean/i)).toBeNull();
    unmount();

    respond({
      contributionId: "c-parity",
      branch: "contrib/c-parity",
      entries: [],
      citations: [
        {
          changeType: "added",
          citingId: "a-entry",
          citedId: "b-entry",
          citationType: "supports",
          context: null,
        },
      ],
      parity: {
        ok: false,
        checkedEntries: 1,
        sameHubLinks: 1,
        missingCitations: 1,
        missingTargets: 0,
        unlinkedCitations: 0,
        issues: [
          {
            entryId: "a-entry",
            targetId: "c-entry",
            code: "missing_citation",
            severity: "error",
            inTable: false,
            introducedByDiff: true,
            message: "Link to c-entry lacks citation edge",
          },
        ],
      },
    });
    render(<ContributionDiff contributionId="c-parity" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/static link check/i);
    expect(alert.textContent).toMatch(/not a quality review/i);
    expect(alert.textContent).toContain("c-entry");
  });

  it("says no changes only when neither rows nor edges changed", async () => {
    respond({ contributionId: "c", branch: "b", entries: [], citations: [] });
    render(<ContributionDiff contributionId="c" />);

    await screen.findByText("No changes detected.");
    expect(screen.queryByRole("list", { name: /Link changes/ })).toBeNull();
  });

  it("treats a server without citations as no edge changes", async () => {
    respond({ contributionId: "c", branch: "b", entries: [] });
    render(<ContributionDiff contributionId="c" />);

    await screen.findByText("No changes detected.");
  });
});
