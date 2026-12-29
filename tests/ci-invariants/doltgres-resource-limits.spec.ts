// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/doltgres-resource-limits`
 * Purpose: Keep shared Doltgres memory, swap, GOMEMLIMIT, and CPU caps declared, bounded, and fail-closed across every environment.
 * Scope: Reads doltgres-limits.yaml, docker-compose.yml, and deploy-infra.sh; replays resolve_doltgres_limits in bash. Does not touch Docker or live VMs.
 * Invariants: mem_limit <= 4 GiB; memswap_limit == mem_limit; GOMEMLIMIT 65%-85%; fail-closed resolver.
 * Side-effects: IO (reads repo files, writes temp YAML fixtures in os.tmpdir, executes bash)
 * Links: bug.5702, https://cognidao.org/knowledge/env-vm-memory-budget, https://cognidao.org/knowledge/database-expert
 * @internal
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";

const root = path.resolve(__dirname, "../..");
const LIMITS_PATH = path.join(
  root,
  "infra/compose/runtime/configs/doltgres-limits.yaml"
);
const COMPOSE_PATH = path.join(
  root,
  "infra/compose/runtime/docker-compose.yml"
);
const DEPLOY_INFRA_PATH = path.join(root, "scripts/ci/deploy-infra.sh");

const ENVS = ["candidate-a", "preview", "production"] as const;
const MAX_CPUS: Record<(typeof ENVS)[number], number> = {
  "candidate-a": 2.5,
  preview: 4.0,
  production: 2.5,
};

interface DoltgresEnvLimits {
  mem_limit: string;
  memswap_limit: string;
  gomemlimit: string;
  cpus: string;
}

const limitsConfig = yaml.parse(readFileSync(LIMITS_PATH, "utf8")) as {
  env_limits: Record<string, DoltgresEnvLimits>;
};
const compose = yaml.parse(readFileSync(COMPOSE_PATH, "utf8")) as {
  services: {
    doltgres: {
      mem_limit?: string;
      memswap_limit?: string;
      cpus?: string;
      shm_size?: string;
      restart?: string;
      labels?: string[];
      environment?: Record<string, string>;
    };
  };
};
const deployInfra = readFileSync(DEPLOY_INFRA_PATH, "utf8");

function toMiB(raw: string, pattern: RegExp): number {
  const m = raw.match(pattern);
  if (!m) throw new Error(`unexpected memory format: ${raw}`);
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  return unit === "g" || unit === "gib" ? val * 1024 : val;
}

