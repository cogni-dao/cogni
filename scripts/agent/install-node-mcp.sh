#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Module: scripts/agent/install-node-mcp.sh
# Purpose: Install the user-level stdio <-> Streamable HTTP Cogni MCP bridge and
#   reconcile one `cogni-node` entry across Antigravity, Codex, and Claude Code.
# Scope: User machine bootstrap only (no secrets copied outside .env.cogni).
# Side-effects:
#   - Atomically installs scripts/agent/cogni-mcp-bridge.mjs to
#     ${COGNI_HOME:-$HOME/.cogni}/bin/cogni-mcp-bridge.mjs (mode 0755).
#   - Reconciles `cogni-node` in:
#       * ${GEMINI_HOME:-$HOME/.gemini}/config/mcp_config.json (Antigravity)
#       * ${CODEX_HOME:-$HOME/.codex}/config.toml (Codex marked block, deduping unmarked tables)
#       * ${CLAUDE_CONFIG_PATH:-$HOME/.claude.json} (Claude Code)
#   - Removes stale ${GEMINI_HOME:-$HOME/.gemini}/antigravity-cli/mcp/cogni-node_cogni-node
#     and workspace .agents/plugins/cogni-node/mcp_config.json when present.
#   - Runs a best-effort non-fatal `node <bridge> --warm` for the current repo.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_SRC="$SCRIPT_DIR/cogni-mcp-bridge.mjs"

if [[ ! -f "$BRIDGE_SRC" ]]; then
  printf 'error: install-node-mcp: missing bridge source %s\n' "$BRIDGE_SRC" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  printf 'warn: install-node-mcp: node not found; skipped MCP bridge install\n' >&2
  exit 0
fi

COGNI_HOME_DIR="${COGNI_HOME:-$HOME/.cogni}"
BRIDGE_DIR="$COGNI_HOME_DIR/bin"
BRIDGE_PATH="$BRIDGE_DIR/cogni-mcp-bridge.mjs"

GEMINI_HOME_DIR="${GEMINI_HOME:-$HOME/.gemini}"
AGY_CONFIG="$GEMINI_HOME_DIR/config/mcp_config.json"
AGY_STALE_PLUGIN_CACHE="$GEMINI_HOME_DIR/antigravity-cli/mcp/cogni-node_cogni-node"

CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
CODEX_CONFIG="$CODEX_HOME_DIR/config.toml"

CLAUDE_CONFIG="${CLAUDE_CONFIG_PATH:-$HOME/.claude.json}"

mkdir -p "$BRIDGE_DIR" "$GEMINI_HOME_DIR/config" "$CODEX_HOME_DIR"

# 1. Atomic bridge install (0755) with cleanup trap
TMP_BRIDGE="$BRIDGE_PATH.tmp.$$"
trap 'rm -f "$TMP_BRIDGE"' EXIT
cp "$BRIDGE_SRC" "$TMP_BRIDGE"
chmod 755 "$TMP_BRIDGE"
mv -f "$TMP_BRIDGE" "$BRIDGE_PATH"
trap - EXIT

# 2. Reconcile Antigravity, Codex, and Claude Code configs atomically
node - "$BRIDGE_PATH" "$AGY_CONFIG" "$CODEX_CONFIG" "$CLAUDE_CONFIG" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const [bridgePath, agyConfigPath, codexConfigPath, claudeConfigPath] = process.argv.slice(2);

