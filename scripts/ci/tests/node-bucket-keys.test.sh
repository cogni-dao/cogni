#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO
#
# task.5540 — the secrets catalog is the ONLY list of node-bucket key names.
# Drives the REAL reconcile-secrets.sh (seed_node_app_secrets, _node_gets_key,
# node_baseline_keys) with a stubbed seed_kv against the real catalog plus a
# fixture workspace (node-sovereign catalog, platform-service key, payments +
# operator key). Key NAMES only; no secret values leave this process.
#
# Run: bash scripts/ci/tests/node-bucket-keys.test.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
export REPO_ROOT
LEGACY="$SCRIPT_DIR/fixtures/legacy-node-keys.txt"

TMPROOT=$(mktemp -d -t node-bucket-keys.XXXXXX)
trap 'rm -rf "$TMPROOT"' EXIT
SEED_LOG="$TMPROOT/seed.log"

# ── Fixture workspace: real operator catalog + fixture entries ────────────────
FIX="$TMPROOT/ws"
mkdir -p "$FIX/infra" "$FIX/nodes/fixnode/.cogni"
cp "$REPO_ROOT/infra/secrets-catalog.yaml" "$FIX/infra/secrets-catalog.yaml"
cp -R "$REPO_ROOT/infra/catalog" "$FIX/infra/catalog"
printf 'name: fixnode\ntype: node\n' >"$FIX/infra/catalog/fixnode.yaml"
cat >>"$FIX/infra/secrets-catalog.yaml" <<'YAML'

  - name: FIXTURE_PLATFORM_SERVICE_KEY
    tier: A1
    service: akash-tx-actuator
    consumedBy: [pod]
    required: false
    category: Fixture
    source: agent
    description: fixture platform-service key (owned by a separate loop, never a node bucket)
    steps: []
    generate: { kind: hex, bytes: 32 }
YAML
cat >"$FIX/nodes/fixnode/.cogni/secrets-catalog.yaml" <<'YAML'
secrets:
  - name: FIXNODE_SOVEREIGN_KEY
    tier: A1
    required: false
    category: Fixture
    source: agent
    description: fixture node-sovereign key
    steps: []
    generate: { kind: hex, bytes: 32 }
YAML

# Globals the lib expects from provision-env-vm.sh.
DEPLOY_ENV="candidate-a"
DOMAIN="test.cognidao.org"
VM_IP="10.0.0.1"
POSTGRES_ROOT_PASSWORD="postgres-root"
APP_DB_USER="app_user"; APP_DB_PASSWORD="pw_app"
APP_DB_SERVICE_USER="app_service"; APP_DB_SERVICE_PASSWORD="pw_svc"
CATALOG_FILE="$FIX/infra/secrets-catalog.yaml"
APP_SOURCE_DIR="$FIX"
PAYMENT_NODES="poly"
export DEPLOY_ENV DOMAIN VM_IP POSTGRES_ROOT_PASSWORD APP_DB_USER APP_DB_PASSWORD \
  APP_DB_SERVICE_USER APP_DB_SERVICE_PASSWORD CATALOG_FILE APP_SOURCE_DIR PAYMENT_NODES

# Every catalog name set non-empty: a superset of any workflow job env (the
# provision job exports CLOUDFLARE_*, GRAFANA_*, NODE_*_OWNER under `set -a`).
while read -r n; do export "$n=value-of-$n"; done \
  < <(yq -N '.secrets[].name' "$FIX/infra/secrets-catalog.yaml")
export DATABASE_SSL_CA_CERT="ca-cert"

# shellcheck source=../../setup/lib/reconcile-secrets.sh
source "$REPO_ROOT/scripts/setup/lib/reconcile-secrets.sh"

log_info() { :; }
log_step() { :; }
bao_get_field() { printf ''; }
host_for_node() { printf '%s.%s' "$1" "$2"; }
seed_kv() { printf '%s|%s|%s\n' "$1" "$2" "$3" >>"$SEED_LOG"; }

