// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/shared-knowledge-base/cognition-bundle`). Passes no rule inputs;
 *   owns only the orientation lookup and skill-count projection.
 * Scope: Pure functions + orientation lookup. No I/O, no env, no container.
 * Invariants:
 *   - NO_COGNITION_IN_CODE: rule text lives in `operator-agent-orientation`
 *     and its required hub owners, never here; the input type omits the
 *     composer's rule-text slots (task.5517, cognition-rule-text-retirement).
 *   - NO_GOVERNING_ROWS_IN_MARKDOWN: the governing index is accepted and stays
 *     in the JSON response; the markdown lists none (guidance-routing-design,
 *     decision 2026-12-03, mechanism T). No bundle byte budget.
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and the navigation
 *     frame are owned by the shared composer (story.5101, story.0044).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/cognition-bundle-composer, https://node-template.cognidao.org/knowledge/cognition-rule-text-retirement
 * @internal
 */

import {
  type OrientationEntry,
  renderBundleMarkdown as renderSharedBundleMarkdown,
  type RenderBundleInput as SharedRenderBundleInput,
} from "@cogni/shared-knowledge-base/cognition-bundle";

export type { OrientationEntry };

/** Minimal read surface `resolveOrientation` needs from the knowledge store. */
export interface OrientationLookupPort {
  getKnowledge(
    id: string
  ): Promise<{ id: string; content: string } | null | undefined>;
}

/**
 * Resolve the current-node orientation entry by direct id lookup.
 *
 * The domain scan that discovers orientation entries only reads the newest
 * PER_DOMAIN_LIMIT rows per domain, so once a domain outgrows the limit an
 * older `<slug>-agent-orientation` entry silently drops out of the scan and
 * the bundle reports it as unseeded (bug.5280). Direct lookup by exact id is
 * the ground truth; the scan result is only a fallback for suffix-named
 * entries, and the generic starter seed every node inherits comes last.
 */
export async function resolveOrientation(
  port: OrientationLookupPort,
  exactOrientationId: string,
  scannedOrientationId: string | null
): Promise<OrientationEntry | null> {
  const candidates = [
    exactOrientationId,
    scannedOrientationId,
    "cogni-agent-orientation",
  ];
  for (const id of candidates) {
    if (!id) continue;
    const entry = await port.getKnowledge(id);
    if (entry) {
      return { id: entry.id, content: entry.content };
    }
  }
  return null;
}

export type RenderBundleInput = Omit<
  SharedRenderBundleInput,
  | "toolingInvariants"
  | "watchGate"
  | "legacyDirectives"
  | "skillsIndex"
  | "governingIndex"
> & {
  /** The hub's governing index. Never listed in the markdown; its `skill` rows give the subtitle count. */
  governingIndex: NonNullable<SharedRenderBundleInput["governingIndex"]>;
};

/**
 * Render the kickstart bundle as GFM markdown. Codex injects hook stdout;
 * Claude and supported OpenCode load the complete cached projection natively.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
  const { governingIndex } = input;
  return renderSharedBundleMarkdown({
    ...input,
    governingIndex,
    skillsIndex: governingIndex
      .filter((r) => r.entryType === "skill")
      .map((r) => ({
        id: r.id,
        title: r.useWhen,
        entryType: r.entryType,
        domain: r.domain,
      })),
  });
}
