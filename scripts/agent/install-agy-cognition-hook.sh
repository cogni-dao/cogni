#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

# Module: scripts/agent/install-agy-cognition-hook.sh
# Purpose: Install a stable user-level Antigravity SessionStart hook for Cogni cognition.
# Scope: User machine bootstrap only; does not change repo-local Antigravity project config.
# Side-effects: writes ~/.gemini/hooks/cogni-session-cognition.sh and reconciles one
#   `cogni-cognition` SessionStart entry into ~/.gemini/config/hooks.json.

set -euo pipefail

COGNI_GEMINI_HOME="${GEMINI_HOME:-$HOME/.gemini}"
HOOK_DIR="$COGNI_GEMINI_HOME/hooks"
CONFIG_DIR="$COGNI_GEMINI_HOME/config"
HOOK_PATH="$HOOK_DIR/cogni-session-cognition.sh"
CONFIG_PATH="$CONFIG_DIR/hooks.json"

mkdir -p "$HOOK_DIR" "$CONFIG_DIR"

cat >"$HOOK_PATH" <<'HOOK'
#!/usr/bin/env bash
# Cogni user-level Antigravity SessionStart hook.
#
# Keep this script user-owned and generic: it may run in many repos, so it reads
# only stable Cogni node metadata and yields cleanly when a repo already wires
# `.agents/hooks.json` with `cogni-cognition` or outside Cogni repos.
set -u

CACHE_FILE=".cogni/.cognition-cache.md"
FETCH_TIMEOUT=4

hook_input="$(cat 2>/dev/null)"

json_get() {
  local expr="$1"
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$hook_input" | jq -r "$expr" 2>/dev/null || true
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$hook_input" | python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if 'conversationId' in '''$expr''':
    v = d.get('conversationId') or ''
else:
    v = d.get('cwd') or (d.get('workspacePaths') or [''])[0] or ''
print(v)
" 2>/dev/null || true
  fi
}

workspace_cwd="$(json_get '.cwd // .workspacePaths[0] // empty')"
if [[ -z "$workspace_cwd" || ! -d "$workspace_cwd" ]]; then
  printf '{}\n'
  exit 0
fi

repo_root="$(git -C "$workspace_cwd" rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$repo_root" ]]; then
  printf '{}\n'
  exit 0
fi
cd "$repo_root" || { printf '{}\n'; exit 0; }

if [[ ! -f .cogni/repo-spec.yaml ]]; then
  printf '{}\n'
  exit 0
fi

# Prefer the versioned repo hook when present so a session never receives
# duplicate cognition payloads.
if [[ -f .agents/hooks.json ]] && grep -Fq '"cogni-cognition"' .agents/hooks.json 2>/dev/null; then
  printf '{}\n'
  exit 0
fi

conversation_id="$(json_get '.conversationId // empty' | tr -cd '[:alnum:]_-')"
if [[ -n "$conversation_id" ]]; then
  COGNI_AGY_LOCK="${TMPDIR:-/tmp}/cogni-cognition-agy-${conversation_id}.lock"
  mkdir "$COGNI_AGY_LOCK" 2>/dev/null || { printf '{}\n'; exit 0; }
  trap 'rmdir "$COGNI_AGY_LOCK" 2>/dev/null || true' EXIT
fi

read_env_file_value() {
  local var_name="$1"
  local env_file="${2:-.env.cogni}"
  [[ -f "$env_file" ]] || return 0
  awk -F= -v key="$var_name" '
    $1 == key {
      value = substr($0, length(key) + 2)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      gsub(/^["'\''"]|["'\''"]$/, "", value)
      print value
      exit
    }
  ' "$env_file" 2>/dev/null
}

valid_env_cogni() {
  local file="$1"
  [[ -f "$file" ]] || return 1
  [[ -n "$(read_env_file_value COGNI_NODE_API_KEY "$file")" ]]
}

derive_auth_root() {
  if [[ -n "${COGNI_NODE_AUTH_ROOT:-}" ]]; then
    printf '%s\n' "$COGNI_NODE_AUTH_ROOT"
    return 0
  fi
  if [[ -n "${CONDUCTOR_ROOT_PATH:-}" ]]; then
    printf '%s\n' "$CONDUCTOR_ROOT_PATH"
    return 0
  fi

  local common_dir
  common_dir="$(git rev-parse --git-common-dir 2>/dev/null)" || return 1
  (cd "$(dirname "$common_dir")" && pwd)
}