# Materialize-style two-file reader (operator catalog + the target's own).
CATALOG_FILES=("$CATALOG_FILE")
use_target() {
  CATALOG_FILES=("$CATALOG_FILE")
  [[ -f "$FIX/nodes/$1/.cogni/secrets-catalog.yaml" ]] \
    && CATALOG_FILES+=("$FIX/nodes/$1/.cogni/secrets-catalog.yaml")
  return 0
}
_cat_field() {
  local file value
  for file in "${CATALOG_FILES[@]}"; do
    value="$(yq -N "(.secrets[] | select(.name == \"$1\") | $2) // \"\"" "$file" 2>/dev/null | head -1)"
    if [[ -n "$value" ]]; then printf '%s' "$value"; return 0; fi
  done
}

pass=0; fail=0
assert() { # <0|1 result> <desc>
  if [[ "$1" -eq 0 ]]; then pass=$((pass + 1)); printf 'OK   %s\n' "$2"
  else fail=$((fail + 1)); printf 'FAIL %s\n' "$2"; fi
}

# Human catalog keys WITHOUT `pod` in consumedBy: never node-bucket keys.
HUMAN_NO_POD="$(yq -N '.secrets[] | select(.source == "human" and ((.consumedBy // []) | contains(["pod"]) | not)) | .name' "$FIX/infra/secrets-catalog.yaml")"
assert "$([[ "$HUMAN_NO_POD" == *CLOUDFLARE_API_TOKEN* && "$HUMAN_NO_POD" == *NODE_MINT_OWNER* ]] && echo 0 || echo 1)" \
  "fixture precondition: human-without-pod set is non-empty (CLOUDFLARE_API_TOKEN, NODE_MINT_OWNER)"

NODES=(operator poly node-template fixnode)

# ── 1. Key-name test per node and lane against the 53 legacy names ────────────
for lane in candidate-a preview production; do
  export DEPLOY_ENV="$lane"
  for node in "${NODES[@]}"; do
    use_target "$node"
    : >"$SEED_LOG"
    seed_node_app_secrets "$node"
    written="$(cut -d'|' -f2 "$SEED_LOG" | sort -u)"
    leak=0
    for k in $HUMAN_NO_POD; do grep -qx "$k" <<<"$written" && { echo "  leaked: $k"; leak=1; }; done
    assert "$leak" "[$lane/$node] no human key without pod is written"
    miss=0
    while read -r k; do
      _node_gets_key "$node" "$k" || continue
      grep -qx "$k" <<<"$written" || { echo "  missing legacy key: $k"; miss=1; }
    done <"$LEGACY"
    assert "$miss" "[$lane/$node] every gated legacy key (53-name fixture) is still written"
  done
done
export DEPLOY_ENV="candidate-a"

# fixnode's own key reaches ONLY the fixnode bucket (emitter scoped by onlyNode).
r=0
for node in "${NODES[@]}"; do
  use_target "$node"
  keys="$(node_baseline_keys "$node")"
  if [[ "$node" == fixnode ]]; then grep -qx FIXNODE_SOVEREIGN_KEY <<<"$keys" || r=1
  else grep -qx FIXNODE_SOVEREIGN_KEY <<<"$keys" && r=1; fi
done
assert "$r" "node-sovereign catalog key reaches only its own node bucket"

# ── 2. Catalog-driven custody: `service: X` reaches only X ────────────────────
# Real _node_gets_key, two-file _cat_field, run per target.
declare -A KEY_SERVICE KEY_SOURCE
while IFS='|' read -r n s src; do KEY_SERVICE[$n]="$s"; KEY_SOURCE[$n]="$src"; done \
  < <(yq -N '.secrets[] | select(.service != null) | .name + "|" + .service + "|" + .source' "$FIX/infra/secrets-catalog.yaml")
declare -A REACH   # "<node>|<key>" -> 1 when the key lands in that node's bucket
for node in "${NODES[@]}"; do
  use_target "$node"
  for k in $(node_baseline_keys "$node"); do
    _node_gets_key "$node" "$k" && REACH["$node|$k"]=1
  done
done
r=0; agent_checked=0
for k in "${!KEY_SERVICE[@]}"; do
  x="${KEY_SERVICE[$k]}"
  case "$x" in _shared | _system) continue ;; esac
  for node in "${NODES[@]}"; do
    reach="${REACH["$node|$k"]:-0}"
    if [[ "$x" == "$node" || ( "$x" == poly && " $PAYMENT_NODES " == *" $node "* ) ]]; then
      if [[ "${KEY_SOURCE[$k]}" == agent && "$reach" != 1 ]]; then
        # Platform services own no node bucket; every other owner must receive it.
        printf '  owner %s missing agent key %s\n' "$node" "$k"; r=1
      fi
      [[ "${KEY_SOURCE[$k]}" == agent ]] && agent_checked=$((agent_checked + 1))
    elif [[ "$reach" == 1 ]]; then
      printf '  custody leak: service %s key %s reached %s\n' "$x" "$k" "$node"; r=1
    fi
  done