function extractResolver(): string {
  const lines = deployInfra.split("\n");
  const out: string[] = [];
  let capturing = false;
  for (const line of lines) {
    if (/^resolve_doltgres_limits\(\) \{/.test(line)) capturing = true;
    if (capturing) {
      out.push(line);
      if (line === "}") break;
    }
  }
  if (out.length === 0) {
    throw new Error("resolve_doltgres_limits() not found in deploy-infra.sh");
  }
  return out.join("\n");
}

function runResolver(envName: string, cfgPath: string) {
  const script = `
set -euo pipefail
log_error() { printf '%s\\n' "$*" >&2; }
${extractResolver()}
resolve_doltgres_limits "$1" "$2"
printf '%s|%s|%s|%s\\n' "$DOLTGRES_MEM_LIMIT" "$DOLTGRES_MEMSWAP_LIMIT" "$DOLTGRES_GOMEMLIMIT" "$DOLTGRES_CPUS"
`;
  return spawnSync("bash", ["-c", script, "_", envName, cfgPath], {
    encoding: "utf8",
  });
}

describe("compose/doltgres resource limits (bug.5702)", () => {
  it.each(
    ENVS
  )("%s declares bounded 0-swap caps with ~75%% GOMEMLIMIT", (env) => {
    const entry = limitsConfig.env_limits[env];
    expect(entry, `${env} entry`).toBeDefined();
    const memMiB = toMiB(entry.mem_limit, /^([1-9][0-9]*)([mMgG])$/);
    const swapMiB = toMiB(entry.memswap_limit, /^([1-9][0-9]*)([mMgG])$/);
    const gomemMiB = toMiB(entry.gomemlimit, /^([1-9][0-9]*)(MiB|GiB)$/);
    const cpus = Number(entry.cpus);

    expect(memMiB).toBeGreaterThan(0);
    expect(memMiB).toBeLessThanOrEqual(4096);
    expect(swapMiB).toBe(memMiB);
    expect(gomemMiB).toBeLessThan(memMiB);
    expect(gomemMiB / memMiB).toBeGreaterThanOrEqual(0.65);
    expect(gomemMiB / memMiB).toBeLessThanOrEqual(0.85);
    expect(typeof entry.cpus).toBe("string");
    expect(Number.isFinite(cpus) && cpus > 0).toBe(true);
    expect(cpus).toBeLessThanOrEqual(MAX_CPUS[env]);
  });

  it("docker-compose.yml defaults match candidate-a and preserve stateful guardrails", () => {
    const dg = compose.services.doltgres;
    expect(dg.mem_limit).toBe("${DOLTGRES_MEM_LIMIT:-3g}");
    expect(dg.memswap_limit).toBe("${DOLTGRES_MEMSWAP_LIMIT:-3g}");
    expect(dg.cpus).toBe("${DOLTGRES_CPUS:-2.0}");
    expect(dg.environment?.GOMEMLIMIT).toBe("${DOLTGRES_GOMEMLIMIT:-2304MiB}");
    expect(dg.shm_size).toBe("1gb");
    expect(dg.restart).toBe("unless-stopped");
    expect(dg.labels).toContain("autoheal=false");
  });

  it("deploy-infra.sh wires all 4 keys and logs only non-secret container limits", () => {
    const keys = [
      "DOLTGRES_MEM_LIMIT",
      "DOLTGRES_MEMSWAP_LIMIT",
      "DOLTGRES_GOMEMLIMIT",
      "DOLTGRES_CPUS",
    ];
    for (const key of keys) {
      expect(deployInfra).toContain(`append_env_if_set "$RUNTIME_ENV" ${key} `);
      expect(deployInfra).toMatch(
        new RegExp(`REMOTE_ENV_VARS=\\([\\s\\S]*\\b${key}\\b[\\s\\S]*\\)`)
      );
    }
    expect(deployInfra).toContain(
      "docker inspect --format 'Memory={{.HostConfig.Memory}} MemorySwap={{.HostConfig.MemorySwap}} NanoCpus={{.HostConfig.NanoCpus}}'"
    );
    expect(deployInfra).toContain(
      "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$_dg_cid\" | grep '^GOMEMLIMIT='"
    );
    expect(deployInfra).not.toContain('log_info "$(docker inspect');
  });

  it.each(ENVS)("resolve_doltgres_limits accepts real %s config", (env) => {
    const expected = limitsConfig.env_limits[env];
    const res = runResolver(env, LIMITS_PATH);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe(
      `${expected.mem_limit}|${expected.memswap_limit}|${expected.gomemlimit}|${expected.cpus}`
    );
  });

  it("resolve_doltgres_limits fails closed on invalid or mismatched fixtures", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "dg-limits-"));
    try {
      const write = (name: string, body: string) => {
        const p = path.join(dir, name);
        writeFileSync(p, body, "utf8");
        return p;
      };

      const unknownEnv = runResolver("staging", LIMITS_PATH);
      expect(unknownEnv.status).not.toBe(0);

      const swapMismatch = write(
        "swap.yaml",
        `env_limits:
  candidate-a:
    mem_limit: 3g
    memswap_limit: 4g
    gomemlimit: 2304MiB
    cpus: "2.0"
`
      );
      expect(runResolver("candidate-a", swapMismatch).status).not.toBe(0);
      expect(runResolver("candidate-a", swapMismatch).stderr).toContain(
        "must equal mem_limit"
      );

      const gomemTooHigh = write(
        "gomem.yaml",
        `env_limits:
  candidate-a:
    mem_limit: 2g
    memswap_limit: 2g
    gomemlimit: 2GiB
    cpus: "2.0"
`
      );
      expect(runResolver("candidate-a", gomemTooHigh).status).not.toBe(0);
      expect(runResolver("candidate-a", gomemTooHigh).stderr).toContain(
        "65%-85%"
      );

      const zeroCpus = write(
        "cpus.yaml",
        `env_limits:
  candidate-a:
    mem_limit: 2g
    memswap_limit: 2g
    gomemlimit: 1536MiB
    cpus: "0"
`
      );
      expect(runResolver("candidate-a", zeroCpus).status).not.toBe(0);
      expect(runResolver("candidate-a", zeroCpus).stderr).toContain(
        "invalid doltgres cpus"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
