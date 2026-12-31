Run /test guidance for: #$ITEM

Keep #$ITEM bound to the current node; preserve all invocation arguments.
Read the complete owning test contract before deciding whether any test should be written or run:

```bash
set -euo pipefail
set -a
source "$(git rev-parse --show-toplevel)/.env.cogni"
set +a
: "${COGNI_NODE_API_KEY:?saved operator credential required}"
body=$(curl -fsS --max-time 20 --retry 1 \
  -H "Authorization: Bearer $COGNI_NODE_API_KEY" \
  "https://cognidao.org/api/v1/knowledge/node-test-contract")
printf '%s\n' "$body" | jq -er '.content | select(type == "string" and length > 0)'
```

Use the saved operator credential above; never forward a sovereign node bearer.
Prioritize live E2E validation (`validate-candidate`) over unit tests. Author or edit
tests only for Pareto critical invariants, never chase coverage or run local
`pnpm test:ci` / workspace `pnpm typecheck` loops by default.
