// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/shared-knowledge-base/cognition-bundle`). Owns this node's legacy
 *   rule text (the tooling invariants, the watch gate and the directive lines)
 *   and the orientation lookup, and binds them into the composer as inputs.
 * Scope: Pure functions + legacy rule-text constants. No I/O, no env, no container.
 * Invariants:
 *   - TOOLING_INVARIANTS_ARE_UNCONDITIONAL: code-owned tooling axioms and
 *     watch commands render even when the hub has no orientation. They do not
 *     supply a normal response template or make an incomplete bundle usable.
 *   - NO_COGNITION_IN_CODE: the rule text here is legacy. Move it into
 *     `operator-agent-orientation`, then delete it; the shared composer needs no
 *     release for that (task.0223, cognition-bundle-composer).
 *   - ONE_INVARIANT_LIST: `SESSION_BOOTSTRAP_INVARIANTS` feeds both the rendered
 *     invariants and the JSON `toolingInvariants` field. Old text the composer
 *     has no slot for joins it; nothing is dropped.
 *   - NO_GOVERNING_ROWS_IN_MARKDOWN: the governing index is accepted and stays
 *     in the JSON response; the markdown lists none (guidance-routing-design,
 *     decision 2026-12-03, mechanism T). No bundle byte budget.
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and the navigation
 *     frame are owned by the shared composer (story.5101, story.0044).
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/cognition-bundle-composer, https://cognidao.org/knowledge/node-baas-substrate-model
 * @internal
 */

import {
  type OrientationEntry,
  renderBundleMarkdown as renderSharedBundleMarkdown,
  type RenderBundleInput as SharedRenderBundleInput,
} from "@cogni/shared-knowledge-base/cognition-bundle";

export type { OrientationEntry };

/**
 * Code-owned tooling axioms, rendered independently of hub availability.
 * They complement the hub-owned complete agent-contract; they are not a
 * replacement for its normal response format, process, or status semantics.
 */
export const SESSION_BOOTSTRAP_INVARIANTS: readonly string[] = [
  "GROUND. Never act on intuition. Ground every decision in this node's goals, their KPIs and its documented practice: guides, skills, designs and roadmaps. Before any action, read your `<slug>-agent-orientation`, the architect skill it names (`operator-architect` on this hub), and every governing atom those name, in full. If no guide covers the action, write or refine that guide first, in the same work item. A deliberate deviation also refines the guide first. Each work-item edit names the atoms you used.",
  "FOCUS. ONE work item and ONE node per session. Work only a triaged item: scored, goal-linked, with `moves` or a recorded measurement gap. Pick from the top five by rank, or take the item the CEO named. Every Goal you propose serves one active node goal and names the KPI it moves. Its Done when includes that KPI's reading after release. If no KPI fits, record the gap and propose one through `metrics-expert` first. The item is your plan: claim it and keep its Done when checklist current. The item's status gates the allowed action. Triage new work before anything else.",
  "PROVE. Ship the smallest change that moves the KPI, the same day. Done is a PASS /validate-candidate scorecard at the exact build SHA. Then read the moved KPI on production after one metric window, against its pinned baseline (`kpi-through-delivery`). Tests are CI hygiene, never proof.",
  "Ship via PR: branch → CI green → flight to candidate → /validate-candidate → operator merge → promote. Watch each async gate with <watch-gate> below.",
  // These six lines come from the operator's old session-bundle composer (task.0223
  // L1, L3-L7; L2 is served by FOCUS). The shared composer has no slot for them, so
  // they are kept here as tooling invariants until the operator orientation serves
  // them, through cognition-rule-text-retirement. Then delete.
  "Your items live in THIS node's store — each node owns its own `knowledge_<slug>` database, so there is no central ledger to fall back to.",
  "File a work item with `POST /api/v1/work/items`: the server allocates the id, never send one.",
  "`status` ∈ needs_triage|needs_research|needs_design|needs_design_review|needs_implement|needs_implementation_review|needs_validation|needs_merge|needs_closeout|done|blocked|cancelled. There is no `in_progress`.",
  "A forward move is one stage and needs the exit artifact (`POST /api/v1/work/items/{id}/artifacts`) or fact of the stage it leaves; a jump or a missing artifact is a 409 `gate_unmet` with `from`, `to` and `missing`, and nothing is written. Triage records a `triage` artifact (verdict research or design) before it routes.",
  "`done` follows `needs_closeout`, which follows the merge: the move to `done` needs the latest `closeout` artifact, never a bare status write.",
  'Cite an existing entry in your edit: `POST /api/v1/knowledge/contributions/{id}/commits` with `{op:"cite", citingId, citedId, citationType}` — cross-plane cites (target on main) resolve and stay valid post-merge.',
];

/**
 * How to watch an async CI/CD gate — the ONE portable technique, tagged for
 * machine parse + recall. Code-owned (survives an empty hub) and XML-structured
 * so any harness (Claude, Codex, OpenAI, plain shell) extracts the exact command
 * without prose parsing. Deliberately terse: five tagged atoms, no run-on prose.
 */
export const SESSION_WATCH_GATE = `<watch-gate rule="ONE blocking command; its exit code or matched value IS the verdict — no harness-specific monitor/background/notification primitive, never fire-and-forget, re-read the ground-truth signal before reporting">
  <ci-green>gh pr checks {PR} --watch --fail-fast — blocks; 0=all pass, nonzero=failed. NOT --required (omits real gates, e.g. build). Re-read after (one-shot 8=pending) — finished ≠ green.</ci-green>
  <flight-landed>node: follow GET /api/v1/deploy/workloads/releases/{releaseId}?nodeId=&env= to its end: active=landed; parked=FAILED (read step reasons); superseded=newer release; no phase change 15 min=stalled, report. Nodes use no GitHub workflow. Operator only: gh run watch {run} --exit-status. Then ONE .buildSha read. Bound it.</flight-landed>
  <deploy-landed>preview/production: same rule. Never poll /version (blind to failure).</deploy-landed>
  <truth>verdict = release or run end + one .buildSha read; green run + wrong SHA = FAILED.</truth>
</watch-gate>`;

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

/**
 * The directive sentences the old composer carried inside its frame lines. Each
 * joins the end of its navigation line in the shared composer; the app deletes
 * a slot once its orientation serves the text. `orientationSeed` and
 * `credentials` had no operator text and stay empty.
 */
const LEGACY_DIRECTIVES = {
  domainRefine:
    "Contribute durable knowledge: `/contribute-knowledge-to-cogni` (refine in place > write new).",
  queueAdopt: "Adopt over create.",
} as const;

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
  /** Defaults to `SESSION_BOOTSTRAP_INVARIANTS`. */
  toolingInvariants?: readonly string[];
};

/**
 * Render the kickstart bundle as GFM markdown. Codex injects hook stdout;
 * Claude and supported OpenCode load the complete cached projection natively.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
  const { governingIndex } = input;
  return renderSharedBundleMarkdown({
    ...input,
    toolingInvariants: input.toolingInvariants ?? SESSION_BOOTSTRAP_INVARIANTS,
    watchGate: SESSION_WATCH_GATE,
    legacyDirectives: LEGACY_DIRECTIVES,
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
