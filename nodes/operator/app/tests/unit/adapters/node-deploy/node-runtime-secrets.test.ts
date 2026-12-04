// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/node-deploy/node-runtime-secrets`
 * Purpose: Prove the sequencer reads a node's runtime secrets through the EXISTING custody path
 *   (OpenBao -> ESO -> Secret): it is the one writer of ONE ExternalSecret `nd-<slug>-env` in its own
 *   namespace whose spec is one extract of the node's own bucket (bug.5682: no release changes it),
 *   waits a bounded time for Ready, returns exactly the declared keys, refuses denylisted keys, and never
 *   returns a half set (task.5405).
 *   The Kubernetes client is faked.
 * Side-effects: none
 */

import type { CoreV1Api, CustomObjectsApi } from "@kubernetes/client-node";
import { describe, expect, it } from "vitest";

import { EsoNodeRuntimeSecrets } from "@/adapters/server";
import { NodeRuntimeSecretsError } from "@/ports";
import { OFF_CLUSTER_WORKLOAD_DENIED_KEYS } from "@/shared/secrets/node-secrets-reserved.data";

const NS = "cogni-node-deploy-production";

type Cond = { type: string; status: string; reason?: string; message?: string };

function fake(
  opts: {
    secret?: Record<string, string> | undefined;
    /** Conditions the ExternalSecret reports after `readyAfterGets` reads (undefined = never). */
    conditions?: Cond[];
    readyAfterGets?: number;
    existing?: { spec: unknown; resourceVersion: string };
  } = {}
) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const replaced: unknown[] = [];
  let gets = 0;
  let es: { spec: unknown; resourceVersion: string } | undefined =
    opts.existing;
  const err = (statusCode: number) =>
    Object.assign(new Error("k8s"), { statusCode });
  const custom = {
    async getNamespacedCustomObject(
      group: string,
      version: string,
      namespace: string,
      plural: string,
      name: string
    ) {
      calls.push(`get ${group}/${version} ${namespace}/${plural}/${name}`);
      if (!es) throw err(404);
      gets++;
      const ready = gets > (opts.readyAfterGets ?? 0);
      return {
        body: {
          metadata: { resourceVersion: es.resourceVersion },
          spec: es.spec,
          status: {
            conditions: ready ? (opts.conditions ?? []) : [],
          },
        },
      };
    },
    async createNamespacedCustomObject(
      _g: string,
      _v: string,
      namespace: string,
      _p: string,
      body: { metadata: { name: string }; spec: unknown }
    ) {
      calls.push(`create ${namespace}/${body.metadata.name}`);
      created.push(body);
      es = { spec: body.spec, resourceVersion: "1" };
      return {};
    },
    async replaceNamespacedCustomObject(
      _g: string,
      _v: string,
      namespace: string,
      _p: string,
      name: string,
      body: { metadata: { resourceVersion?: string }; spec: unknown }
    ) {
      calls.push(`replace ${namespace}/${name}`);
      replaced.push(body);
      es = { spec: body.spec, resourceVersion: "2" };
      return {};
    },
  } as unknown as CustomObjectsApi;
  const core = {
    async readNamespacedSecret(name: string, namespace: string) {
      calls.push(`secret ${namespace}/${name}`);
      if (!opts.secret) throw err(404);
      return {
        body: {
          data: Object.fromEntries(
            Object.entries(opts.secret).map(([k, v]) => [
              k,
              Buffer.from(v).toString("base64"),
            ])
          ),
        },
      };
    },
  } as unknown as CoreV1Api;
  let t = 0;
  const port = new EsoNodeRuntimeSecrets({
    namespace: NS,
    core,
    custom,
    readyTimeoutMs: 5_000,
    pollMs: 1_000,
    sleep: async (ms) => {
      t += ms;
    },
    now: () => t,
  });
  return { port, calls, created, replaced };
}

const READY: Cond[] = [{ type: "Ready", status: "True" }];