function writeFileAtomic(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const targetMode = mode === undefined ? 0o600 : mode;
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode: targetMode });
    fs.chmodSync(tmp, targetMode);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function existingMode(filePath) {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

function parseTomlHeaderSegments(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("[")) return null;
  const isArray = trimmed.startsWith("[[");
  let i = isArray ? 2 : 1;
  const close = isArray ? "]]" : "]";
  const segs = [];
  let cur = "";
  let inQuote = null;
  let wasQuoted = false;
  let closedQuote = false;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (inQuote) {
      if (inQuote === '"' && ch === "\\") {
        if (i + 1 >= trimmed.length) return null;
        cur += trimmed[i + 1];
        i += 2;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        closedQuote = true;
      } else {
        cur += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (closedQuote || cur.trim()) return null;
      cur = "";
      inQuote = ch;
      wasQuoted = true;
      i += 1;
      continue;
    }
    if (ch === ".") {
      const seg = wasQuoted ? cur : cur.trim();
      if (!seg && !wasQuoted) return null;
      segs.push(seg);
      cur = "";
      wasQuoted = false;
      closedQuote = false;
      i += 1;
      continue;
    }
    if (trimmed.startsWith(close, i)) {
      const rest = trimmed.slice(i + close.length);
      if (!/^\s*(?:#.*)?$/.test(rest)) return null;
      const seg = wasQuoted ? cur : cur.trim();
      if (!seg && !wasQuoted) return null;
      segs.push(seg);
      return segs;
    }
    if (closedQuote) {
      if (!/\s/.test(ch)) return null;
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  return null;
}

function stripCogninodeToml(raw) {
  let out = raw.replace(/\n?# BEGIN COGNI CODEX MCP[\s\S]*?# END COGNI CODEX MCP\n?/g, "\n");
  out = out.replace(/^# (?:BEGIN|END) COGNI CODEX MCP\s*$/gm, "");
  // Remove any pre-existing unmarked [mcp_servers.cogni-node] (and subtables) to prevent duplicate TOML headers.
  // Quote-aware parsing preserves [[array.table]] headers, trailing comments, and keys like "cogni-node.extra".
  const lines = out.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const segs = parseTomlHeaderSegments(line);
    if (segs) {
      skipping = segs.length >= 2 && segs[0] === "mcp_servers" && segs[1] === "cogni-node";
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

// Antigravity: mcpServers["cogni-node"] = { command: "node", args: [bridgePath] }
const agy = readJsonObject(agyConfigPath);
const agyServers =
  agy.mcpServers && typeof agy.mcpServers === "object" && !Array.isArray(agy.mcpServers)
    ? agy.mcpServers
    : {};
agyServers["cogni-node"] = { command: "node", args: [bridgePath] };
agy.mcpServers = agyServers;
writeFileAtomic(agyConfigPath, `${JSON.stringify(agy, null, 2)}\n`, existingMode(agyConfigPath));

// Claude Code: mcpServers["cogni-node"] = { type: "stdio", command: "node", args: [bridgePath] }
const claude = readJsonObject(claudeConfigPath);
const claudeServers =
  claude.mcpServers && typeof claude.mcpServers === "object" && !Array.isArray(claude.mcpServers)
    ? claude.mcpServers
    : {};
claudeServers["cogni-node"] = { type: "stdio", command: "node", args: [bridgePath] };
claude.mcpServers = claudeServers;
writeFileAtomic(
  claudeConfigPath,
  `${JSON.stringify(claude, null, 2)}\n`,
  existingMode(claudeConfigPath)
);

// Codex: marked block # BEGIN COGNI CODEX MCP ... # END COGNI CODEX MCP
const existingToml = fs.existsSync(codexConfigPath) ? fs.readFileSync(codexConfigPath, "utf8") : "";
const cleanedToml = stripCogninodeToml(existingToml);
const escapedPath = bridgePath.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
const block = `# BEGIN COGNI CODEX MCP\n[mcp_servers.cogni-node]\ncommand = "node"\nargs = ["${escapedPath}"]\n# END COGNI CODEX MCP\n`;
const nextToml = cleanedToml ? `${cleanedToml}\n\n${block}` : block;
writeFileAtomic(codexConfigPath, nextToml, existingMode(codexConfigPath));
NODE

# 3. Clean stale plugin cache / workspace plugin config if present
if [[ -d "$AGY_STALE_PLUGIN_CACHE" ]]; then
  rm -rf "$AGY_STALE_PLUGIN_CACHE"
fi

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
STALE_WS_PLUGIN="$REPO_ROOT/.agents/plugins/cogni-node/mcp_config.json"
if [[ -f "$STALE_WS_PLUGIN" ]]; then
  rm -f "$STALE_WS_PLUGIN"
fi

# 4. Best-effort metadata cache warm (non-fatal if offline or hub down)
node "$BRIDGE_PATH" --warm || true

cat <<EOF
Installed Cogni universal MCP bridge:
  $BRIDGE_PATH
Reconciled cogni-node across:
  Antigravity: $AGY_CONFIG
  Codex:       $CODEX_CONFIG
  Claude Code: $CLAUDE_CONFIG
EOF
