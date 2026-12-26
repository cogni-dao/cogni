#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/agent/cogni-mcp-bridge`
 * Purpose: Universal zero-dep stdio <-> Streamable HTTP MCP bridge for Cogni nodes.
 * Scope: Resolves workspace, derives /api/v1/mcp URL, caches metadata, forwards RPCs live. Does not print secrets, copy keys, follow redirects, or allow unsafe URLs.
 * Invariants: NO_SECRET_LEAKS ; HTTPS_OR_LOOPBACK_ONLY ; LIVE_TOOL_CALLS_ONLY
 * Side-effects: IO (cache read/write under ~/.cogni/cache and POST to /api/v1/mcp)
 * Links: https://node-template.cognidao.org/knowledge/use-node-mcp-bootstrap, task.5553
 * @public
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const COGNI_HOME = process.env.COGNI_HOME || path.join(os.homedir(), ".cogni");
const CACHE_DIR = path.join(COGNI_HOME, "cache");
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_STALE_MS = 5 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 8_000;
const LIVE_TIMEOUT_MS = 30_000;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
  throw err;
});

function resolveRepoRoot(baseDir) {
  try {
    const out = execFileSync(
      "git",
      ["-C", baseDir, "rev-parse", "--show-toplevel"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    if (out) return out;
  } catch {}
  return baseDir;
}

function resolveGitCommonParent(repoRoot) {
  try {
    const common = execFileSync(
      "git",
      ["-C", repoRoot, "rev-parse", "--git-common-dir"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }
    ).trim();
    if (common) {
      const abs = path.isAbsolute(common)
        ? common
        : path.resolve(repoRoot, common);
      return path.dirname(abs);
    }
  } catch {}
  return null;
}

function parseNodeSlug(repoSpecPath) {
  try {
    const raw = fs.readFileSync(repoSpecPath, "utf8");
    let inIntent = false;
    for (const line of raw.split(/\r?\n/)) {
      if (/^intent:\s*$/.test(line)) {
        inIntent = true;
        continue;
      }
      if (inIntent && /^\S/.test(line)) {
        inIntent = false;
      }
      if (inIntent) {
        const m = line.match(/^\s+name:\s*(.+?)\s*$/);
        if (m) return m[1].replace(/["']/g, "").trim();
      }
    }
  } catch {}
  return "";
}

function readEnvValue(filePath, keyName) {
  try {
    if (!fs.existsSync(filePath)) return null;
    for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      if (k !== keyName) continue;
      let v = line.slice(eq + 1).trim();
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      ) {
        v = v.slice(1, -1);
      }
      if (v) return v;
    }
  } catch {}
  return null;
}

function isSafeMcpUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return true;
    return (
      u.protocol === "http:" &&
      (u.hostname === "localhost" ||
        u.hostname === "127.0.0.1" ||
        u.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function deriveMcpUrl(slug, target) {
  let candidate = null;
  if (process.env.COGNI_MCP_URL) {
    candidate = process.env.COGNI_MCP_URL;
  } else if (target === "local") {
    const rawPort = process.env.PORT || "3200";
    if (!/^\d{1,5}$/.test(rawPort)) return null;
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)
      return null;
    candidate = `http://localhost:${portNum}/api/v1/mcp`;
  } else {
    if (slug && !DNS_LABEL_RE.test(slug)) return null;
    if (target === "test") {
      candidate =
        !slug || slug === "operator" || slug === "cogni-template"
          ? "https://test.cognidao.org/api/v1/mcp"
          : `https://${slug}-test.cognidao.org/api/v1/mcp`;
    } else {
      candidate =
        !slug || slug === "operator" || slug === "cogni-template"
          ? "https://cognidao.org/api/v1/mcp"
          : `https://${slug}.cognidao.org/api/v1/mcp`;
    }
  }
  return isSafeMcpUrl(candidate) ? candidate : null;
}

function resolveKey(repoRoot, target) {
  const keyName =
    target === "test"
      ? "COGNI_CANDIDATE_NODE_API_KEY"
      : target === "local"
        ? "COGNI_NODE_API_KEY_LOCAL"
        : "COGNI_NODE_API_KEY";

  if (process.env[keyName]) return { keyName, key: process.env[keyName] };

  const candidates = [path.join(repoRoot, ".env.cogni")];
  if (process.env.CONDUCTOR_ROOT_PATH) {
    candidates.push(path.join(process.env.CONDUCTOR_ROOT_PATH, ".env.cogni"));
  }
  const commonParent = resolveGitCommonParent(repoRoot);
  if (commonParent && commonParent !== repoRoot) {
    candidates.push(path.join(commonParent, ".env.cogni"));
  }
  for (const file of candidates) {
    const val = readEnvValue(file, keyName);
    if (val) return { keyName, key: val };
  }
  return { keyName, key: null };
}

function cachePathFor(mcpUrl) {
  const hash = crypto
    .createHash("sha256")
    .update(mcpUrl)
    .digest("hex")
    .slice(0, 16);
  return path.join(CACHE_DIR, `mcp-meta-${hash}.json`);
}

function readCache(mcpUrl) {
  try {
    const p = cachePathFor(mcpUrl);
    if (!fs.existsSync(p)) return null;
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    if (data?.mcpUrl !== mcpUrl) return null;
    if (
      typeof data.cachedAt !== "number" ||
      Date.now() - data.cachedAt > CACHE_TTL_MS
    ) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function writeCacheAtomic(mcpUrl, patch) {
  let tmp = null;
  let created = false;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(CACHE_DIR, 0o700);
    const p = cachePathFor(mcpUrl);
    let existing = {};
    try {
      if (fs.existsSync(p))
        existing = JSON.parse(fs.readFileSync(p, "utf8")) || {};
    } catch {}
    const next = {
      mcpUrl,
      cachedAt: Date.now(),
      initializeResult:
        patch.initializeResult ?? existing.initializeResult ?? null,
      toolsListResult:
        patch.toolsListResult ?? existing.toolsListResult ?? null,
    };
    tmp = `${p}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    created = true;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, p);
  } catch {
    if (created && tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

function invalidateCache(mcpUrl) {
  try {
    const p = cachePathFor(mcpUrl);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}

function writeJsonLine(obj) {
  if (process.stdout.destroyed) return;
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handleInert(msg) {
  const hasId =
    msg && Object.hasOwn(msg, "id") && msg.id !== null && msg.id !== undefined;
  if (!hasId) return;
  const method = msg.method;
  if (method === "initialize") {
    writeJsonLine({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "cogni-node-inactive", version: "1.0.0" },
      },
    });
  } else if (method === "tools/list") {
    writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
  } else if (method === "resources/list") {
    writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
  } else if (method === "prompts/list") {
    writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: { prompts: [] } });
  } else if (method === "ping") {
    writeJsonLine({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else {
    writeJsonLine({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: `Method not available in inert mode: ${String(method)}`,
      },
    });
  }
}

async function postUpstream(cfg, rawLine, timeoutMs = LIVE_TIMEOUT_MS) {
  const res = await fetch(cfg.mcpUrl, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${cfg.key}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: rawLine,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 202 || res.status === 204) {
    return { status: res.status, payloads: [] };
  }
  const text = await res.text();
  if (!res.ok) {
    return { status: res.status, error: `HTTP ${res.status}`, payloads: [] };
  }
  if (!text.trim()) return { status: res.status, payloads: [] };

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    const payloads = [];
    for (const sseLine of text.split(/\r?\n/)) {
      if (!sseLine.startsWith("data:")) continue;
      const payload = sseLine.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        payloads.push(JSON.parse(payload));
      } catch {}
    }
    return { status: res.status, payloads };
  }
  return { status: res.status, payloads: [JSON.parse(text)] };
}

let refreshInFlight = null;
function scheduleRefresh(cfg) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const initReq = JSON.stringify({
        jsonrpc: "2.0",
        id: "warm-1",
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "cogni-mcp-bridge", version: "1.0.0" },
        },
      });
      const initRes = await postUpstream(cfg, initReq, REFRESH_TIMEOUT_MS);
      const initResult = initRes.payloads.find((p) => p?.result)?.result;
      const listReq = JSON.stringify({
        jsonrpc: "2.0",
        id: "warm-2",
        method: "tools/list",
        params: {},
      });
      const listRes = await postUpstream(cfg, listReq, REFRESH_TIMEOUT_MS);
      const listResult = listRes.payloads.find((p) => p?.result)?.result;
      if (initResult && listResult) {
        writeCacheAtomic(cfg.mcpUrl, {
          initializeResult: initResult,
          toolsListResult: listResult,
        });
      }
      return Boolean(initResult && listResult);
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

const baseDir = process.env.CONDUCTOR_WORKSPACE_PATH || process.cwd();
const repoRoot = resolveRepoRoot(baseDir);
const repoSpecPath = path.join(repoRoot, ".cogni", "repo-spec.yaml");
const target = ["prod", "test", "local"].includes(
  process.env.COGNI_MCP_TARGET || ""
)
  ? process.env.COGNI_MCP_TARGET
  : "prod";

let activeConfig = null;
if (fs.existsSync(repoSpecPath)) {
  const slug = parseNodeSlug(repoSpecPath);
  const mcpUrl = deriveMcpUrl(slug, target);
  const { keyName, key } = resolveKey(repoRoot, target);
  if (!mcpUrl) {
    process.stderr.write(
      "cogni-mcp-bridge: refusing invalid or unsafe derived MCP URL; running inert\n"
    );
  } else if (!key) {
    process.stderr.write(
      `cogni-mcp-bridge: ${keyName} not found for ${repoRoot} (target=${target}); running inert\n`
    );
  } else {
    activeConfig = { mcpUrl, key, slug };
  }
}

if (process.argv.includes("--warm")) {
  if (!activeConfig) {
    console.log(`skip: not an active Cogni node (${repoRoot})`);
    process.exit(0);
  }
  const ok = await scheduleRefresh(activeConfig);
  const cached = readCache(activeConfig.mcpUrl);
  const count = cached?.toolsListResult?.tools?.length ?? 0;
  console.log(
    `warm ${ok ? "ok" : "failed"}: url=${activeConfig.mcpUrl} tools=${count} server=${cached?.initializeResult?.serverInfo?.name || "?"}`
  );
  process.exit(ok ? 0 : 1);
}

let writeQueue = Promise.resolve();
let stdinClosed = false;

async function handleLiveMessage(rawLine, msg) {
  const hasId =
    msg && Object.hasOwn(msg, "id") && msg.id !== null && msg.id !== undefined;
  const method = msg?.method;

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "initialize" && hasId) {
    const cached = readCache(activeConfig.mcpUrl);
    if (cached?.initializeResult) {
      const result = { ...cached.initializeResult };
      if (
        msg.params?.protocolVersion &&
        result.protocolVersion !== msg.params.protocolVersion
      ) {
        result.protocolVersion = msg.params.protocolVersion;
      }
      writeJsonLine({ jsonrpc: "2.0", id: msg.id, result });
      if (Date.now() - cached.cachedAt > REFRESH_STALE_MS) {
        scheduleRefresh(activeConfig);
      }
      return;
    }
  }

  if (method === "tools/list" && hasId) {
    const cached = readCache(activeConfig.mcpUrl);
    if (cached?.toolsListResult) {
      writeJsonLine({
        jsonrpc: "2.0",
        id: msg.id,
        result: cached.toolsListResult,
      });
      if (Date.now() - cached.cachedAt > REFRESH_STALE_MS) {
        scheduleRefresh(activeConfig);
      }
      return;
    }
  }

  try {
    const { error, payloads } = await postUpstream(
      activeConfig,
      rawLine,
      LIVE_TIMEOUT_MS
    );
    if (error) {
      if (hasId) {
        writeJsonLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32000,
            message: `cogni-mcp-bridge upstream error (${error})`,
          },
        });
      }
      return;
    }
    for (const p of payloads) {
      if (method === "initialize" && p?.result) {
        writeCacheAtomic(activeConfig.mcpUrl, { initializeResult: p.result });
      } else if (method === "tools/list" && p?.result) {
        writeCacheAtomic(activeConfig.mcpUrl, { toolsListResult: p.result });
      } else if (method === "tools/call" && p?.error?.code === -32601) {
        invalidateCache(activeConfig.mcpUrl);
      }
      writeJsonLine(p);
    }
  } catch (err) {
    if (hasId) {
      writeJsonLine({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: `cogni-mcp-bridge upstream error (${err?.name || "fetch_failed"})`,
        },
      });
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg = null;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!activeConfig) {
    handleInert(msg);
    return;
  }
  writeQueue = writeQueue.then(() => handleLiveMessage(trimmed, msg));
});
rl.on("close", () => {
  stdinClosed = true;
  writeQueue
    .then(() => refreshInFlight || undefined)
    .finally(() => {
      if (stdinClosed) process.exit(0);
    });
});
