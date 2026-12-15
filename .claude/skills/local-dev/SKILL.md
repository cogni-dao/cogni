---
name: local-dev
description: Start and verify Cogni Operator local development (`pnpm dev:infra`, `pnpm dev:stack`, `pnpm dev:verify`) and route node local dev to `@cogni-dao/local-dev`. Use when setting up, launching, or validating local development across worktrees.
---

# local-dev

This file is only the trigger. The knowledge hub is the authoritative, refinable contract.

Read this operator-owned entry with `COGNI_OPERATOR_NODE_API_KEY`, then follow it in full:

- `GET https://cognidao.org/api/v1/knowledge/local-agent-development`

Operator keeps its own Docker `pnpm dev:infra` + `pnpm dev` stack (do not add `@cogni-dao/local-dev` here). Do not reconstruct or preserve a fallback copy in this repository.
