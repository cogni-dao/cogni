// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO
/**
 * Module: `@tests/ci-invariants/disk-headroom-hygiene`
 * Purpose: Verify Step 2.5 swap-guarded disk cleanup, backup.sh headroom pruning defaults, and five-key DB_BACKUP_* wiring across deploy-infra.sh, Compose, and AGENTS.md.
 * Scope: Executes extracted Step 2.5 bash and sourced backup.sh prune_old_backups under bash -euo pipefail with local temp fixtures and stubs; static YAML/script assertions. Does not access Docker, k3s, or network.
 * Invariants:
 *   - Step 2.5 checks /proc/meminfo (via DEPLOY_MEMINFO_PATH) and skips Docker and k3s pruning when SwapUsed > 512 MiB.
 *   - Step 2.5 bounds k3s crictl rmi --prune with timeout 120, logs warnings without set -e abort, preserves < 5 GB fail-loud exit 1, and skips under K8S_SECRETS_ONLY=true.
 *   - backup.sh and Compose files default DB_BACKUP_MIN_FREE_MB=26000, DB_BACKUP_RETENTION_DAYS=5, DB_BACKUP_MIN_KEEP=2, and deploy-infra.sh forwards all five DB_BACKUP_* keys without a :-14 override.
 * Side-effects: IO (temp directories and stub scripts cleaned up after each test).
 * Links: bug.5691, https://cognidao.org/knowledge/disk-gate-before-pulls, scripts/ci/deploy-infra.sh, infra/compose/runtime/db-backup/backup.sh
 * @internal
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import yaml from "yaml";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DEPLOY_INFRA_PATH = path.join(REPO_ROOT, "scripts/ci/deploy-infra.sh");
const BACKUP_SCRIPT_PATH = path.join(
  REPO_ROOT,
  "infra/compose/runtime/db-backup/backup.sh"
);
const RUNTIME_COMPOSE_PATH = path.join(
  REPO_ROOT,
  "infra/compose/runtime/docker-compose.yml"
);
const DEV_COMPOSE_PATH = path.join(
  REPO_ROOT,
  "infra/compose/runtime/docker-compose.dev.yml"
);
const RUNTIME_AGENTS_PATH = path.join(
  REPO_ROOT,
  "infra/compose/runtime/AGENTS.md"
);
const CI_AGENTS_PATH = path.join(REPO_ROOT, "scripts/ci/AGENTS.md");

const DB_BACKUP_KEYS = [
  "DB_BACKUP_INTERVAL_SECONDS",
  "DB_BACKUP_RETENTION_DAYS",
  "DB_BACKUP_MIN_FREE_MB",
  "DB_BACKUP_MIN_KEEP",
  "DB_BACKUP_OBSERVABILITY_GRACE_SECONDS",
] as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

function extractStep25Blocks(scriptText: string): {
  fnDef: string;
  callBlock: string;
} {
  const lines = scriptText.split("\n");
  const fnStart = lines.findIndex((line) =>
    line.startsWith("step25_disk_headroom_gate() {")
  );
  if (fnStart < 0) {
    throw new Error("step25_disk_headroom_gate() not found in deploy-infra.sh");
  }
  let fnEnd = -1;
  for (let i = fnStart + 1; i < lines.length; i += 1) {
    if (lines[i] === "}") {
      fnEnd = i;
      break;
    }
  }
  if (fnEnd < 0) {
    throw new Error("step25_disk_headroom_gate() closing brace not found");
  }

  const markerIdx = lines.findIndex((line) =>
    line.includes("# Step 2.5: Disk cleanup gate")
  );
  if (markerIdx < 0) {
    throw new Error("Step 2.5 marker not found in deploy-infra.sh");
  }
  let callStart = -1;
  let callEnd = -1;
  for (let i = markerIdx + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith("if [[ ")) {
      callStart = i;
    } else if (callStart >= 0 && lines[i] === "fi") {
      callEnd = i;
      break;
    }
  }
  if (callStart < 0 || callEnd < 0) {
    throw new Error("Step 2.5 K8S_SECRETS_ONLY invocation block not found");
  }

  return {
    fnDef: lines.slice(fnStart, fnEnd + 1).join("\n"),
    callBlock: lines.slice(callStart, callEnd + 1).join("\n"),
  };
}

interface Step25RunOptions {
  preAvailGb?: number;
  postAvailGb?: number;
  usedPct?: number;
  meminfoContent?: string;
  missingMeminfo?: boolean;
  unreadableMeminfo?: boolean;
  includeK3s?: boolean;
  k3sExitCode?: number;
  timeoutExitCode?: number;
  k8sSecretsOnly?: string;
}

function runExtractedStep25(options: Step25RunOptions) {
  const workDir = makeTempDir("step25-test-");
  const binDir = path.join(workDir, "bin");
  mkdirSync(binDir, { recursive: true });

  const logFile = path.join(workDir, "commands.log");
  const dfCountFile = path.join(workDir, "df-bg.count");
  writeFileSync(logFile, "", "utf8");
  writeFileSync(dfCountFile, "0", "utf8");

  const preAvailGb = options.preAvailGb ?? 12;
  const postAvailGb = options.postAvailGb ?? preAvailGb;
  const usedPct = options.usedPct ?? 75;

  writeExecutable(
    path.join(binDir, "df"),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'df %s\\n' "$*" >> "${logFile}"
if [[ "\${1:-}" == "-BG" ]]; then
  count="$(cat "${dfCountFile}")"
  count=$((count + 1))
  printf '%s' "$count" > "${dfCountFile}"
  if [ "$count" -eq 1 ]; then
    avail="${preAvailGb}G"
  else
    avail="${postAvailGb}G"
  fi
  printf 'Filesystem 1G-blocks Used Available Use%% Mounted on\\n'
  printf '/dev/vda1 99G 74G %s ${usedPct}%% /\\n' "$avail"
else
  printf 'Filesystem 1K-blocks Used Available Use%% Mounted on\\n'
  printf '/dev/vda1 100000000 75000000 25000000 ${usedPct}%% /\\n'
fi
`
  );

  writeExecutable(
    path.join(binDir, "docker"),
    `#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >> "${logFile}"
exit 0
`
  );

  writeExecutable(
    path.join(binDir, "journalctl"),
    `#!/usr/bin/env bash
printf 'journalctl %s\\n' "$*" >> "${logFile}"
exit 0
`
  );

  if (options.includeK3s ?? true) {
    writeExecutable(
      path.join(binDir, "k3s"),
      `#!/usr/bin/env bash
printf 'k3s %s\\n' "$*" >> "${logFile}"
exit ${options.k3sExitCode ?? 0}
`
    );
  }

  writeExecutable(
    path.join(binDir, "timeout"),
    `#!/usr/bin/env bash
printf 'timeout %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_TIMEOUT_EXIT:-}" ]; then
  exit "$STUB_TIMEOUT_EXIT"
fi
shift
"$@"
`
  );

  let meminfoPath = path.join(workDir, "meminfo");
  if (options.missingMeminfo) {
    meminfoPath = path.join(workDir, "missing-meminfo");
  } else {
    writeFileSync(
      meminfoPath,
      options.meminfoContent ??
        "MemTotal:       16384000 kB\nSwapTotal:       2097152 kB\nSwapFree:        2031616 kB\n",
      "utf8"
    );
    if (options.unreadableMeminfo) {
      chmodSync(meminfoPath, 0o000);
    }
  }

  const scriptText = readFileSync(DEPLOY_INFRA_PATH, "utf8");
  const { fnDef, callBlock } = extractStep25Blocks(scriptText);

  const harness = `
set -euo pipefail
trap 'echo "ERR_TRAP:$LINENO:$BASH_COMMAND" >&2' ERR
log_info() { printf '[INFO] %s\\n' "$1"; }
log_warn() { printf '[WARN] %s\\n' "$1" >&2; }
log_error() { printf '[ERROR] %s\\n' "$1" >&2; }
${fnDef}
${callBlock}
`;

  const result = spawnSync("bash", ["-c", harness], {
    encoding: "utf8",
    env: {
      PATH: `${binDir}:/usr/bin:/bin`,
      DEPLOY_MEMINFO_PATH: meminfoPath,
      ...(options.timeoutExitCode !== undefined
        ? { STUB_TIMEOUT_EXIT: String(options.timeoutExitCode) }
        : {}),
      ...(options.k8sSecretsOnly !== undefined
        ? { K8S_SECRETS_ONLY: options.k8sSecretsOnly }
        : {}),
    },
  });

  const loggedCommands = readFileSync(logFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    loggedCommands,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Step 2.5 disk headroom gate (deploy-infra.sh)", () => {
  it("runs docker, journalctl, and bounded k3s image prune when disk is tight and swap <= 512 MiB", () => {
    const run = runExtractedStep25({
      preAvailGb: 18,
      postAvailGb: 26,
      usedPct: 75,
      meminfoContent:
        "SwapTotal:       2097152 kB\nSwapFree:        2031616 kB\n",
      includeK3s: true,
      k3sExitCode: 0,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.loggedCommands).toContain("docker system prune -af");
    expect(run.loggedCommands).toContain("journalctl --vacuum-time=3d");
    expect(run.loggedCommands).toContain("timeout 120 k3s crictl rmi --prune");
    expect(run.loggedCommands).toContain("k3s crictl rmi --prune");
  });

  it("runs docker and journalctl and skips k3s cleanly when k3s is absent", () => {
    const run = runExtractedStep25({
      preAvailGb: 12,
      postAvailGb: 20,
      usedPct: 75,
      includeK3s: false,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.loggedCommands).toContain("docker system prune -af");
    expect(run.loggedCommands).toContain("journalctl --vacuum-time=3d");
    expect(
      run.loggedCommands.some(
        (cmd) => cmd.startsWith("k3s ") || cmd.startsWith("timeout ")
      )
    ).toBe(false);
  });

  it("logs a warning without crashing under set -euo pipefail when k3s exits 7", () => {
    const run = runExtractedStep25({
      preAvailGb: 6,
      postAvailGb: 8,
      usedPct: 80,
      includeK3s: true,
      k3sExitCode: 7,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.stderr).toContain("k3s crictl rmi --prune exited 7");
    expect(run.loggedCommands.filter((cmd) => cmd === "df -BG /").length).toBe(
      2
    );
  });

  it("logs timeout exit 124 without crashing under set -euo pipefail and passes when >= 5 GB remain", () => {
    const run = runExtractedStep25({
      preAvailGb: 6,
      postAvailGb: 6,
      usedPct: 80,
      includeK3s: true,
      timeoutExitCode: 124,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.stderr).toContain("k3s crictl rmi --prune exited 124");
    expect(run.loggedCommands.filter((cmd) => cmd === "df -BG /").length).toBe(
      2
    );
  });

  it("skips both Docker and k3s image pruning when SwapUsed > 512 MiB while running journalctl and < 5 GB guard", () => {
    const run = runExtractedStep25({
      preAvailGb: 10,
      postAvailGb: 10,
      usedPct: 75,
      // SwapUsed = 2097152 - 524288 = 1572864 kB (1536 MiB > 512 MiB)
      meminfoContent:
        "SwapTotal:       2097152 kB\nSwapFree:         524288 kB\n",
      includeK3s: true,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.stderr).toContain("1536 MiB > 512 MiB");
    expect(run.stderr).toContain("skipping Docker and k3s image pruning");
    expect(run.loggedCommands).not.toContain("docker system prune -af");
    expect(
      run.loggedCommands.some(
        (cmd) => cmd.startsWith("k3s ") || cmd.startsWith("timeout ")
      )
    ).toBe(false);
    expect(run.loggedCommands).toContain("journalctl --vacuum-time=3d");
    expect(run.loggedCommands.filter((cmd) => cmd === "df -BG /").length).toBe(
      2
    );
  });

  it("skips cleanup when disk has sufficient headroom (>= 7 GB and <= 70%)", () => {
    const run = runExtractedStep25({
      preAvailGb: 30,
      usedPct: 50,
      includeK3s: true,
    });

    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("ERR_TRAP");
    expect(run.loggedCommands).toEqual(["df -BG /", "df /"]);
  });

  it("handles SwapTotal=0 kB and missing or unreadable DEPLOY_MEMINFO_PATH safely under set -euo pipefail", () => {
    const zeroSwap = runExtractedStep25({
      preAvailGb: 12,
      postAvailGb: 15,
      usedPct: 75,
      meminfoContent:
        "SwapTotal:             0 kB\nSwapFree:              0 kB\n",
      includeK3s: true,
    });
    expect(zeroSwap.status).toBe(0);
    expect(zeroSwap.stderr).not.toContain("ERR_TRAP");
    expect(zeroSwap.loggedCommands).toContain("docker system prune -af");
    expect(zeroSwap.loggedCommands).toContain("k3s crictl rmi --prune");

    const missingMeminfo = runExtractedStep25({
      preAvailGb: 12,
      postAvailGb: 15,
      usedPct: 75,
      missingMeminfo: true,
      includeK3s: true,
    });
    expect(missingMeminfo.status).toBe(0);
    expect(missingMeminfo.stderr).not.toContain("ERR_TRAP");
    expect(missingMeminfo.loggedCommands).toContain("docker system prune -af");
    expect(missingMeminfo.loggedCommands).toContain("k3s crictl rmi --prune");

    if (process.getuid?.() !== 0) {
      const unreadableMeminfo = runExtractedStep25({
        preAvailGb: 12,
        postAvailGb: 15,
        usedPct: 75,
        unreadableMeminfo: true,
        includeK3s: true,
      });
      expect(unreadableMeminfo.status).toBe(0);
      expect(unreadableMeminfo.stderr).not.toContain("ERR_TRAP");
      expect(unreadableMeminfo.loggedCommands).toContain(
        "docker system prune -af"
      );
      expect(unreadableMeminfo.loggedCommands).toContain(
        "k3s crictl rmi --prune"
      );
    }
  });

  it("exits 1 when free disk stays under 5 GB after cleanup", () => {
    const run = runExtractedStep25({
      preAvailGb: 4,
      postAvailGb: 4,
      usedPct: 95,
      includeK3s: true,
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Insufficient disk after cleanup (4GB free).");
  });

  it("skips Step 2.5 completely with zero tool invocations when K8S_SECRETS_ONLY=true", () => {
    const run = runExtractedStep25({
      preAvailGb: 2,
      postAvailGb: 2,
      usedPct: 98,
      k8sSecretsOnly: "true",
    });

    expect(run.status).toBe(0);
    expect(run.loggedCommands).toEqual([]);
  });
});

describe("backup.sh prune_old_backups behavioral defaults", () => {
  function runBackupPrune(options: {
    dumpDirs: Array<{ name: string; ageDays: number }>;
    freeMbByCount: Record<number, number>;
  }) {
    const workDir = makeTempDir("backup-prune-");
    const binDir = path.join(workDir, "bin");
    const clusterDir = path.join(workDir, "backups", "app");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(clusterDir, { recursive: true });

    const nowMs = Date.now();
    for (const dump of options.dumpDirs) {
      const dirPath = path.join(clusterDir, dump.name);
      mkdirSync(dirPath, { recursive: true });
      writeFileSync(path.join(dirPath, "MANIFEST.sha256"), "ok\n", "utf8");
      const mtime = new Date(nowMs - dump.ageDays * 86_400_000 - 60_000);
      utimesSync(dirPath, mtime, mtime);
    }

    const freeMapCases = Object.entries(options.freeMbByCount)
      .map(([count, mb]) => `  ${count}) free_val=${mb} ;;`)
      .join("\n");

    writeExecutable(
      path.join(binDir, "df"),
      `#!/usr/bin/env bash
set -euo pipefail
target="\${@: -1}"
count="$(find "$target" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d '[:space:]')"
free_val=50000
case "$count" in
${freeMapCases}
esac
printf 'Filesystem 1048576-blocks Used Available Capacity Mounted on\\n'
printf '/dev/vda1 100000 70000 %s 70%% /backups\\n' "$free_val"
`
    );

    const logFile = path.join(workDir, "events.jsonl");
    const bashScript = `
set -euo pipefail
source "${BACKUP_SCRIPT_PATH}"
printf 'DEFAULTS:%s:%s:%s\\n' "$MIN_FREE_MB" "$RETENTION_DAYS" "$MIN_KEEP"
log_event() { log_json "$@"; }
prune_old_backups "${clusterDir}" | tee "${logFile}"
`;

    const result = spawnSync("bash", ["-c", bashScript], {
      encoding: "utf8",
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
      },
    });

    const remainingDirs = existsSync(clusterDir)
      ? readdirSync(clusterDir).sort()
      : [];
    const events = existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .split("\n")
          .filter((line) => line.trim().startsWith("{"))
          .map((line) => JSON.parse(line) as { event: string; path: string })
      : [];

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      remainingDirs,
      events,
    };
  }

  it("defaults to MIN_FREE_MB=26000, RETENTION_DAYS=5, MIN_KEEP=2 and prunes >5d + oldest-first until >= 26000 MB", () => {
    const run = runBackupPrune({
      dumpDirs: [
        { name: "20261209T000000Z-1", ageDays: 7 },
        { name: "20261210T000000Z-2", ageDays: 6 },
        { name: "20261212T000000Z-3", ageDays: 4 },
        { name: "20261213T000000Z-4", ageDays: 3 },
        { name: "20261214T000000Z-5", ageDays: 2 },
        { name: "20261215T000000Z-6", ageDays: 1 },
      ],
      // After age-prune removes 7d & 6d dumps, 4 dirs remain at 24500 MB (< 26000);
      // pruning oldest (-3) lifts free space to 26000 MB and stops with 3 recent dumps intact.
      freeMbByCount: {
        4: 24500,
        3: 26000,
      },
    });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("DEFAULTS:26000:5:2");
    expect(run.remainingDirs).toEqual([
      "20261213T000000Z-4",
      "20261214T000000Z-5",
      "20261215T000000Z-6",
    ]);
    expect(
      run.events.some(
        (ev) =>
          ev.event === "db_backup.headroom_prune" &&
          ev.path.endsWith("/20261212T000000Z-3")
      )
    ).toBe(true);
    expect(
      run.events.some((ev) => ev.event === "db_backup.headroom_floor")
    ).toBe(false);
  });

  it("prunes when free space is 25999 MB and halts at MIN_KEEP=2 floor", () => {
    const run = runBackupPrune({
      dumpDirs: [
        { name: "20261213T000000Z-4", ageDays: 3 },
        { name: "20261214T000000Z-5", ageDays: 2 },
        { name: "20261215T000000Z-6", ageDays: 1 },
      ],
      freeMbByCount: {
        3: 25999,
        2: 10000,
      },
    });

    expect(run.status).toBe(0);
    expect(run.remainingDirs).toEqual([
      "20261214T000000Z-5",
      "20261215T000000Z-6",
    ]);
    expect(
      run.events.some(
        (ev) =>
          ev.event === "db_backup.headroom_prune" &&
          ev.path.endsWith("/20261213T000000Z-4")
      )
    ).toBe(true);
    expect(
      run.events.some((ev) => ev.event === "db_backup.headroom_floor")
    ).toBe(true);
  });
});

describe("DB_BACKUP_* single-writer wiring across deploy-infra, Compose, and AGENTS.md", () => {
  it("forwards all five DB_BACKUP_* keys via REMOTE_ENV_VARS and append_env_if_set without hardcoded defaults", () => {
    const deployInfra = readFileSync(DEPLOY_INFRA_PATH, "utf8");
    const remoteVarsMatch = deployInfra.match(
      /REMOTE_ENV_VARS=\(([\s\S]*?)\n\)/
    );
    expect(remoteVarsMatch).not.toBeNull();
    const remoteVarsBlock = remoteVarsMatch?.[1] ?? "";

    for (const key of DB_BACKUP_KEYS) {
      expect(remoteVarsBlock).toContain(key);
      expect(deployInfra).toContain(
        `append_env_if_set "$RUNTIME_ENV" ${key} "\${${key}:-}"`
      );
    }

    expect(deployInfra).not.toContain(
      'DB_BACKUP_RETENTION_DAYS "${DB_BACKUP_RETENTION_DAYS:-14}"'
    );
    expect(deployInfra).not.toContain(
      "printf '%s=%s\\n' DB_BACKUP_INTERVAL_SECONDS \"${DB_BACKUP_INTERVAL_SECONDS:-86400}\""
    );
    expect(deployInfra).not.toContain(
      "printf '%s=%s\\n' DB_BACKUP_OBSERVABILITY_GRACE_SECONDS \"${DB_BACKUP_OBSERVABILITY_GRACE_SECONDS:-90}\""
    );
    expect(deployInfra).toContain(
      'BACKUP_INTERVAL_SECONDS="${DB_BACKUP_INTERVAL_SECONDS:-86400}"'
    );
  });

  it("aligns docker-compose.yml and docker-compose.dev.yml db-backup defaults on 26000 / 5 / 2 / 86400 / 90", () => {
    for (const composePath of [RUNTIME_COMPOSE_PATH, DEV_COMPOSE_PATH]) {
      const parsed = yaml.parse(readFileSync(composePath, "utf8")) as {
        services: {
          "db-backup": {
            environment: Record<string, string> | string[];
          };
        };
      };
      const env = parsed.services["db-backup"].environment;
      expect(Array.isArray(env)).toBe(false);
      const envMap = env as Record<string, string>;
      expect(envMap.DB_BACKUP_INTERVAL_SECONDS).toBe(
        "${DB_BACKUP_INTERVAL_SECONDS:-86400}"
      );
      expect(envMap.DB_BACKUP_RETENTION_DAYS).toBe(
        "${DB_BACKUP_RETENTION_DAYS:-5}"
      );
      expect(envMap.DB_BACKUP_MIN_FREE_MB).toBe(
        "${DB_BACKUP_MIN_FREE_MB:-26000}"
      );
      expect(envMap.DB_BACKUP_MIN_KEEP).toBe("${DB_BACKUP_MIN_KEEP:-2}");
      expect(envMap.DB_BACKUP_OBSERVABILITY_GRACE_SECONDS).toBe(
        "${DB_BACKUP_OBSERVABILITY_GRACE_SECONDS:-90}"
      );
    }
  });

  it("documents all five DB_BACKUP_* keys in runtime and CI AGENTS.md within 150 lines", () => {
    for (const agentsPath of [RUNTIME_AGENTS_PATH, CI_AGENTS_PATH]) {
      const content = readFileSync(agentsPath, "utf8");
      const lines = content.split("\n");
      expect(lines.length).toBeLessThanOrEqual(150);
      for (const key of DB_BACKUP_KEYS) {
        expect(content).toContain(`\`${key}\``);
      }
    }
  });
});