done
assert "$r" "service: X keys reach only X; agent keys reach their owner (GIT_REVIEW_SIGNING_SEED class)"
assert "$([[ "${KEY_SERVICE[GIT_REVIEW_SIGNING_SEED]:-}" == operator && "${REACH["operator|GIT_REVIEW_SIGNING_SEED"]:-0}" == 1 && "${REACH["poly|GIT_REVIEW_SIGNING_SEED"]:-0}" == 0 && "${REACH["node-template|GIT_REVIEW_SIGNING_SEED"]:-0}" == 0 ]] && echo 0 || echo 1)" \
  "GIT_REVIEW_SIGNING_SEED reaches the operator bucket only"

# Platform-service keys reach no node bucket (even with consumedBy: [pod]).
r=0
for node in "${NODES[@]}"; do [[ "${REACH["$node|FIXTURE_PLATFORM_SERVICE_KEY"]:-0}" == 1 ]] && r=1; done
assert "$r" "platform-service key reaches no node bucket"

# appliesTo: payments + service: operator: the typed schema rejects the pair at
# load (so the emitter can never list it), but the shell gate still pins its
# meaning (payments returns before the service check), driven through a raw fixture.
PAYFIX="$TMPROOT/payments-operator.yaml"
printf 'secrets:\n  - name: FIXTURE_PAYMENTS_OPERATOR_KEY\n    appliesTo: payments\n    service: operator\n' >"$PAYFIX"
CATALOG_FILES=("$PAYFIX")
r=0
_node_gets_key poly FIXTURE_PAYMENTS_OPERATOR_KEY || r=1
_node_gets_key operator FIXTURE_PAYMENTS_OPERATOR_KEY && r=1
_node_gets_key node-template FIXTURE_PAYMENTS_OPERATOR_KEY && r=1
assert "$r" "appliesTo: payments + service: operator reaches payment nodes only (gate)"
# ...and neither the real catalog nor the typed schema may hold that combination.
assert "$([[ -z "$(yq -N '.secrets[] | select(.appliesTo == "payments" and .service == "operator") | .name' "$REPO_ROOT/infra/secrets-catalog.yaml")" ]] && echo 0 || echo 1)" \
  "real catalog holds no appliesTo: payments + service: operator entry"
mkdir -p "$TMPROOT/bad/infra" "$TMPROOT/bad/nodes"
{ cat "$REPO_ROOT/infra/secrets-catalog.yaml"; printf '  - name: BAD_PAYMENTS_OPERATOR\n    tier: A1\n    service: operator\n    appliesTo: payments\n    required: false\n    category: Fixture\n    source: agent\n    description: x\n    steps: []\n    generate: { kind: hex, bytes: 32 }\n'; } >"$TMPROOT/bad/infra/secrets-catalog.yaml"
assert "$(pnpm --dir "$REPO_ROOT" exec tsx "$REPO_ROOT/scripts/lib/print-pod-keys.ts" --node-bucket --node operator --repo-root "$TMPROOT/bad" >/dev/null 2>&1 && echo 1 || echo 0)" \
  "typed catalog schema rejects appliesTo: payments + service: operator"

