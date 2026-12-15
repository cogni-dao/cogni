---
description: Emit an on-demand succinct status update card matching the Cogni status layout
---

Read and follow [status-update skill](../skills/status-update/SKILL.md) to emit a single on-demand status update card for the current workstream (or for the focus specified in `$ARGUMENTS`, if non-empty).

Output **only** the formatted Markdown status-update block (no preamble or trailing chatter) unless extra explanation was explicitly requested in `$ARGUMENTS`. Verify every PR state, CI gate, work-item status, and number from current session tool output before printing.
