# guidance-routing eval (external lane)

**What it measures.** Whether an agent can find the hub guidance that governs a real task from the rows a routing mechanism shows it. The gold set (`gold.json`) holds 18 work items and the 55 governing entries that govern them, each with its entry type. The design is the hub entry [`guidance-routing-design`](https://cognidao.org/knowledge/guidance-routing-design).

**How to run.** It is not part of PR CI: it needs a live node, a node API key, and real model calls. It is excluded from the package build and typecheck; only the scorer's unit test (`nodes/operator/app/tests/unit/scripts/guidance-routing-score.test.ts`) runs in vitest.

```bash
# Reachable ceiling only — no model calls. Works against any build.
EVAL_API_KEY=<node key> pnpm eval:guidance-routing -- --mechanism T --ceiling-only

# Selector run: mean of 2 blind selector runs of plain T, then the decision-table verdict.
# Selector: the node's own chat route (free gpt-oss-120b) through a tool-free graph you name with
# EVAL_GRAPH, or any OpenAI-compatible endpoint via EVAL_COMPLETIONS_URL. One of them is required (exit 2 otherwise).
EVAL_API_KEY=<node key> EVAL_GRAPH=<tool-free graph> pnpm eval:guidance-routing -- --mechanism T --out /tmp/guidance-routing.json
```

`EVAL_BASE_URL` defaults to `https://cognidao.org` (use `https://test.cognidao.org` for a flighted candidate). Work-item text comes from `EVAL_WORK_BASE_URL` (default `https://cognidao.org`), so no internal text is committed. The node's chat route caps each message, not each request, at 4,000 characters, so the runner splits the prompt across consecutive user messages of at most `EVAL_MAX_MESSAGE_CHARS` (default 3,900). `EVAL_MODEL` overrides the model; `EVAL_GRAPH` names the selector graph on the node route and has no default (`pr-review` is a grounded, tool-using reviewer since story.5102 and is not blind). `EVAL_COMPLETIONS_URL` plus `EVAL_COMPLETIONS_API_KEY` point the selector at any other OpenAI-compatible endpoint, sent as one message unless `EVAL_MAX_MESSAGE_CHARS` is set.

**Mechanisms.**

- `T` (default, the chosen mechanism): the selector picks 1–3 shelves from the bundle's domain pointers, the runner pulls each through `/api/v1/knowledge/index?domain=`, keeps governing types, then the selector picks entries. The bundle markdown lists no governing rows. That route hides EDO types, so `decision` rows are unreachable on this path.
- `T+method` (row 3): plain T with the `method` shelf always added. It is scored when plain T is below the bar.
- `BM25` (row 5): BM25 over each row's id, type, domain and useWhen keeps the top 50, then the selector picks entries.
- `A`: the whole governing index in context, from the bundle's `governingIndex`. It is a comparison and has no decision-table row; it exits INCONCLUSIVE.

**Where rows come from (`--rows`).**

- `bundle` (default): the live cognition bundle — the external path.
- `tool`: the internal path, captured for real. The runner posts one message to `/api/v1/ai/chat` for a graph that binds the tool (`EVAL_TOOL_GRAPH`, default `brain`), asking it to call `core__knowledge_index`. It then reads that call's result from the AI SDK stream: the `tool-output-available` event that matches the `tool-input-start` naming the tool. If the graph never calls the tool, the run fails rather than falling back. On candidate: `EVAL_BASE_URL=https://test.cognidao.org EVAL_API_KEY=<candidate key> pnpm eval:guidance-routing -- --mechanism T --rows tool`.
- `<file>`: a JSON file of rows (`{"entries":[…]}` or an array), such as a saved tool result.

**Scores.** Micro recall@3, @5 and @10 over all labels, and rules@5 over the 19 rule labels, each the mean of at least `minRuns` runs (`--runs` below that exits 2 before any model call). The ceiling line is the share of labels present in the rows shown; no selector can beat it.

**The gate.** `thresholds.json` encodes the design's decision table. No row depends on the bundle size. Plain T at recall@10 ≥ 0.85 keeps plain T (row 1); below it, score T plus `method` (row 2). T plus `method` at recall@10 ≥ 0.85 keeps it (row 3); from 0.80 to under 0.85 runs the patch pass (row 4); below 0.80, or a failed patch pass, evaluates BM25 top-50 at recall@10 ≥ 0.85 (row 5). Below that, row 6 names the best-measured mechanism of T, T plus `method` and BM25 by recall@10 as a stopgap and opens the embeddings spike. Rows 5–6 compare mechanisms, so pass earlier `--out` cards with `--prior a.json,b.json`. The report prints the markdown's byte count for the record. Exit code: 0 = the table ships the mechanism (row 1, 3 or 5) or a ceiling-only report; 1 = any other row; 3 = INCONCLUSIVE (the row needs a mechanism not yet measured, `A` was run, or a failed read); 2 = bad arguments. `--out` writes the JSON scorecard with the build SHA, row count, per-run scores and picks; don't commit it.

**Bias.** The gold labels and the design's measured selectors were all Claude; the default selector here is the non-Claude `gpt-oss-120b`. Get a non-Claude or human relabel of at least 5 tasks before trusting a borderline pass. Change `gold.json` or `thresholds.json` only with a reasoned commit.
