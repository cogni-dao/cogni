// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/ci-invariants/overlay-behavior-parity`
 * Purpose: Candidate-a control-plane overlays may differ from production's only in identity, because candidate is where production behavior is proven (task.5270).
 * Scope: Static comparison of operator + scheduler-worker overlay sources (fields, JSON6902 ops, strategic-merge patches, local resources); does not render kustomize or reach a cluster.
 * Invariants:
 *   - IDENTITY_ONLY_DELTA: every differing leaf matches the declared identity allowlist.
 *   - NAMED_EXCEPTIONS_ONLY: the one behavior exception is reasoned and must still apply.
 *   - NO_DEAD_ALLOWLIST: every identity pattern matches a current delta.
 * Notes: File parity is not behavior parity: candidate's 3-provider Akash pin validated a
 *   different auction than production's 12 and nothing failed. Identity = namespace/env,
 *   account, domain/URL/host, secret ref, org/repo, deploy ref, artifact pin.
 * Side-effects: IO (reads infra/k8s/overlays/{candidate-a,production}/{operator,scheduler-worker})
 * Links: infra/k8s/overlays/candidate-a/operator/kustomization.yaml,
 *   infra/k8s/overlays/production/operator/kustomization.yaml, task.5270, story.5038
 * @public
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";

const REPO_ROOT = path.resolve(__dirname, "../..");
const OVERLAYS = path.join(REPO_ROOT, "infra/k8s/overlays");

type Leaves = Map<string, string>;

const docs = (text: string): unknown[] =>
  yaml
    .parseAllDocuments(text)
    .map((d) => d.toJSON() as unknown)
    .filter((d) => d !== null && d !== undefined);

/** Arrays of named objects (containers, env, ports) are keyed by name, so order never counts. */
function flatten(value: unknown, prefix: string, out: Leaves): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const named =
        item !== null &&
        typeof item === "object" &&
        typeof (item as { name?: unknown }).name === "string";
      const key = named ? (item as { name: string }).name : String(index);
      flatten(item, `${prefix}[${key}]`, out);
    });
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, `${prefix}.${key}`, out);
    }
    return;
  }
  out.set(prefix, JSON.stringify(value));
}

const objectId = (doc: unknown): string => {
  const o = doc as { kind?: string; metadata?: { name?: string } };
  return `${o.kind ?? "?"}/${o.metadata?.name ?? "?"}`;
};

interface PatchEntry {
  path?: string;
  patch?: string;
  target?: { kind?: string; name?: string };
}

function patchLeaves(entry: PatchEntry, dir: string, out: Leaves): void {
  const body = entry.path
    ? readFileSync(path.join(dir, entry.path), "utf8")
    : (entry.patch ?? "");
  for (const doc of docs(body)) {
    const target = entry.target
      ? `${entry.target.kind ?? "?"}/${entry.target.name ?? "?"}`
      : objectId(doc);
    if (Array.isArray(doc)) {
      // JSON6902: one leaf per (op, path), so an op that moves between envs is a delta.
      for (const op of doc as { op: string; path: string; value?: unknown }[]) {
        flatten(op.value ?? null, `patch[${target}] ${op.op} ${op.path}`, out);
      }
    } else {
      flatten(doc, `patch[${target}]`, out);
    }
  }
}

/** Every behavior-bearing leaf one overlay declares, independent of ordering and comments. */
function overlayLeaves(env: string, component: string): Leaves {
  const dir = path.join(OVERLAYS, env, component);
  const kustomization = yaml.parse(
    readFileSync(path.join(dir, "kustomization.yaml"), "utf8")
  ) as Record<string, unknown>;
  const out: Leaves = new Map();
  for (const [key, value] of Object.entries(kustomization)) {
    if (key === "patches") continue;
    if (key === "resources") {
      for (const ref of value as string[]) {
        const file = path.join(dir, ref);
        if (
          ref.startsWith("./") &&
          existsSync(file) &&
          file.endsWith(".yaml")
        ) {
          for (const doc of docs(readFileSync(file, "utf8"))) {
            flatten(doc, `resource[${objectId(doc)}]`, out);
          }
        } else {
          out.set(`resources[${ref}]`, "true");
        }
      }
      continue;
    }
    flatten(value, `kustomization.${key}`, out);
  }
  for (const entry of (kustomization.patches ?? []) as PatchEntry[]) {
    patchLeaves(entry, dir, out);
  }
  return out;
}

