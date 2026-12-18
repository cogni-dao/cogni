// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO
/**
 * Module: `@scripts/lib/print-pod-keys`
 * Purpose: Emit the secret KEY NAMES that fan out to a node's pod, derived ONLY from the secrets catalog (spec.secrets-management Invariant 14 CATALOG_IS_THE_ONE_READER) — the single reader the bash provisioning side consumes for node-bucket key names (the former hand-kept list is retired; task.5540).
 * Scope: Pure read + filter over the loaded catalog routing. Prints to stdout; does NOT shell out, write files, or touch OpenBao/git state.
 * Invariants: pod-consumed iff `pod ∈ consumedBy`, else an A1/A2 entry with an OpenBao pod path.
 * Side-effects: IO (stdout write; reads catalog YAML transitively via loadSecretsCatalog)
 * Links: https://cognidao.org/knowledge/secrets-management, https://node-template.cognidao.org/knowledge/secrets-routing-tiers
 *
 * A key is pod-consumed iff `pod ∈ consumedBy` (explicit), else an A1/A2 entry
 * that resolves to an OpenBao pod path. Per-node membership gating stays in bash
 * (`_node_gets_key`); this emitter produces the node-agnostic universe.
 * Usage: `tsx scripts/lib/print-pod-keys.ts [--repo-root <dir>]` → one key/line.
 *
 * `--node-bucket --node <target>` (task.5540) prints the names the materializer,
 * the provision seed and the `.env` reconcile write into ONE node's bucket: the
 * operator catalog plus that node's own catalog (`onlyNode`), then the typed
 * NODE_COMPOSED_KEYS residue (password inputs before their DSNs). Rule: include
 * when `consumedBy` holds `pod`; when `consumedBy` is undeclared include only an
 * A1/A2 pathed key that is not `source: human` (fail-closed: a human key reaches
 * a bucket only by an explicit `consumedBy: [pod]`). Platform-service keys and
 * `syncTo: litellm-virtual-key` keys are owned by other loops and are excluded.
 */
import {
  loadSecretsCatalog,
  NODE_COMPOSED_KEYS,
  openBaoPathFor,
  PLATFORM_SERVICES,
  type SecretRouting,
} from "./secrets-catalog-loader";

function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : undefined;
}

function repoRootFromArgv(argv: string[]): string {
  const i = argv.indexOf("--repo-root");
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  return process.cwd();
}

/**
 * Is this key consumed by node-app pods? Explicit `consumedBy` wins (the
 * authoritative axis — a B-tier key the pod also reads, e.g. OPENROUTER_API_KEY,
 * declares `consumedBy: [compose, pod]`). Absent → default from tier+path: an
 * A1/A2 entry that resolves to an OpenBao pod path is pod-consumed; everything
 * else (B/D/E/G with no path) is not. `node`/`env` are placeholders — path
 * PRESENCE is node-agnostic.
 */
export function isPodConsumed(name: string, r: SecretRouting): boolean {
  if (r.consumedBy !== undefined) return r.consumedBy.includes("pod");
  if (r.tier !== "A1" && r.tier !== "A2") return false;
  return openBaoPathFor(r, name, "__probe__", "__probe__") !== null;
}

export function podKeyUniverse(repoRoot: string): string[] {
  const { routing } = loadSecretsCatalog({ repoRoot });
  return Object.entries(routing)
    .filter(([name, r]) => isPodConsumed(name, r))
    .map(([name]) => name)
    .sort();
}

/** Key names written into one node's OpenBao bucket (catalog-derived + composed residue). */
export function nodeBucketKeys(repoRoot: string, node: string): string[] {
  const { secrets, routing } = loadSecretsCatalog({
    repoRoot,
    onlyNode: node,
  });
  if (secrets.length === 0)
    throw new Error("operator catalog parsed but holds zero secrets");
  const meta = new Map(secrets.map((s) => [s.name, s]));
  const derived = Object.entries(routing)
    .filter(([name, r]) => {
      if (r.service !== undefined && PLATFORM_SERVICES.has(r.service))
        return false;
      const s = meta.get(name);
      if (s?.syncTo === "litellm-virtual-key") return false;
      if (r.consumedBy !== undefined) return r.consumedBy.includes("pod");
      if (s?.source === "human") return false;
      return isPodConsumed(name, r);
    })
    .map(([name]) => name)
    .sort();
  const composed = new Set<string>(NODE_COMPOSED_KEYS);
  return [...derived.filter((k) => !composed.has(k)), ...NODE_COMPOSED_KEYS];
}

function main(): void {
  const argv = process.argv.slice(2);
  const repoRoot = repoRootFromArgv(argv);
  if (argv.includes("--node-bucket")) {
    const node = argValue(argv, "--node");
    if (!node) {
      process.stderr.write("--node-bucket requires --node <target>\n");
      process.exit(2);
    }
    // Fail closed: any load error exits nonzero with NO stdout, never a partial list.
    let keys: string[];
    try {
      keys = nodeBucketKeys(repoRoot, node);
    } catch (e) {
      process.stderr.write(`print-pod-keys: ${(e as Error).message}\n`);
      process.exit(1);
    }
    for (const k of keys) process.stdout.write(`${k}\n`);
    return;
  }
  for (const k of podKeyUniverse(repoRoot)) process.stdout.write(`${k}\n`);
}

// Run only when invoked directly (allows import in unit tests).
if (process.argv[1]?.endsWith("print-pod-keys.ts")) {
  main();
}