describe("EsoNodeRuntimeSecrets", () => {
  const KEYS = ["AUTH_SECRET", "PAPER_ENFORCE_MODE"];
  const goodSpec = {
    refreshInterval: "5m",
    secretStoreRef: { kind: "ClusterSecretStore", name: "openbao-backend" },
    target: { name: "nd-poly-env", creationPolicy: "Owner" },
    dataFrom: [{ extract: { key: "production/poly" } }],
  };
  const migrationEntry = {
    secretKey: "DATABASE_MIGRATION_URL",
    remoteRef: {
      key: "production/poly-database-migration",
      property: "DATABASE_MIGRATION_URL",
    },
  };
  /** The per-key list every node-env object held before bug.5682. */
  const legacySpec = {
    refreshInterval: "5m",
    secretStoreRef: { kind: "ClusterSecretStore", name: "openbao-backend" },
    target: { name: "nd-poly-env", creationPolicy: "Owner" },
    data: [
      {
        secretKey: "AUTH_SECRET",
        remoteRef: { key: "production/poly", property: "AUTH_SECRET" },
      },
      {
        secretKey: "STALE_KEY_FROM_A_BRANCH",
        remoteRef: {
          key: "production/poly",
          property: "STALE_KEY_FROM_A_BRANCH",
        },
      },
      migrationEntry,
    ],
  };

  it("creates nd-<slug>-env in its OWN namespace as one extract of the node's own bucket, with no per-key list", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "a", PAPER_ENFORCE_MODE: "true" },
      conditions: READY,
    });
    const out = await f.port.read("production", "poly", KEYS);
    expect(out).toEqual({ AUTH_SECRET: "a", PAPER_ENFORCE_MODE: "true" });
    expect(f.created).toHaveLength(1);
    expect(f.created[0]).toMatchObject({
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: { name: "nd-poly-env", namespace: NS },
      spec: goodSpec,
    });
    const spec = (f.created[0] as { spec: Record<string, unknown> }).spec;
    expect(spec).not.toHaveProperty("data");
    for (const c of f.calls) expect(c).toContain(NS);
    expect(f.calls.some((c) => c.startsWith("secret "))).toBe(true);
  });

  it("returns ONLY the requested keys even if the rendered Secret holds more (a fleet-inherited key is never forwarded)", async () => {
    const f = fake({
      secret: {
        AUTH_SECRET: "a",
        PAPER_ENFORCE_MODE: "true",
        GH_WEBHOOK_SECRET: "inherited",
        POSTHOG_API_KEY: "inherited",
      },
      conditions: READY,
    });
    const out = await f.port.read("production", "poly", KEYS);
    expect(Object.keys(out).sort()).toEqual(KEYS);
  });

  it("an unchanged ExternalSecret (API-server defaults included) is not rewritten", async () => {
    const f = fake({
      existing: {
        spec: {
          ...goodSpec,
          target: { ...goodSpec.target, deletionPolicy: "Retain" },
          dataFrom: [
            {
              extract: {
                key: "production/poly",
                conversionStrategy: "Default",
              },
            },
          ],
        },
        resourceVersion: "9",
      },
      secret: { AUTH_SECRET: "a", PAPER_ENFORCE_MODE: "true" },
      conditions: READY,
    });
    await f.port.read("production", "poly", KEYS);
    expect(f.created).toHaveLength(0);
    expect(f.replaced).toHaveLength(0);
  });

  it("a legacy per-key list, a different bucket or interval is replaced (with its resourceVersion) by the one extract", async () => {
    for (const existing of [
      legacySpec,
      { ...goodSpec, refreshInterval: "1h" },
      { ...goodSpec, dataFrom: [{ extract: { key: "production/other" } }] },
    ]) {
      const f = fake({
        existing: { spec: existing, resourceVersion: "9" },
        secret: { AUTH_SECRET: "a", PAPER_ENFORCE_MODE: "true" },
        conditions: READY,
      });
      await f.port.read("production", "poly", KEYS);
      expect(f.replaced).toHaveLength(1);
      const replaced = f.replaced[0] as {
        metadata: { resourceVersion: string };
        spec: { dataFrom: unknown; data?: { secretKey: string }[] };
      };
      expect(replaced.metadata.resourceVersion).toBe("9");
      expect(replaced.spec.dataFrom).toEqual(goodSpec.dataFrom);
      // The stale branch key is gone; only the migration entry a release asked for survives.
      expect((replaced.spec.data ?? []).map((d) => d.secretKey)).toEqual(
        existing === legacySpec ? ["DATABASE_MIGRATION_URL"] : []
      );
    }
  });

  it("bug.5682: no release changes the spec — a key one release declares never fails another release", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "a", PAPER_ENFORCE_MODE: "true" },
      conditions: READY,
    });
    // A branch declares a key with no value: it waits, naming the key, and the object is unchanged.
    await expect(
      f.port.read("production", "poly", [...KEYS, "BRANCH_ONLY_KEY"])
    ).rejects.toMatchObject({
      code: "missing_keys",
      keys: ["BRANCH_ONLY_KEY"],
    });
    // The next release without that key reads normally; the spec was never rewritten.
    await expect(f.port.read("production", "poly", KEYS)).resolves.toEqual({
      AUTH_SECRET: "a",
      PAPER_ENFORCE_MODE: "true",
    });
    expect(f.created).toHaveLength(1);
    expect(f.replaced).toHaveLength(0);
  });

  it("the migration entry is added when a release asks for it and kept for a worker that does not", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "a", DATABASE_MIGRATION_URL: "postgres://m" },
      conditions: READY,
    });
    await f.port.read("production", "poly", [
      "AUTH_SECRET",
      "DATABASE_MIGRATION_URL",
    ]);
    expect(f.created[0]).toMatchObject({
      spec: { ...goodSpec, data: [migrationEntry] },
    });
    await f.port.read("production", "poly", ["AUTH_SECRET"]);
    expect(f.replaced).toHaveLength(0);
  });

  it("waits a bounded time for Ready, then reads", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "a" },
      conditions: READY,
      readyAfterGets: 3,
    });
    await expect(
      f.port.read("production", "poly", ["AUTH_SECRET"])
    ).resolves.toEqual({ AUTH_SECRET: "a" });
  });

  it("never Ready within the bound is `unavailable` (the sequencer waits; nothing is read or paid)", async () => {
    const f = fake({ secret: { AUTH_SECRET: "a" }, conditions: [] });
    const err = await f.port
      .read("production", "poly", ["AUTH_SECRET"])
      .catch((e: unknown) => e);
    expect((err as NodeRuntimeSecretsError).code).toBe("unavailable");
    expect((err as Error).message).toBe("externalsecret not ready yet");
    expect(f.calls.some((c) => c.startsWith("secret "))).toBe(false);
  });

  it("an ExternalSecret ESO cannot sync (for example no bucket yet): Ready=False fails fast with ESO's reason, no values", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "a" },
      conditions: [
        {
          type: "Ready",
          status: "False",
          reason: "SecretSyncedError",
          message: "could not get secret data from provider",
        },
      ],
    });
    const err = await f.port
      .read("production", "poly", KEYS)
      .catch((e: unknown) => e);
    expect((err as NodeRuntimeSecretsError).code).toBe("unavailable");
    expect((err as Error).message).toContain("SecretSyncedError");
    expect(f.calls.some((c) => c.startsWith("secret "))).toBe(false);
  });

  it("refuses EVERY denylisted key with denied_keys BEFORE any Kubernetes call", async () => {
    for (const key of OFF_CLUSTER_WORKLOAD_DENIED_KEYS) {
      const f = fake({ secret: { [key]: "leak" }, conditions: READY });
      const err = await f.port
        .read("production", "poly", ["AUTH_SECRET", key])
        .catch((e: unknown) => e);
      expect((err as NodeRuntimeSecretsError).code, key).toBe("denied_keys");
      expect((err as NodeRuntimeSecretsError).keys).toEqual([key]);
      expect(f.calls, key).toHaveLength(0);
    }
  });

  it("a malformed key name is refused the same way", async () => {
    const f = fake({ conditions: READY });
    await expect(
      f.port.read("production", "poly", ["lower-case"])
    ).rejects.toMatchObject({ code: "denied_keys" });
    expect(f.calls).toHaveLength(0);
  });

  it("missing or empty declared keys throw missing_keys NAMING the keys, never values", async () => {
    const f = fake({
      secret: { AUTH_SECRET: "super-secret-value", EMPTY_ONE: "" },
      conditions: READY,
    });
    const err = await f.port
      .read("production", "poly", ["AUTH_SECRET", "EVM_RPC_URL", "EMPTY_ONE"])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeRuntimeSecretsError);
    expect((err as NodeRuntimeSecretsError).code).toBe("missing_keys");
    expect((err as NodeRuntimeSecretsError).keys).toEqual([
      "EVM_RPC_URL",
      "EMPTY_ONE",
    ]);
    expect((err as Error).message).not.toContain("super-secret-value");
  });

  it("a target Secret not rendered yet is `unavailable`", async () => {
    const f = fake({ conditions: READY });
    await expect(
      f.port.read("production", "poly", ["AUTH_SECRET"])
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it("refuses a slug that is not a plain node bucket name; no Kubernetes call is made", async () => {
    const f = fake({ secret: { AUTH_SECRET: "a" }, conditions: READY });
    for (const slug of [
      "operator",
      "_shared",
      "../operator",
      "A",
      "",
      "deadbeef-canary", // would shape-match a state password Secret
    ])
      await expect(
        f.port.read("production", slug, ["AUTH_SECRET"])
      ).rejects.toMatchObject({ code: "unavailable" });
    expect(f.calls).toHaveLength(0);
  });
});
