// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/ContributionDiff`
 * Purpose: Fetches and renders the dolt_diff for one contribution: the per-row
 *   added/removed/modified entries and every changed citation edge. Shared by the
 *   slide-over `ContributionDetail` and the routable `/knowledge/contributions/[contributionId]` page.
 * Scope: Local lazy fetch of the diff; pure render otherwise.
 * Side-effects: IO (GET .../diff).
 * @internal
 */

"use client";

import {
  ContributionDiffView,
  type ParityReportLike,
} from "@cogni/knowledge-base-ui";
import type {
  ContributionCitationDiffEntry,
  ContributionDiffEntry,
} from "@cogni/node-contracts";
import { isWorkItemEndpointId } from "@cogni-dao/knowledge-store";
import { type ReactElement, useEffect, useRef, useState } from "react";

import { Markdown } from "@/components";
import { PeekLink } from "../../_components/EntityPeek";
import { HtmlRenderer } from "./HtmlRenderer";

/** True when any diff row is an `html` entry (callers widen the layout). */
export function diffHasHtmlEntry(
  diff: ContributionDiffEntry[] | null
): boolean {
  return (diff ?? []).some(
    (d) =>
      ((d.after ?? d.before) as { entryType?: string } | null)?.entryType ===
      "html"
  );
}

/**
 * Permalink for a citation endpoint: a work item or a knowledge entry.
 * Twin of the href rule in `bootstrap/capabilities/citation-links.ts` (workItemPermalink), which the citations route and the work item envelope share.
 */
function citationHref(id: string): string {
  return isWorkItemEndpointId(id)
    ? `/work/items/${encodeURIComponent(id)}`
    : `/knowledge/${encodeURIComponent(id)}`;
}

export function ContributionDiff({
  contributionId,
  onLoaded,
}: {
  readonly contributionId: string;
  /** Fired with the loaded diff so a parent can adapt layout (e.g. html width). */
  readonly onLoaded?: (diff: ContributionDiffEntry[]) => void;
}): ReactElement {
  const [diff, setDiff] = useState<ContributionDiffEntry[] | null>(null);
  const [citations, setCitations] = useState<ContributionCitationDiffEntry[]>(
    []
  );
  const [parity, setParity] = useState<ParityReportLike | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    setDiff(null);
    setCitations([]);
    setParity(null);
    setDiffError(null);
    let cancelled = false;
    fetch(
      `/api/v1/knowledge/contributions/${encodeURIComponent(contributionId)}/diff`,
      { credentials: "same-origin", cache: "no-store" }
    )
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{
          entries: ContributionDiffEntry[];
          citations?: ContributionCitationDiffEntry[];
          parity?: ParityReportLike;
        }>;
      })
      .then((j) => {
        if (!cancelled) {
          setCitations(j.citations ?? []);
          setParity(j.parity ?? null);
          setDiff(j.entries);
          onLoadedRef.current?.(j.entries);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled)
          setDiffError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [contributionId]);

  return (
    <ContributionDiffView
      entries={diff}
      citations={citations}
      parity={parity}
      isLoading={diff === null && diffError === null}
      error={diffError}
      hrefFor={citationHref}
      LinkComponent={PeekLink}
      renderMarkdown={(content) => <Markdown content={content} />}
      renderHtml={(html, title) => <HtmlRenderer html={html} title={title} />}
    />
  );
}