function deltas(component: string): string[] {
  const candidate = overlayLeaves("candidate-a", component);
  const production = overlayLeaves("production", component);
  const keys = new Set([...candidate.keys(), ...production.keys()]);
  return [...keys]
    .filter((key) => candidate.get(key) !== production.get(key))
    .sort();
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** A JSON6902 op on a ConfigMap data key, either `add` or `replace`. */
const dataKey = (configMap: string, key: string): RegExp =>
  new RegExp(
    `^patch\\[ConfigMap/${esc(configMap)}\\] (add|replace) /data/${esc(key)}$`
  );
const envValue = (
  deployment: string,
  container: string,
  name: string
): RegExp =>
  new RegExp(
    `^patch\\[Deployment/${esc(deployment)}\\]\\.spec\\.template\\.spec\\.containers\\[${esc(container)}\\]\\.env\\[${esc(name)}\\]\\.value$`
  );

interface Rule {
  why: string;
  pattern: RegExp;
}

const COMMON_IDENTITY: Rule[] = [
  { why: "namespace", pattern: /^kustomization\.namespace$/ },
  {
    why: "artifact pin (digest vs promotion placeholder)",
    pattern: /^kustomization\.images\[[^\]]+\]\.(digest|newTag)$/,
  },
  {
    why: "env VM host",
    pattern: /^patch\[Service\/[a-z0-9-]+\]\.spec\.externalName$/,
  },
];

const IDENTITY: Record<string, Rule[]> = {
  operator: [
    ...COMMON_IDENTITY,
    ...[
      "AKASH_ACTUATOR_ACCOUNT_ID",
      "DEPLOY_ENVIRONMENT",
      "TEMPORAL_NAMESPACE",
      "FLEET_CONTROL_ENV",
      "FORK_DOMAIN_ROOT",
      "NEXTAUTH_URL",
      "NODE_MINT_OWNER",
      "NODE_TEMPLATE_OWNER",
      "NODE_SUBMODULE_PARENT_OWNER",
      "NODE_DEPLOY_WORKLOAD_ZONE",
      "NODE_SUBMODULE_PARENT_REPO",
      "DOLTHUB_OWNER",
      "DOLTHUB_NONPROD_OWNER",
      "KNOWLEDGE_DOLTHUB_REMOTE_URL",
      "OPENBAO_NODE_SECRETS_WRITER_ROLE",
    ].map((key) => ({
      why: `identity config ${key}`,
      pattern: dataKey("node-app-config", key),
    })),
    {
      why: "env name",
      pattern: envValue("akash-tx-actuator", "actuator", "DEPLOY_ENVIRONMENT"),
    },
    {
      why: "sponsor account",
      pattern: envValue(
        "akash-tx-actuator",
        "actuator",
        "AKASH_ACTUATOR_ACCOUNT_ID"
      ),
    },
    {
      why: "env name",
      pattern: envValue("lease-log-pump", "pump", "DEPLOY_ENVIRONMENT"),
    },
    {
      why: "env name",
      pattern: envValue(
        "node-deploy-sequencer",
        "sequencer",
        "DEPLOY_ENVIRONMENT"
      ),
    },
    {
      why: "dedicated per-env secrets namespace for the sequencer (name is the env identity, task.5400)",
      pattern: /^resource\[Namespace\/cogni-node-deploy-[a-z0-9-]+\]\..+$/,
    },
    {
      why: "dedicated per-env secrets namespace for the sequencer (replacement target + env value)",
      pattern:
        /^kustomization\.replacements\[\d+\]\.targets\[\d+\]\.select\.name$/,
    },
    {
      why: "dedicated per-env secrets namespace for the sequencer (env value)",
      pattern: envValue(
        "node-deploy-sequencer",
        "sequencer",
        "NODE_DEPLOY_SECRETS_NAMESPACE"
      ),
    },
    {
      why: "sequencer RoleBinding subject names the env's wallet-namespace ServiceAccount",
      pattern:
        /^patch\[RoleBinding\/node-deploy-sequencer\] replace \/subjects\/0\.namespace$/,
    },
    {
      why: "sponsor account (public chain address, same value the actuator pins)",
      pattern: envValue(
        "node-deploy-sequencer",
        "sequencer",
        "AKASH_CHAIN_OWNER"
      ),
    },
    {
      why: "the admission binding selects THIS env's dedicated node-deploy namespace (task.5405)",
      pattern:
        /^patch\[ValidatingAdmissionPolicyBinding\/node-deploy-sequencer-externalsecrets\] replace \/spec\/matchResources\/namespaceSelector\/matchExpressions\/0\/values\[0\]$/,
    },
    {
      why: "the environment VM's DNS alias (`vm_host_for_env`) the shared substrate answers on (task.5405)",
      pattern: envValue(
        "node-deploy-sequencer",
        "sequencer",
        "NODE_DEPLOY_SUBSTRATE_HOST"
      ),
    },
    {
      why: "env name",
      pattern: envValue(
        "database-reliability-actuator",
        "actuator",
        "DEPLOY_ENVIRONMENT"
      ),
    },
    {
      why: "secret ref (OpenBao path)",
      pattern:
        /^resource\[ExternalSecret\/[a-z0-9-]+\]\.spec\.(data\[\d+\]\.remoteRef|dataFrom\[\d+\]\.extract)\.key$/,
    },
    {
      why: "secret ref (OpenBao path)",
      pattern:
        /^patch\[ExternalSecret\/[a-z0-9-]+\] replace \/spec\/data\/\d+\/remoteRef\/key$/,
    },
    {
      why: "deploy ref",
      pattern:
        /^resource\[Application\/[a-z0-9-]+\]\.spec\.source\.targetRevision$/,
    },
  ],
  "scheduler-worker": [
    ...COMMON_IDENTITY,
    ...["TEMPORAL_NAMESPACE", "DEPLOY_ENVIRONMENT", "IMAGE_DIGEST"].map(
      (key) => ({
        why: `identity config ${key}`,
        pattern: dataKey("scheduler-worker-config", key),
      })
    ),
    {
      why: "routing hosts, GENERATED per env by render-scheduler-worker-endpoints.sh",
      pattern:
        /^patch\[ConfigMap\/scheduler-worker-config\]\.data\.(COGNI_NODE_ENDPOINTS|TEMPORAL_CUSTODIED_NODE_ENDPOINTS)$/,
    },
  ],
};