# ── Emitter exclusions asserted directly on the emitter output ───────────────
# Platform-service keys and syncTo: litellm-virtual-key keys are owned by other
# loops; neither may appear in ANY node bucket, even with consumedBy: [pod].
EXCLUDED="$(yq -N '.secrets[] | select(.syncTo == "litellm-virtual-key" or .service == "akash-tx-actuator" or .service == "database-reliability-actuator" or .service == "database-reliability-readmitter") | .name' "$FIX/infra/secrets-catalog.yaml")"
assert "$([[ "$EXCLUDED" == *LITELLM_VIRTUAL_KEY* && "$EXCLUDED" == *FIXTURE_PLATFORM_SERVICE_KEY* ]] && echo 0 || echo 1)" \
  "fixture precondition: excluded set holds a syncTo key and a platform-service key"
r=0
for node in operator poly node-template; do
  use_target "$node"
  keys="$(node_baseline_keys "$node")"
  for k in $EXCLUDED; do grep -qx "$k" <<<"$keys" && { echo "  excluded key in $node bucket: $k"; r=1; }; done
done
assert "$r" "platform-service and syncTo keys are absent from operator, poly and node-template buckets"

# ── Fail closed: a bad catalog read writes nothing ───────────────────────────
r=0
for bad in /nonexistent "$TMPROOT/empty-root"; do
  mkdir -p "$TMPROOT/empty-root"
  : >"$SEED_LOG"
  ( APP_SOURCE_DIR="$bad"; seed_node_app_secrets operator ) 2>/dev/null && r=1
  [[ ! -s "$SEED_LOG" ]] || r=1
done
assert "$r" "missing operator catalog: seed fails and writes nothing"
r=0
: >"$SEED_LOG"
( seed_node_app_secrets no-such-node ) 2>/dev/null && r=1
[[ ! -s "$SEED_LOG" ]] || r=1
assert "$r" "unknown node: seed fails and writes nothing"
r=0
pnpm --dir "$REPO_ROOT" exec tsx "$REPO_ROOT/scripts/lib/print-pod-keys.ts" --node-bucket --node operator --repo-root /nonexistent >"$TMPROOT/emit.out" 2>/dev/null && r=1
[[ ! -s "$TMPROOT/emit.out" ]] || r=1
assert "$r" "emitter exits nonzero with empty stdout on a missing catalog"

# ── Every registry node (infra/catalog type: node) yields a usable bucket list ─
use_target operator
while read -r n; do
  c=0; out="$(node_baseline_keys "$n" 2>/dev/null)" || c=1
  cnt=$(printf '%s\n' "$out" | grep -c .) || true
  printf '  %s: %s keys\n' "$n" "$cnt"
  [[ "$c" -eq 0 && "$cnt" -ge 20 ]] || c=1
  assert "$c" "registry node $n: node_baseline_keys exits 0 with >= 20 keys"
done < <(yq -N 'select(.type == "node") | .name' "$REPO_ROOT"/infra/catalog/*.yaml)

# ── 3. Order: each DSN is written after its password input ────────────────────
use_target operator
order="$(node_baseline_keys operator)"
idx() { grep -nx "$1" <<<"$order" | cut -d: -f1; }
r=0
for pair in APP_DB_PASSWORD:DATABASE_URL APP_DB_SERVICE_PASSWORD:DATABASE_SERVICE_URL DOLTGRES_PASSWORD:DOLTGRES_URL; do
  pw="${pair%%:*}"; dsn="${pair##*:}"
  [[ -n "$(idx "$pw")" && -n "$(idx "$dsn")" && "$(idx "$pw")" -lt "$(idx "$dsn")" ]] || { echo "  order: $pw !< $dsn"; r=1; }
done
assert "$r" "each DSN composes after its password input"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