ensure_env_cogni_link() {
  valid_env_cogni ".env.cogni" && return 0

  local auth_root
  auth_root="$(derive_auth_root || true)"
  [[ -n "$auth_root" && "$auth_root" != "$repo_root" ]] || return 0
  valid_env_cogni "$auth_root/.env.cogni" || return 0
  [[ ! -e ".env.cogni" || -L ".env.cogni" ]] || return 0

  ln -sfn "$auth_root/.env.cogni" ".env.cogni" 2>/dev/null || true
}

ensure_env_cogni_link

node_slug="$(awk '
  /^intent:/ { in_intent = 1; next }
  in_intent && /^[^[:space:]]/ { in_intent = 0 }
  in_intent && /^[[:space:]]+name:/ {
    sub(/^[[:space:]]+name:[[:space:]]*/, ""); gsub(/["'\''"]/, ""); print; exit
  }
' .cogni/repo-spec.yaml 2>/dev/null)"

case "$node_slug" in
  operator | cogni-template | "") url="https://cognidao.org/api/v1/cognition" ;;
  *) url="https://${node_slug}.cognidao.org/api/v1/cognition" ;;
esac

agent_key="${COGNI_NODE_API_KEY:-$(read_env_file_value COGNI_NODE_API_KEY)}"

fetch_bundle() {
  if [[ -n "$agent_key" ]]; then
    curl -fsS --max-time "$FETCH_TIMEOUT" -H "Authorization: Bearer ${agent_key}" "$url" 2>/dev/null \
      | jq -r '.markdown // empty' 2>/dev/null
  else
    curl -fsS --max-time "$FETCH_TIMEOUT" "$url" 2>/dev/null \
      | jq -r '.markdown // empty' 2>/dev/null
  fi
}

write_cache_atomic() {
  mkdir -p "$(dirname "$CACHE_FILE")" 2>/dev/null || return 0
  local tmp="${CACHE_FILE}.tmp.$$"
  printf '%s\n' "$1" >"$tmp" 2>/dev/null && mv -f "$tmp" "$CACHE_FILE" 2>/dev/null
  rm -f "$tmp" 2>/dev/null
}

cache_is_repo_tracked() {
  git ls-files --error-unmatch -- "$CACHE_FILE" >/dev/null 2>&1
}

bundle_is_complete() {
  local contract_pattern='<agent-contract([[:space:]][^>]*)?>.*[^[:space:]].*</agent-contract>'
  [[ "$1" =~ $contract_pattern ]]
}

emit_inject_steps() {
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$1" | jq -Rs '{injectSteps:[{systemMessage:{systemMessage:.}}]}'
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps({"injectSteps":[{"systemMessage":{"systemMessage":sys.stdin.read()}}]}))'
  else
    printf '{}\n'
  fi
}

bundle="$(fetch_bundle)"
if bundle_is_complete "$bundle"; then
  write_cache_atomic "$bundle"
  emit_inject_steps "$bundle"
  exit 0
fi
if [[ -s "$CACHE_FILE" ]] && ! cache_is_repo_tracked && bundle_is_complete "$(cat "$CACHE_FILE")"; then
  emit_inject_steps "$(cat "$CACHE_FILE")"
  exit 0
fi

notice="$(cat <<EOF
COGNI COGNITION BOOTSTRAP BLOCKED

The Antigravity SessionStart hook ran, but it could not fetch the cognition bundle from:
  $url

Do not continue silently. Tell the user that session cognition did not load and
ask them to bootstrap the node credentials, then restart or resume the agent.

Most common fixes:
- register a NODE agent via /api/v1/agent/register
- save COGNI_NODE_API_KEY in the clone-root .env.cogni

Check hub health and verify GET $url resolves with your key.
EOF
)"
emit_inject_steps "$notice"
HOOK

chmod +x "$HOOK_PATH"

node - "$CONFIG_PATH" "$HOOK_PATH" <<'NODE'
const fs = require("node:fs");
const [configPath, hookPath] = process.argv.slice(2);

let data = {};
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (raw) {
    data = JSON.parse(raw);
  }
}

data["cogni-cognition"] = {
  SessionStart: [
    {
      type: "command",
      command: `bash "${hookPath}"`,
      timeout: 20,
    },
  ],
};

const tmp = `${configPath}.tmp.${process.pid}`;
fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
fs.renameSync(tmp, configPath);
NODE

cat <<EOF
Installed Cogni Antigravity cognition hook:
  $HOOK_PATH

Configured Antigravity user hooks:
  $CONFIG_PATH
EOF