/**
 * The ONLY behavior deltas candidate-a may carry. Each is a named, reasoned decision — never a
 * pattern widened to make CI pass.
 */
const BEHAVIOR_EXCEPTIONS: Record<string, Rule[]> = {
  operator: [
    {
      why:
        "ONE FRONT DOOR (story.5137): the production cluster is the FLEET CONTROL ENV, so its one " +
        "node-deploy sequencer also serves the candidate-a and preview lanes of canonical Akash nodes " +
        "(NODE_DEPLOY_ENVS, a per-env substrate host map, the fleet owner filter, the two extra " +
        "`cogni-node-deploy-<env>` namespaces delivered by a sibling Application (and its argocd namespace replacement), the admission binding's " +
        "extra namespaces, and the app config list the route reads). candidate-a is the TEST fleet's " +
        "control plane: it serves only itself and claims no canonical node, so it cannot carry these; " +
        "tests/ci-invariants/node-deploy-sequencer-admission.spec.ts pins the production side.",
      pattern:
        /^(patch\[ConfigMap\/node-app-config\] add \/data\/NODE_DEPLOY_ENVS|patch\[Deployment\/node-deploy-sequencer\]\.spec\.template\.spec\.containers\[sequencer\]\.env\[(NODE_DEPLOY_ENVS|NODE_DEPLOY_FLEET_OWNER|NODE_DEPLOY_SUBSTRATE_HOSTS)\]\.(name|value)|patch\[ValidatingAdmissionPolicyBinding\/node-deploy-sequencer-externalsecrets\] replace \/spec\/matchResources\/namespaceSelector\/matchExpressions\/0\/values\[[12]\]|resource\[Application\/node-deploy-env-namespaces\]\..+|kustomization\.replacements\[1\]\.(source\.(fieldPath|kind|name)|targets\[0\]\.(fieldPaths\[0\]|select\.kind)))$/,
    },
    {
      why:
        "ONE COORDINATOR PER TAILNET (task.5428, hub node-service-delivery §1 + test-fleet parity): each " +
        "operator overlay includes the Headscale Components of exactly the tailnets its sequencer writes. " +
        "Production: the canonical candidate-a, preview and production tailnets. candidate-a (test operator): " +
        "only its own test-candidate-a tailnet, with no production identity. The same Component code, a " +
        "different tailnet set; tests/ci-invariants/node-deploy-mesh-coordinators.spec.ts pins both sides.",
      pattern: /^kustomization\.components\[\d+\]$/,
    },
    {
      why:
        "MESH DNS IN THE TEST ZONE (task.5428, CD4): the test tailnet's DNS-only hosts live in the isolated " +
        "test zone, whose token only the candidate-a test operator holds, so its sequencer is their one " +
        "writer. Production's canonical mesh hosts are written by scripts/ci/reconcile-node-dns.sh, so it " +
        "declares none. tests/ci-invariants/node-deploy-mesh-coordinators.spec.ts pins the value to the table.",
      pattern:
        /^patch\[Deployment\/node-deploy-sequencer\]\.spec\.template\.spec\.containers\[sequencer\]\.env\[NODE_DEPLOY_MESH_DNS_RECORDS\]\.(name|value)$/,
    },
    {
      why:
        "EACH OPERATOR FLIPS ONLY THE LANES IT SERVES (task.5428, test-fleet parity): the test operator's " +
        "candidate-a lane reaches the substrate over its own test-candidate-a tailnet; the production " +
        "operator's production lane reaches it over the production tailnet. Both overlays set the var, so " +
        "only the value differs. tests/ci-invariants/node-deploy-mesh-coordinators.spec.ts pins both values " +
        "and each named tailnet to a coordinator its overlay runs.",
      pattern:
        /^patch\[Deployment\/node-deploy-sequencer\]\.spec\.template\.spec\.containers\[sequencer\]\.env\[NODE_DEPLOY_SUBSTRATE_TRANSPORTS\]\.value$/,
    },
    {
      why:
        "TEMPORARY WRITE-MODE PROOF (task.5494): candidate-a runs the node-admin sync with " +
        "NODE_ADMIN_SYNC_WRITE=true to prove write mode before production flips. Production stays " +
        "report-only (flag unset, default false) until the flip change, which sets it in production and " +
        "deletes this exception (the stale-exception check below fails until it does).",
      pattern:
        /^patch\[ConfigMap\/node-app-config\] add \/data\/NODE_ADMIN_SYNC_WRITE$/,
    },
    {
      why:
        "CANDIDATE DATABASE FOLLOWS THE FLIGHTED BUILD (story.5036): candidate-a is a one-slot lane, so a " +
        "build whose journal lacks another PR's applied migration resets its own database instead of " +
        "crash-looping (bug.5650). Production keeps the default `refuse`: a divergent production " +
        "database must stop the rollout. tests/ci-invariants/migration-divergence-binding.spec.ts pins " +
        "that only this overlay sets the two bindings.",
      pattern:
        /^patch\[Deployment\/node-app\] add \/spec\/template\/spec\/initContainers\/0\/env\/[12]\.(name|value)$/,
    },
  ],
  "scheduler-worker": [
    {
      why:
        "VM-CAPACITY POLICY (candidate-a serial-rollout.patch.yaml): the shared candidate control " +
        "VM has no memory headroom for a surge pod, so candidate rolls serially (maxSurge 0), " +
        "admits a new worker only after a startup memory-budget sample, and excludes ConfigMap " +
        "Reloader events so a config change and its image move atomically. This guards the " +
        "box, not the product; production's VM sizing is a separate decision.",
      pattern:
        /^patch\[(Deployment\/scheduler-worker\]\.(metadata\.annotations\.(configmap\.|secret\.)?reloader\.stakater\.com\/auto|spec\.paused|spec\.strategy\..+|spec\.template\.spec\.initContainers\[startup-memory-budget\]\..+)|ConfigMap\/scheduler-worker-config\]\.metadata\.annotations\.reloader\.stakater\.com\/ignore)$/,
    },
  ],
};

