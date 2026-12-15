---
name: status-update
description: >-
  Emit a succinct, structured status-update card on demand when invoked via
  `/status-update` (or `tldr`) or when the agent autonomously decides it is an
  appropriate checkpoint to report progress, open gates, or human blockers.
---

# On-demand `/status-update`

Deliver a compact, scannable status card matching the Cogni status-update layout **only when needed** — never as a mandatory per-turn gate or Stop-hook format.

## When to invoke

- **Human-prompted:** The user runs `/status-update` (optionally with a focus/scope), asks for `tldr`, or asks where things stand.
- **Autonomous checkpoint:** You decide a brief executive summary is warranted (milestone reached, handing off across blocked/waiting CI or merge gates, or needing user intent, permission, or money).
- **Skip on routine turns:** Do not force this block on normal exploratory, conversational, or single-step responses. Do not wrap output in XML `<status-contract>` tags or add Stop/per-turn enforcement hooks.

## Output contract

Render the card cleanly using this exact structure:

```markdown
| 🎯 **Goal**             | <approved, ≤12 words, byte for byte; `—` until design review approves it>                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Done when**           | <approved acceptance test, byte for byte; `—` until design review approves it>                                  |
| **Status · Not proven** | <emoji + the item's lifecycle status read this turn> · <the biggest claim you did not verify this turn, or `—`> |
| **Read**                | <the guides you read this session, as links you opened, or `—` if none>                                         |

| item                                                     | links                       | status             | next                                                                          |
| -------------------------------------------------------- | --------------------------- | ------------------ | ----------------------------------------------------------------------------- |
| [task.N — ≤4 words](https://<node-host>/work/items/{id}) | [PR #N](url) · [inbox](url) | 🔵 needs_implement | <agent action> · 👀 [gate](url) · 👉 needs you: <intent, permission or money> |

> <emoji> **Bottom line —** <the direct answer in plain words: one sentence, or two of at most 20 words each; a number carries its unit, window and source>

Emoji: 🔵 working · 👀 watching a named gate · 👉 needs a human · 🔴 broken, fixing · 🟢 proven live.
```

## Rules

1. **At most four rows** in the `item | links | status | next` table. Omit `👉 needs you:` on rows that do not require human intent, permission, or money. If no work item exists for an ad-hoc task, use a short task label with an active PR/link instead of inventing a work-item URL.
2. **Earn every `🟢`:** Mark an item `🟢` only when you directly observed live, verified proof in this turn (CI/merge state, live HTTP/Loki check, or passing test run after the final edit). Put anything unverified in **Not proven**.
3. **Verify numbers and links:** Every number in **Bottom line** carries its unit, window, and source. Never invent URLs, lifecycle statuses, or test counts.
4. **Stay succinct:** Keep **Bottom line** to 1–2 sentences of at most 20 words each. When invoked explicitly via `/status-update`, output only the block above (plus requested detail only if the user explicitly asked for deep detail).
5. **Reference:** Format and signal rationale live in [agent-contract-design-basis](https://node-template.cognidao.org/knowledge/agent-contract-design-basis).