describe("candidate-a overlays differ from production only in identity (task.5270)", () => {
  for (const component of ["operator", "scheduler-worker"] as const) {
    describe(component, () => {
      const found = deltas(component);
      const rules = [...IDENTITY[component], ...BEHAVIOR_EXCEPTIONS[component]];

      it("sees the overlay (the extractor is not vacuous)", () => {
        expect(found.length).toBeGreaterThan(0);
        expect(overlayLeaves("production", component).size).toBeGreaterThan(20);
      });

      it("has no BEHAVIOR delta outside the declared identity allowlist", () => {
        const behavior = found.filter(
          (key) => !rules.some((rule) => rule.pattern.test(key))
        );
        expect(
          behavior,
          "candidate-a must equal production for these keys (or, if a key is truly identity, add it to the allowlist with its reason)"
        ).toEqual([]);
      });

      it("declares no dead allowlist entry or stale exception", () => {
        const dead = rules
          .filter((rule) => !found.some((key) => rule.pattern.test(key)))
          .map((rule) => `${rule.why} :: ${rule.pattern.source}`);
        expect(dead).toEqual([]);
      });
    });
  }

  it("keeps the Akash provider allowlist byte-identical across candidate-a and production", () => {
    const key = envValue(
      "akash-tx-actuator",
      "actuator",
      "AKASH_ALLOWED_PROVIDERS"
    );
    const value = (env: string): string | undefined =>
      [...overlayLeaves(env, "operator")].find(([k]) => key.test(k))?.[1];
    const production = value("production");
    expect(production).toBeDefined();
    expect(value("candidate-a")).toBe(production);
  });
});
