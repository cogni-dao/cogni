// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { PayerError } from "@/ports";
import { ActuatorPayer } from "../node-deploy/actuator-payer.adapter";
import {
  AKASH_OVERCLOCK_AUDITOR,
  AkashComputeAdapter,
  AkashComputeError,
} from "./akash-compute.adapter";
import type { ProviderOutcomeStats } from "./akash-provider-screen";
import { buildAkashSdl } from "./akash-sdl";
import type {
  ProviderOutcomeRecord,
  ProviderOutcomeStore,
} from "./provider-outcome-store";

const BASE = "https://console-api.akash.network";
const SOURCE_SHA = "a".repeat(40);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** In-memory ProviderOutcomeStore with capture + presettable stats. */
function memStore(preset?: Map<string, ProviderOutcomeStats>) {
  const records: ProviderOutcomeRecord[] = [];
  const store: ProviderOutcomeStore = {
    record: async (rec) => {
      records.push(rec);
    },
    stats: async () => preset ?? new Map(),
  };
  return { records, store };
}

/** Console `/v1/providers` entry that passes the quality filter. */
function providerEntry(
  owner: string,
  over: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    owner,
    isAudited: true,
    isOnline: true,
    isValidVersion: true,
    uptime7d: 0.999,
    leaseCount: 5,
    ipCountryCode: "BE",
    ...over,
  };
}

function bidEntry(dseq: string, provider: string, amount: string) {
  return {
    bid: {
      id: { dseq, gseq: 1, oseq: 1, provider },
      state: "open",
      price: { denom: "uakt", amount },
    },
  };
}

interface HarnessOpts {
  /** Raw array served at GET /v1/providers (Console returns an unenveloped array). */
  providers?: unknown[];
  /** Bids per (dseq, poll wave). Default: none. */
  bids?: (dseq: string, wave: number) => unknown[];
  /** Which workload hosts answer /version with 200. Default: all. */
  serving?: (host: string) => boolean;
  /** Which workload hosts answer fixed /readyz with 2xx. Default: all. */
  ready?: (host: string) => boolean;
  /** Exact source revision returned by /version. Defaults to SOURCE_SHA. */
  versionSha?: (host: string) => string;
  /** Provider-reported endpoints for a deployment. Defaults to one public hostname. */
  endpoints?: (dseq: string) => readonly string[];
  /** Whether Console deployment status is readable. Defaults to true. */
  statusAvailable?: boolean;
  /**
   * Whether a DELETE actually makes the deployment read back as `closed`. `false` models the
   * case the rollback path must NOT treat as proof: the close was attempted, the read-back
   * still says active. Defaults to true.
   */
  closeIsVerifiable?: boolean;
  /** The provider accepts the lease but the Console response is lost. */
  loseLeaseResponse?: boolean;
}

/**
 * Routing fetch fake for the full provision flow. Deployments get dseq "1", "2", … in
 * creation order; each dseq's status reports endpoint `d<dseq>.prov.akash.pub`.
 */
function harness(opts: HarnessOpts = {}) {
  let nextDseq = 1;
  const waves = new Map<string, number>();
  const leased: { dseq: string; provider: string }[] = [];
  const deletes: string[] = [];
  const closed = new Set<string>();
  const createBodies: { data: { sdl: string; deposit: number } }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u === `${BASE}/v1/providers`) {
      return jsonResponse(opts.providers ?? []);
    }
    if (u === `${BASE}/v1/deployments` && method === "POST") {
      createBodies.push(
        JSON.parse(String(init?.body)) as (typeof createBodies)[number]
      );
      const dseq = String(nextDseq++);
      return jsonResponse({ data: { dseq, manifest: [{ name: "dcloud" }] } });
    }
    if (u.startsWith(`${BASE}/v1/bids?dseq=`)) {
      const dseq = u.slice(`${BASE}/v1/bids?dseq=`.length);
      const wave = waves.get(dseq) ?? 0;
      waves.set(dseq, wave + 1);
      return jsonResponse({ data: opts.bids?.(dseq, wave) ?? [] });
    }
    if (u === `${BASE}/v1/leases` && method === "POST") {
      const body = JSON.parse(String(init?.body)) as {
        leases: { dseq: string; provider: string }[];
      };
      const lease = body.leases[0];
      if (lease) leased.push({ dseq: lease.dseq, provider: lease.provider });
      if (opts.loseLeaseResponse) throw new TypeError("lease response lost");
      return jsonResponse({ data: {} });
    }
    if (method === "DELETE") {
      deletes.push(u);
      const closedDseq = u.match(/\/v1\/deployments\/(\d+)$/)?.[1];
      // Console stops reporting a deleted deployment as active. Modelling that is what lets
      // the close-then-VERIFY read-back mean anything (bug.5189 CLOSE_BEFORE_CLEAR).
      if (closedDseq && opts.closeIsVerifiable !== false)
        closed.add(closedDseq);
      return jsonResponse({ data: { success: true } });
    }
    if (u.endsWith("/version")) {
      const host = new URL(u).host;
      const ok = opts.serving ? opts.serving(host) : true;
      return ok
        ? jsonResponse({ buildSha: opts.versionSha?.(host) ?? SOURCE_SHA })
        : new Response(null, { status: 503 });
    }
    if (u.endsWith("/readyz")) {
      const host = new URL(u).host;
      const ok = opts.ready ? opts.ready(host) : true;
      return new Response(null, { status: ok ? 204 : 503 });
    }
    const statusMatch = u.match(/\/v1\/deployments\/(\d+)$/);
    if (statusMatch) {
      if (opts.statusAvailable === false) {
        return jsonResponse({ error: "unavailable" }, 503);
      }
      const dseq = statusMatch[1];
      if (!dseq) throw new Error(`missing dseq in ${u}`);
      const endpoints = opts.endpoints?.(dseq) ?? [`d${dseq}.prov.akash.pub`];
      if (closed.has(dseq)) {
        return jsonResponse({
          data: { deployment: { state: "closed" }, leases: [] },
        });
      }
      return jsonResponse({
        data: {
          deployment: { state: "active" },
          leases: [
            {
              state: "active",
              status: {
                services: { app: { uris: endpoints } },
              },
            },
          ],
        },
      });
    }
    throw new Error(`unhandled ${method} ${u}`);
  });
  return { fetchImpl, leased, deletes, createBodies, waves };
}

function makeAdapter(
  fetchImpl: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof AkashComputeAdapter>[0]> = {}
): AkashComputeAdapter {
  return new AkashComputeAdapter({
    apiKey: "console-key",
    expectedCostConsumerAccountId: "akash1consumer",
    timeoutMs: 1000,
    bidTimeoutMs: 0,
    bidPollIntervalMs: 0,
    bootSloMs: 60_000,
    bootPollIntervalMs: 0,
    sleepImpl: async () => {},
    outcomeStore: memStore().store,
    fetchImpl,
    ...overrides,
  });
}

const SPEC = {
  name: "toks4",
  services: [
    {
      name: "app",
      image: "ghcr.io/cogni-dao/toks4:sha-abc",
      env: { PORT: "3000" },
      cpuUnits: 0.5,
      memoryMi: 1024,
      storageMi: 2048,
      expose: [
        { port: 3000, as: 80, global: true, hosts: ["toks4.example.org"] },
      ],
    },
    {
      name: "echo-sidecar",
      image: "ghcr.io/example/echo-sidecar@sha256:abc",
      command: ["node", "server.mjs"],
      args: ["--host", "0.0.0.0", "--port", "9100"],
      cpuUnits: 0.25,
      memoryMi: 512,
      storageMi: 1024,
      expose: [{ port: 9100, as: 9100, global: false }],
    },
  ],
} as const;

describe("AkashComputeAdapter.status", () => {
  it("returns assigned transport endpoints through the existing observation path", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          deployment: { state: "active" },
          leases: [
            {
              state: "active",
              status: {
                uris: ["app.example.org"],
                forwarded_ports: {
                  state: [
                    {
                      host: "provider.example.org",
                      externalPort: 31057,
                      proto: "TCP",
                    },
                    {
                      host: "provider.example.org",
                      externalPort: 31058,
                      proto: "UDP",
                    },
                    {
                      host: "provider.example.org/unsafe",
                      externalPort: 31059,
                    },
                    { host: "provider.example.org", externalPort: 70000 },
                    {
                      host: "provider.example.org",
                      externalPort: 31060,
                      proto: "unknown",
                    },
                  ],
                },
              },
            },
          ],
        },
      })
    );
    const status = await makeAdapter(fetchImpl).status({ leaseId: "7001" });
    expect(status.endpoints).toEqual([
      "app.example.org",
      "tcp://provider.example.org:31057",
      "udp://provider.example.org:31058",
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
  });
});

describe("AkashComputeAdapter.leaseLogDescriptor (task.5490)", () => {
  const activeLease = (services: Record<string, unknown>) => ({
    id: { provider: "akash1provider", gseq: 1, oseq: 1 },
    state: "active",
    status: { services },
  });
  /** Serves one deployment detail per call from `details`, and a fixed provider host. */
  function descriptorFetch(details: unknown[]) {
    let deploymentGets = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/v1/providers/"))
        return jsonResponse({
          data: { hostUri: "https://provider.example.com:8443" },
        });
      const detail = details[Math.min(deploymentGets, details.length - 1)];
      deploymentGets += 1;
      return jsonResponse({ data: detail });
    });
    return { fetchImpl, deploymentGets: () => deploymentGets };
  }

  it("never caches an active descriptor that lists no services; it caches once services appear", async () => {
    const h = descriptorFetch([
      {
        deployment: { state: "active" },
        leases: [activeLease({})],
      },
      {
        deployment: { state: "active" },
        leases: [activeLease({ app: {} })],
      },
    ]);
    const adapter = makeAdapter(h.fetchImpl);

    const empty = await adapter.leaseLogDescriptor({ leaseId: "7001" });
    expect(empty).toMatchObject({ state: "active", services: [] });
    expect(h.deploymentGets()).toBe(1);

    // The next poll re-reads: the empty answer was not cached.
    const settled = await adapter.leaseLogDescriptor({ leaseId: "7001" });
    expect(settled).toMatchObject({ state: "active", services: ["app"] });
    expect(h.deploymentGets()).toBe(2);

    // A descriptor with services IS cached: no third deployment read.
    await adapter.leaseLogDescriptor({ leaseId: "7001" });
    expect(h.deploymentGets()).toBe(2);
  });

  it("still caches a closed lease (terminal: it never gains a log source)", async () => {
    const h = descriptorFetch([
      {
        deployment: { state: "closed" },
        leases: [{ ...activeLease({}), state: "closed" }],
      },
    ]);
    const adapter = makeAdapter(h.fetchImpl);
    await adapter.leaseLogDescriptor({ leaseId: "7002" });
    await adapter.leaseLogDescriptor({ leaseId: "7002" });
    expect(h.deploymentGets()).toBe(1);
  });
});

describe("AkashComputeAdapter.readManagedDefinition", () => {
  const version = Buffer.alloc(32, 1).toString("base64");
  const provider = `akash1${"a".repeat(38)}`;
  const sdl =
    "services:\n  app:\n    env: [DATABASE_URL=opaque-redacted-token]\n";
  const detail = {
    deployment: {
      id: { dseq: "7001", owner: "akash1consumer" },
      state: "active",
      hash: version,
    },
    consoleSettings: { sdl, manifestVersion: version },
    leases: [
      {
        state: "active",
        id: { dseq: "7001", gseq: 1, oseq: 1, provider },
        status: {
          services: {
            app: {
              observed_generation: 1,
              replicas: 1,
              updated_replicas: 1,
              ready_replicas: 1,
              available_replicas: 1,
              total: 1,
              available: 1,
            },
          },
        },
      },
    ],
  };
  it("uses the existing readonly client and labels returned-definition bytes separately from full secret-bearing managed SDL", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ data: detail })
    );
    const observed = await makeAdapter(fetchImpl).readManagedDefinition({
      leaseId: "7001",
    });
    expect(observed).toMatchObject({
      leaseId: "7001",
      ownerAccount: "akash1consumer",
      providerAccount: provider,
      providerSdl: sdl,
      providerSdlSha256: createHash("sha256").update(sdl).digest("hex"),
      consoleManifestVersion: version,
      chainManifestVersion: version,
      services: [
        {
          name: "app",
          observedGeneration: 1,
          replicas: 1,
          updatedReplicas: 1,
          readyReplicas: 1,
          availableReplicas: 1,
          total: 1,
          available: 1,
        },
      ],
    });
    expect(observed).not.toHaveProperty("appDsnSha256");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${BASE}/v1/deployments/7001`);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe("GET");
  });
  it("refuses missing, mismatched, ambiguous and oversized current definitions without mutation or echoed values", async () => {
    for (const value of [
      { ...detail, consoleSettings: undefined },
      { ...detail, leases: [{ ...detail.leases[0], status: undefined }] },
      {
        ...detail,
        leases: [
          {
            ...detail.leases[0],
            status: { services: { app: { replicas: 1 } } },
          },
        ],
      },
      {
        ...detail,
        deployment: {
          ...detail.deployment,
          id: { dseq: "7001", owner: "foreign-account" },
        },
      },
      { ...detail, deployment: { ...detail.deployment, id: { dseq: "7002" } } },
      {
        ...detail,
        consoleSettings: {
          sdl,
          manifestVersion: Buffer.alloc(32, 2).toString("base64"),
        },
      },
      { ...detail, leases: [...detail.leases, ...detail.leases] },
      {
        ...detail,
        consoleSettings: {
          sdl: "private".repeat(50000),
          manifestVersion: version,
        },
      },
    ]) {
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        jsonResponse({ data: value })
      );
      await expect(
        makeAdapter(fetchImpl).readManagedDefinition({ leaseId: "7001" })
      ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
      expect(
        fetchImpl.mock.calls.every(([, init]) => init?.method === "GET")
      ).toBe(true);
    }
  });
});

describe("AkashComputeAdapter.observeCost", () => {
  const observedAt = new Date("2026-09-15T12:00:00.000Z");

  function costFetch(overrides: Record<string, unknown> = {}): typeof fetch {
    return vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          deployment: {
            id: { owner: "akash1consumer", dseq: "7001" },
            state: "active",
          },
          leases: [
            {
              id: {
                owner: "akash1consumer",
                provider: "akash1provider",
                dseq: "7001",
              },
              state: "active",
              price: { amount: "7.5", denom: "uakt" },
              created_at: "100",
              closed_on: "0",
            },
          ],
          escrow_account: {
            state: {
              owner: "akash1consumer",
              state: "open",
              settled_at: "0",
              funds: [{ amount: "500000", denom: "uakt" }],
              transferred: [{ amount: "12", denom: "uakt" }],
            },
          },
          ...overrides,
        },
      })
    );
  }

  it("preserves exact provider-native rate, positions, and cumulative transfer", async () => {
    const adapter = makeAdapter(costFetch(), { now: () => observedAt });
    await expect(adapter.observeCost({ resourceId: "7001" })).resolves.toEqual({
      computeProvider: "akash",
      resourceId: "7001",
      providerConsumerAccountId: "akash1consumer",
      providerSupplierAccountId: "akash1provider",
      rate: { amount: "7.5", denom: "uakt", unit: "block" },
      providerOpenedAtPosition: "100",
      escrow: {
        state: "open",
        funds: [{ amount: "500000", denom: "uakt" }],
        transferred: [{ amount: "12", denom: "uakt" }],
      },
      observedAt,
    });
  });

  it("accepts the official active-lease empty closed_on as not closed", async () => {
    const adapter = makeAdapter(
      costFetch({
        leases: [
          {
            id: {
              owner: "akash1consumer",
              provider: "akash1provider",
              dseq: "7001",
            },
            state: "active",
            price: { amount: "7.5", denom: "uakt" },
            created_at: "100",
            closed_on: "",
          },
        ],
        escrow_account: {
          state: {
            owner: "akash1consumer",
            state: "open",
            settled_at: "",
            funds: [{ amount: "500000.000000000000000000", denom: "uakt" }],
            transferred: [{ amount: "12.250000000000000000", denom: "uakt" }],
          },
        },
      }),
      { now: () => observedAt }
    );

    const evidence = await adapter.observeCost({ resourceId: "7001" });
    expect(evidence).not.toHaveProperty("providerClosedAtPosition");
    expect(evidence.escrow).toEqual({
      state: "open",
      funds: [{ amount: "500000.000000000000000000", denom: "uakt" }],
      transferred: [{ amount: "12.250000000000000000", denom: "uakt" }],
    });
  });

  it("preserves signed overdrawn funds but rejects negative transferred cost", async () => {
    const overdrawn = {
      deployment: {
        id: { owner: "akash1consumer", dseq: "7001" },
        state: "closed",
      },
      leases: [
        {
          id: {
            owner: "akash1consumer",
            provider: "akash1provider",
            dseq: "7001",
          },
          state: "closed",
          price: { amount: "7.500000000000000000", denom: "uakt" },
          created_at: "100",
          closed_on: "150",
        },
      ],
      escrow_account: {
        state: {
          owner: "akash1consumer",
          state: "overdrawn",
          settled_at: "151",
          funds: [{ amount: "-6344.131225000000000000", denom: "uakt" }],
          transferred: [{ amount: "500000.000000000000000000", denom: "uakt" }],
        },
      },
    };
    const adapter = makeAdapter(costFetch(overdrawn), {
      now: () => observedAt,
    });

    await expect(adapter.observeCost({ resourceId: "7001" })).resolves.toEqual(
      expect.objectContaining({
        providerClosedAtPosition: "150",
        escrow: {
          state: "overdrawn",
          providerSettledAtPosition: "151",
          funds: [{ amount: "-6344.131225000000000000", denom: "uakt" }],
          transferred: [{ amount: "500000.000000000000000000", denom: "uakt" }],
        },
      })
    );

    const negativeTransferred = makeAdapter(
      costFetch({
        ...overdrawn,
        escrow_account: {
          state: {
            ...overdrawn.escrow_account.state,
            transferred: [{ amount: "-1.0", denom: "uakt" }],
          },
        },
      })
    );
    await expect(
      negativeTransferred.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
  });

  it("rejects a response for another deployment", async () => {
    const adapter = makeAdapter(
      costFetch({
        deployment: { id: { owner: "akash1consumer", dseq: "7002" } },
      })
    );
    await expect(
      adapter.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({
      code: "UNEXPECTED_SHAPE",
    });

    const wrongLease = makeAdapter(
      costFetch({
        leases: [
          {
            id: {
              owner: "akash1consumer",
              provider: "akash1provider",
              dseq: "7002",
            },
            state: "active",
            price: { amount: "7.5", denom: "uakt" },
            created_at: "100",
          },
        ],
      })
    );
    await expect(
      wrongLease.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
  });

  it("requires one consumer identity across deployment, lease, and escrow", async () => {
    const adapter = makeAdapter(
      costFetch({
        leases: [
          {
            id: {
              owner: "akash1other",
              provider: "akash1provider",
              dseq: "7001",
            },
            state: "active",
            price: { amount: "7.5", denom: "uakt" },
            created_at: "100",
          },
        ],
      })
    );
    await expect(
      adapter.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });

    const wrongPinnedConsumer = makeAdapter(
      costFetch({
        deployment: {
          id: { owner: "akash1other", dseq: "7001" },
          state: "active",
        },
        leases: [
          {
            id: {
              owner: "akash1other",
              provider: "akash1provider",
              dseq: "7001",
            },
            state: "active",
            price: { amount: "7.5", denom: "uakt" },
            created_at: "100",
          },
        ],
        escrow_account: {
          state: {
            owner: "akash1other",
            state: "open",
            settled_at: "0",
            funds: [{ amount: "500000", denom: "uakt" }],
            transferred: [{ amount: "12", denom: "uakt" }],
          },
        },
      })
    );
    await expect(
      wrongPinnedConsumer.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });

    const invalidPin = makeAdapter(costFetch(), {
      expectedCostConsumerAccountId: "",
    });
    await expect(
      invalidPin.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
  });

  it("rejects precision-losing numeric native amounts and log-splitting identifiers", async () => {
    const numeric = makeAdapter(
      costFetch({
        leases: [
          {
            id: {
              owner: "akash1consumer",
              provider: "akash1provider",
              dseq: "7001",
            },
            state: "active",
            price: { amount: 9007199254740992, denom: "uakt" },
            created_at: "100",
          },
        ],
      })
    );
    await expect(
      numeric.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({
      code: "UNEXPECTED_SHAPE",
    });

    const unsafe = makeAdapter(
      costFetch({
        deployment: { id: { owner: "akash1consumer\nforged", dseq: "7001" } },
      })
    );
    await expect(
      unsafe.observeCost({ resourceId: "7001" })
    ).rejects.toMatchObject({
      code: "UNEXPECTED_SHAPE",
    });
  });
});

describe("buildAkashSdl", () => {
  it("mounts persistent state separately from the ephemeral container filesystem", () => {
    const service = SPEC.services[0];
    if (!service) throw new Error("missing fixture service");
    const rendered = parseYaml(
      buildAkashSdl(
        {
          ...SPEC,
          services: [
            {
              ...service,
              volumes: [
                {
                  name: "pgdata",
                  sizeMi: 20480,
                  mountPath: "/var/lib/postgresql/data",
                  tier: "nvme",
                },
              ],
            },
          ],
        },
        { pricingDenom: "uact", pricingAmount: 100 }
      )
    );
    expect(rendered.services.app.params.storage.pgdata).toEqual({
      mount: "/var/lib/postgresql/data",
      readOnly: false,
    });
    expect(rendered.profiles.compute.app.resources.storage).toEqual([
      { size: `${service.storageMi}Mi` },
      {
        name: "pgdata",
        size: "20480Mi",
        attributes: { persistent: true, class: "beta3" },
      },
    ]);
    const legacy = parseYaml(
      buildAkashSdl(SPEC, { pricingDenom: "uact", pricingAmount: 100 })
    );
    expect(legacy.services.app.params).toBeUndefined();
    expect(legacy.profiles.compute.app.resources.storage).toEqual([
      { size: `${service.storageMi}Mi` },
    ]);
  });

  it("renders primary and declared alias hosts in expose.accept (task.5555)", () => {
    const service = SPEC.services[0];
    if (!service) throw new Error("missing fixture service");
    const rendered = parseYaml(
      buildAkashSdl(
        {
          ...SPEC,
          services: [
            {
              ...service,
              expose: [
                {
                  port: 3000,
                  as: 80,
                  global: true,
                  hosts: ["poly.cognidao.org", "poly-us.cognidao.org"],
                },
              ],
            },
          ],
        },
        { pricingDenom: "uact", pricingAmount: 100 }
      )
    );
    expect(rendered.services.app.expose[0].accept).toEqual([
      "poly.cognidao.org",
      "poly-us.cognidao.org",
    ]);
  });

  it("renders services, profiles, placement pricing, and deployment sections", () => {
    const sdl = buildAkashSdl(SPEC, {
      pricingDenom: "uakt",
      pricingAmount: 10_000,
    });
    expect(sdl).toContain('version: "2.0"');
    expect(sdl).toContain("ghcr.io/cogni-dao/toks4:sha-abc");
    expect(sdl).toContain("PORT=3000");
    expect(sdl).toContain("toks4.example.org");
    expect(sdl).toContain("denom: uakt");
    // global expose on app; private sibling routes only to app by service name
    expect(sdl).toContain("global: true");
    expect(sdl).toContain("service: app");
    expect(sdl).not.toContain("service: echo-sidecar");
    const rendered = parseYaml(sdl) as {
      services: Record<
        string,
        { args?: string[]; expose?: { to: Record<string, unknown>[] }[] }
      >;
    };
    expect(rendered.services["echo-sidecar"]?.args).toEqual([
      "--host",
      "0.0.0.0",
      "--port",
      "9100",
    ]);
    expect(rendered.services["echo-sidecar"]?.expose?.[0]?.to).toEqual([
      { service: "app" },
    ]);
    expect(
      rendered.services["echo-sidecar"]?.expose?.[0]?.to
    ).not.toContainEqual({ global: true });
  });

  it("anchors placement signedBy.allOf to the given auditors", () => {
    const sdl = buildAkashSdl(SPEC, {
      pricingDenom: "uakt",
      pricingAmount: 10_000,
      auditors: [AKASH_OVERCLOCK_AUDITOR],
    });
    expect(sdl).toContain("signedBy");
    expect(sdl).toContain(AKASH_OVERCLOCK_AUDITOR);
  });

  it("omits signedBy when no auditors are configured", () => {
    const sdl = buildAkashSdl(SPEC, {
      pricingDenom: "uakt",
      pricingAmount: 10_000,
    });
    expect(sdl).not.toContain("signedBy");
  });
});

describe("AkashComputeAdapter.sdlHash", () => {
  const noopFetch = vi.fn<typeof fetch>(async () => jsonResponse({}));

  it("returns the sha256 of the exact SDL bytes it would PUT (bug.5238)", () => {
    const adapter = makeAdapter(noopFetch);
    // The adapter defaults to uakt/10_000 pricing + the Overclock auditor (see its constructor),
    // so the hash it emits is sha256 over exactly that render.
    const expected = createHash("sha256")
      .update(
        buildAkashSdl(SPEC, {
          pricingDenom: "uakt",
          pricingAmount: 10_000,
          auditors: [AKASH_OVERCLOCK_AUDITOR],
        })
      )
      .digest("hex");
    expect(adapter.sdlHash(SPEC)).toBe(expected);
  });

  it("is stable for an identical spec and differs for any spec change", () => {
    const adapter = makeAdapter(noopFetch);
    expect(adapter.sdlHash(SPEC)).toBe(adapter.sdlHash(SPEC));

    const changed = {
      ...SPEC,
      services: [
        { ...SPEC.services[0], image: "ghcr.io/cogni-dao/toks4:sha-def" },
        SPEC.services[1],
      ],
    };
    expect(adapter.sdlHash(changed)).not.toBe(adapter.sdlHash(SPEC));
  });

  it("is unchanged by the actuator-wire databaseBinding field (bug.5670): an identical re-PUT is skipped", () => {
    const adapter = makeAdapter(noopFetch);
    expect(adapter.sdlHash({ ...SPEC, databaseBinding: "none" })).toBe(
      adapter.sdlHash(SPEC)
    );
  });
});

describe("AkashComputeAdapter", () => {
  it("maps the managed wallet's micro-unit allowance to a USD ComputeBalance", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-api-key"]).toBe("console-key");
      if (String(url) === `${BASE}/v1/user/me`) {
        return jsonResponse({ data: { id: "user-1" } });
      }
      expect(String(url)).toBe(`${BASE}/v1/wallets?userId=user-1`);
      return jsonResponse({
        data: [
          {
            id: 7,
            address: "akash1abc",
            creditAmount: 100_000_000,
            denom: "uusdc",
            isTrialing: true,
          },
        ],
      });
    });

    const balances = await makeAdapter(fetchImpl).balances();

    expect(balances).toEqual([
      expect.objectContaining({
        provider: "akash",
        accountId: "akash1abc",
        currency: "USD",
        remaining: 100,
        estimatedDaysRemaining: null,
      }),
    ]);
  });

  it("provisions: screens bids, leases, proves /version, records boot_ok", async () => {
    const h = harness({
      providers: [providerEntry("akash1exp"), providerEntry("akash1cheap")],
      bids: (dseq) => [
        bidEntry(dseq, "akash1exp", "900"),
        bidEntry(dseq, "akash1cheap", "150"),
      ],
    });
    const { records, store } = memStore();

    const out = await makeAdapter(h.fetchImpl, {
      outcomeStore: store,
    }).provision({ env: "shared", spec: SPEC });

    expect(out).toEqual({
      provider: "akash",
      leaseId: "1",
      state: "active",
      endpoints: ["d1.prov.akash.pub"],
    });
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1cheap" }]);
    // the posted SDL carries the deposit + the audited-only signedBy anchor by default
    expect(h.createBodies[0]?.data.deposit).toBe(0.5);
    expect(h.createBodies[0]?.data.sdl).toContain(AKASH_OVERCLOCK_AUDITOR);
    expect(records).toEqual([
      expect.objectContaining({
        computeProvider: "akash",
        providerAccount: "akash1cheap",
        outcome: "boot_ok",
        leaseId: "1",
        workload: "toks4",
      }),
    ]);
  });

  it("logs a structured error when the boot-outcome write fails, without failing the provision (bug.5128)", async () => {
    const h = harness({
      providers: [providerEntry("akash1cheap")],
      bids: (dseq) => [bidEntry(dseq, "akash1cheap", "150")],
    });
    const logError = vi.fn();
    const failingStore: ProviderOutcomeStore = {
      record: async () => {
        throw new Error("insert into compute_provider_outcomes failed");
      },
      stats: async () => new Map(),
    };

    const out = await makeAdapter(h.fetchImpl, {
      outcomeStore: failingStore,
      log: { error: logError },
    }).provision({ env: "t", spec: SPEC });

    expect(out.state).toBe("active");
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "ProviderOutcomeWriteFailed",
        computeProvider: "akash",
        providerAccount: "akash1cheap",
        outcome: "boot_ok",
        leaseId: "1",
        workload: "toks4",
        causeType: "Error",
        causeMessage: "insert into compute_provider_outcomes failed",
      }),
      "compute_provider_outcome_write_failed"
    );
  });

  /**
   * story.5050 END TO END. The requirement rides the ProvisionSpec, so this is the assertion
   * that the adapter's threading (`withPlacement`) actually reaches bid screening. Without it
   * the catalog cell, XRD field, Composition lowering and wire contract are all inert and a
   * geo-constrained node still places in a refused jurisdiction — silently.
   */
  it("refuses a provider outside the spec's required countries, even when it is the only cheap bid", async () => {
    const h = harness({
      providers: [
        providerEntry("akash1be", { ipCountryCode: "BE" }),
        providerEntry("akash1pt", { ipCountryCode: "PT" }),
      ],
      bids: (dseq) => [
        bidEntry(dseq, "akash1be", "100"),
        bidEntry(dseq, "akash1pt", "900"),
      ],
    });

    const out = await makeAdapter(h.fetchImpl).provision({
      env: "shared",
      spec: { ...SPEC, placement: { requiredCountryCodes: ["PT"] } },
    });

    expect(out.state).toBe("active");
    // The cheaper Belgian bid would have won on price alone; the requirement filtered it.
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1pt" }]);
  });

  /**
   * The requirement must be inert when undeclared, or this feature changes placement for the
   * whole fleet the moment it ships.
   */
  it("leaves placement unchanged when the spec declares no requirement", async () => {
    const h = harness({
      providers: [
        providerEntry("akash1be", { ipCountryCode: "BE" }),
        providerEntry("akash1pt", { ipCountryCode: "PT" }),
      ],
      bids: (dseq) => [
        bidEntry(dseq, "akash1be", "100"),
        bidEntry(dseq, "akash1pt", "900"),
      ],
    });

    await makeAdapter(h.fetchImpl).provision({ env: "shared", spec: SPEC });

    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1be" }]);
  });

  /**
   * REQUIRED_FAILS_CLOSED, and the error must NAME the requirement. An operator reading
   * "none passed provider screening" after a 90s window previously had no way to tell a
   * jurisdiction refusal from a blanked provider allowlist (the `d69e5c29` class).
   */
  it("fails closed and names the requirement when no bid satisfies it", async () => {
    const h = harness({
      providers: [providerEntry("akash1be", { ipCountryCode: "BE" })],
      bids: (dseq) => [bidEntry(dseq, "akash1be", "100")],
    });

    // ONE provision; the rejected promise is asserted twice (awaiting it again does not
    // re-run it), so `h.deletes` below still describes a single deployment.
    const rejected = makeAdapter(h.fetchImpl).provision({
      env: "shared",
      spec: { ...SPEC, placement: { requiredCountryCodes: ["PT"] } },
    });

    await expect(rejected).rejects.toMatchObject({ code: "NO_ELIGIBLE_BIDS" });
    // Both halves matter: the COUNT says which filter refused, the requirement says what it
    // was measured against. Either alone still sends an operator hunting the wrong filter.
    await expect(rejected).rejects.toThrow(/required_country=1/);
    await expect(rejected).rejects.toThrow(/required placement countries: PT/);
    // The deployment is closed so escrow refunds rather than paying for a refused placement.
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
  });

  it("throws NO_BIDS when the bid window elapses without an open bid", async () => {
    const h = harness();
    await expect(
      makeAdapter(h.fetchImpl).provision({ env: "shared", spec: SPEC })
    ).rejects.toMatchObject({ code: "NO_BIDS" });
    // deployment closed (escrow refunds)
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
  });

  it("maps a closed deployment's status and releases via DELETE", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "DELETE") {
        expect(String(url)).toBe(`${BASE}/v1/deployments/42`);
        return jsonResponse({ data: { success: true } });
      }
      return jsonResponse({
        data: { deployment: { state: "closed" }, leases: [] },
      });
    });

    const adapter = makeAdapter(fetchImpl);
    const status = await adapter.status({ leaseId: "42" });
    expect(status.state).toBe("closed");
    expect(status.endpoints).toEqual([]);
    await expect(adapter.release({ leaseId: "42" })).resolves.toBeUndefined();
  });

  it("updates a known deployment in place with Console PUT and preserves its handle", async () => {
    let putBody: unknown;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const value = String(url);
      if (value === `${BASE}/v1/deployments/42` && init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse({ data: { dseq: "42" } });
      }
      if (value === `${BASE}/v1/deployments/42`) {
        return jsonResponse({
          data: {
            deployment: { state: "active" },
            leases: [
              {
                state: "active",
                status: { uris: ["updated.prov.akash.pub"] },
              },
            ],
          },
        });
      }
      if (value === "http://updated.prov.akash.pub/version") {
        return jsonResponse({ buildSha: SOURCE_SHA });
      }
      if (value === "http://updated.prov.akash.pub/readyz") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`unhandled ${init?.method ?? "GET"} ${value}`);
    });

    const output = await makeAdapter(fetchImpl).update({
      resourceId: "42",
      env: "candidate-a",
      spec: SPEC,
      expectedSourceSha: SOURCE_SHA,
      idempotencyKey: "durable-controller-key",
    });

    expect(output.leaseId).toBe("42");
    expect(output.state).toBe("active");
    expect(putBody).toMatchObject({ data: { sdl: expect.any(String) } });
    expect(fetchImpl).toHaveBeenCalledWith(
      `${BASE}/v1/deployments/42`,
      expect.objectContaining({ method: "PUT" })
    );
  });

  it("throws HTTP_ERROR with a stable code on non-2xx responses", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "unauthorized" }, 401)
    );

    const err = await makeAdapter(fetchImpl)
      .balances()
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AkashComputeError);
    expect((err as AkashComputeError).code).toBe("HTTP_ERROR");
    expect((err as AkashComputeError).httpStatus).toBe(401);
  });
});

describe("AkashComputeAdapter bid screening", () => {
  it("leases the audited provider over a cheaper provider failing the quality filter", async () => {
    const h = harness({
      providers: [
        providerEntry("akash1zen"),
        // froggy-class: audited on paper, but running an incompatible provider version —
        // it would win on price, take the lease, and fail. NOTE: zero active leases is
        // deliberately NOT the fixture here; see A_BID_IS_NOT_A_POPULARITY_CONTEST
        // (bug.5334) — a provider with no current tenant must still be able to win its
        // first lease, so leaseCount:0 no longer refuses anything.
        providerEntry("akash1froggy", { isValidVersion: false }),
      ],
      bids: (dseq) => [
        bidEntry(dseq, "akash1zen", "900"),
        bidEntry(dseq, "akash1froggy", "50"),
      ],
    });

    await makeAdapter(h.fetchImpl).provision({ env: "t", spec: SPEC });
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1zen" }]);
  });

  it("throws NO_ELIGIBLE_BIDS (and closes) when bids exist but all fail screening", async () => {
    const h = harness({
      providers: [providerEntry("akash1froggy", { isAudited: false })],
      bids: (dseq) => [bidEntry(dseq, "akash1froggy", "50")],
    });

    const err = await makeAdapter(h.fetchImpl)
      .provision({ env: "t", spec: SPEC })
      .catch((e: unknown) => e);

    expect((err as AkashComputeError).code).toBe("NO_ELIGIBLE_BIDS");
    expect((err as AkashComputeError).message).toContain("1");
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
  });

  it("native excluded-bidder evidence survives a roster beyond both downstream caps", async () => {
    const blue = `akash1${"b".repeat(38)}`;
    const other = `akash1${"c".repeat(38)}`;
    const filler = Array.from(
      { length: 90 },
      (_, i) => `akash1${String(i).padStart(38, "0")}`
    );
    const h = harness({
      providers: [
        ...filler.map((p) => providerEntry(p, { isAudited: false })),
        providerEntry(blue),
      ],
      bids: (dseq) => [
        ...filler.map((p) => bidEntry(dseq, p, "100")),
        bidEntry(dseq, blue, "100"),
      ],
    });
    const nativeError: unknown = await makeAdapter(h.fetchImpl)
      .allocateAndLease({
        spec: SPEC,
        excludedProviders: new Set([blue, other]),
      })
      .catch((error: unknown) => error);
    expect(nativeError).toBeInstanceOf(AkashComputeError);
    if (!(nativeError instanceof AkashComputeError))
      throw new Error("missing native refusal");
    // Real native writer over Console responses, not a fabricated refusal string.
    expect(nativeError.message).toContain(`[excluded-bidders-v1:["${blue}"]]`);
    expect(nativeError.message).not.toContain(`"${other}"`);
    expect(nativeError.message.length).toBeLessThan(2000);
    expect(h.createBodies).toHaveLength(1);
    expect(h.leased).toEqual([]);
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    const payer = new ActuatorPayer({
      actuatorUrl: "http://actuator",
      token: "test-token",
      fetchImpl: async () =>
        jsonResponse(
          { code: "provider_rejected", message: nativeError.message },
          422
        ),
    });
    const projected: unknown = await payer
      .create({
        cogniKey: "native-roster",
        environment: "preview",
        identity: {
          nodeId: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
          compositeUid: "native-roster",
          compositeGeneration: 1,
        },
        spec: SPEC,
      })
      .catch((error: unknown) => error);
    expect(projected).toBeInstanceOf(PayerError);
    if (!(projected instanceof PayerError))
      throw new Error("payer refused no error");
    expect(projected.message).toContain(`[excluded-bidders-v1:["${blue}"]]`);
    expect(projected.message.length).toBeLessThanOrEqual(2000);
  });

  it.each([
    0, 16, 17,
  ])("native excluded-bidder summary is complete or explicit overflow: %i", async (count) => {
    const providers = Array.from(
      { length: Math.max(count, 1) },
      (_, i) => `akash1${String(i).padStart(38, "0")}`
    );
    const h = harness({
      providers: providers.map((p) => providerEntry(p, { isAudited: false })),
      bids: (dseq) => providers.map((p) => bidEntry(dseq, p, "100")),
    });
    const error: unknown = await makeAdapter(h.fetchImpl)
      .allocateAndLease({
        spec: SPEC,
        excludedProviders: new Set(providers.slice(0, count)),
      })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(AkashComputeError);
    if (!(error instanceof AkashComputeError))
      throw new Error("missing native refusal");
    expect(error.message).toContain(
      `[excluded-bidders-v1:${count > 16 ? "overflow" : JSON.stringify(providers.slice(0, count))}]`
    );
    expect(error.message.length).toBeLessThan(2000);
    expect(h.leased).toEqual([]);
    expect(h.deletes).toHaveLength(1);
  });

  it("excludes a blacklisted provider (3 strikes in outcome history)", async () => {
    const h = harness({
      providers: [providerEntry("akash1struck"), providerEntry("akash1clean")],
      bids: (dseq) => [
        bidEntry(dseq, "akash1struck", "50"),
        bidEntry(dseq, "akash1clean", "900"),
      ],
    });
    const preset = new Map<string, ProviderOutcomeStats>([
      [
        "akash1struck",
        { successes: 0, failures: 3, lastFailureAtMs: Date.now() },
      ],
    ]);

    await makeAdapter(h.fetchImpl, {
      outcomeStore: memStore(preset).store,
    }).provision({ env: "t", spec: SPEC });

    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1clean" }]);
  });

  it("survives a failed provider-metadata read (signedBy stays the hard gate)", async () => {
    const h = harness({
      bids: (dseq) => [bidEntry(dseq, "akash1solo", "100")],
    });
    const base = h.fetchImpl;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url) === `${BASE}/v1/providers`) {
        return jsonResponse({ error: "boom" }, 500);
      }
      return base(url as never, init);
    });

    await makeAdapter(fetchImpl).provision({ env: "t", spec: SPEC });
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1solo" }]);
  });
});

describe("AkashComputeAdapter preferredProviders", () => {
  const providers = [
    providerEntry("akash1preferred"),
    providerEntry("akash1stranger"),
    providerEntry("akash1pricier"),
  ];

  it("leases the preferred provider over a cheaper stranger", async () => {
    const h = harness({
      providers,
      bids: (dseq) => [
        bidEntry(dseq, "akash1stranger", "100"),
        bidEntry(dseq, "akash1preferred", "900"),
      ],
    });
    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 1000,
      preferredProviders: ["akash1preferred"],
    }).provision({ env: "t", spec: SPEC });
    expect(h.leased.map((l) => l.provider)).toEqual(["akash1preferred"]);
  });

  it("waits past a stranger-only wave and takes the preferred bid on a later poll", async () => {
    const h = harness({
      providers,
      bids: (dseq, wave) =>
        wave === 0
          ? [bidEntry(dseq, "akash1stranger", "100")]
          : [
              bidEntry(dseq, "akash1stranger", "100"),
              bidEntry(dseq, "akash1preferred", "900"),
            ],
    });
    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 60_000,
      preferredProviders: ["akash1preferred"],
    }).provision({ env: "t", spec: SPEC });
    expect(h.leased.map((l) => l.provider)).toEqual(["akash1preferred"]);
    expect(h.waves.get("1")).toBeGreaterThanOrEqual(2);
  });

  it("falls back to the best screened stranger when the window closes without a preferred bid", async () => {
    const h = harness({
      providers,
      bids: (dseq) => [
        bidEntry(dseq, "akash1stranger", "100"),
        bidEntry(dseq, "akash1pricier", "500"),
      ],
    });
    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 0,
      preferredProviders: ["akash1preferred"],
    }).provision({ env: "t", spec: SPEC });
    expect(h.leased.map((l) => l.provider)).toEqual(["akash1stranger"]);
  });
});

describe("AkashComputeAdapter bidSettleMs", () => {
  const providers = [
    providerEntry("akash1preferred"),
    providerEntry("akash1stranger"),
    providerEntry("akash1pricier"),
  ];

  it("settles a non-preferred bid after bidSettleMs instead of burning bidTimeoutMs", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness({
        providers,
        bids: (dseq) => [bidEntry(dseq, "akash1stranger", "100")],
      });
      await makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 60_000,
        bidSettleMs: 15_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(h.leased.map((l) => l.provider)).toEqual(["akash1stranger"]);
      expect(now - 1_000_000).toBe(15_000);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("picks a cheaper non-preferred bid that arrives inside the settle window", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness({
        providers,
        bids: (dseq, wave) =>
          wave < 2
            ? [bidEntry(dseq, "akash1pricier", "500")]
            : [
                bidEntry(dseq, "akash1pricier", "500"),
                bidEntry(dseq, "akash1stranger", "100"),
              ],
      });
      await makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 60_000,
        bidSettleMs: 15_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(h.leased.map((l) => l.provider)).toEqual(["akash1stranger"]);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("still takes a preferred bid immediately before bidSettleMs", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness({
        providers,
        bids: (dseq) => [
          bidEntry(dseq, "akash1stranger", "100"),
          bidEntry(dseq, "akash1preferred", "900"),
        ],
      });
      await makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 60_000,
        bidSettleMs: 15_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1preferred"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(h.leased.map((l) => l.provider)).toEqual(["akash1preferred"]);
      expect(now).toBe(1_000_000);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("resets the settle timer if all eligible bids vanish mid-window", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness({
        providers,
        bids: (dseq, wave) => {
          if (wave === 0) return [bidEntry(dseq, "akash1pricier", "500")];
          if (wave === 1) return [];
          if (wave === 2) return [bidEntry(dseq, "akash1pricier", "500")];
          return [
            bidEntry(dseq, "akash1pricier", "500"),
            bidEntry(dseq, "akash1stranger", "100"),
          ];
        },
      });
      await makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 60_000,
        bidSettleMs: 6_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(h.leased.map((l) => l.provider)).toEqual(["akash1stranger"]);
      // Reset at wave 1 (t=3000), re-armed at wave 2 (t=6000), settled at t=12000.
      expect(now - 1_000_000).toBe(12_000);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("returns an eligible bid that arrives right at the bidTimeoutMs deadline", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const h = harness({
        providers,
        bids: (dseq, wave) =>
          wave < 2 ? [] : [bidEntry(dseq, "akash1stranger", "100")],
      });
      await makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 6_000,
        bidSettleMs: 15_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(h.leased.map((l) => l.provider)).toEqual(["akash1stranger"]);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("clamps bidSettleMs to [0, bidTimeoutMs]", async () => {
    let now = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const hNeg = harness({
        providers,
        bids: (dseq) => [bidEntry(dseq, "akash1stranger", "100")],
      });
      await makeAdapter(hNeg.fetchImpl, {
        bidTimeoutMs: 60_000,
        bidSettleMs: -5_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(now - 1_000_000).toBe(0);

      now = 2_000_000;
      const hOver = harness({
        providers,
        bids: (dseq) => [bidEntry(dseq, "akash1stranger", "100")],
      });
      await makeAdapter(hOver.fetchImpl, {
        bidTimeoutMs: 9_000,
        bidSettleMs: 50_000,
        bidPollIntervalMs: 3_000,
        preferredProviders: ["akash1offline"],
        sleepImpl: async (ms) => {
          now += ms;
        },
      }).provision({ env: "t", spec: SPEC });
      expect(now - 2_000_000).toBe(9_000);
    } finally {
      dateSpy.mockRestore();
    }
  });
});

describe("AkashComputeAdapter allowedProviders", () => {
  const allowed = "akash16yr3wxt97ae045a06kr3ycde9srcgpg8syjxxm";
  const stranger = "akash1froggy";

  it("leases only the reachable operator-allowed provider", async () => {
    const h = harness({
      providers: [providerEntry(allowed), providerEntry(stranger)],
      bids: (dseq) => [
        bidEntry(dseq, stranger, "1"),
        bidEntry(dseq, allowed, "900"),
      ],
    });

    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 0,
      allowedProviders: [allowed],
    }).provision({ env: "t", spec: SPEC });

    expect(h.leased).toEqual([{ dseq: "1", provider: allowed }]);
  });

  // story.5050: `[]` is TRUTHY, so the old `config.allowedProviders ? new Set(...)` turned an
  // empty list into an empty Set == "no provider is permitted" and refused every bid in
  // silence. An empty pin is now NO pin, which is the whole point of retiring the allowlist
  // as a gate — an unset/blanked AKASH_ALLOWED_PROVIDERS must place, not close the auction.
  it("treats an EMPTY allowedProviders list as no pin and leases the best screened bid", async () => {
    const h = harness({
      providers: [providerEntry(allowed), providerEntry(stranger)],
      bids: (dseq) => [bidEntry(dseq, stranger, "1")],
    });

    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 0,
      allowedProviders: [],
    }).provision({ env: "t", spec: SPEC });

    expect(h.leased).toEqual([{ dseq: "1", provider: stranger }]);
  });

  it("fails closed without leasing a fallback when no allowed provider bids", async () => {
    const h = harness({
      providers: [providerEntry(allowed), providerEntry(stranger)],
      bids: (dseq) => [bidEntry(dseq, stranger, "1")],
    });

    await expect(
      makeAdapter(h.fetchImpl, {
        bidTimeoutMs: 0,
        allowedProviders: [allowed],
      }).provision({ env: "t", spec: SPEC })
    ).rejects.toMatchObject({ code: "NO_ELIGIBLE_BIDS" });
    expect(h.leased).toEqual([]);
    expect(h.deletes).toHaveLength(1);
  });
});

describe("AkashComputeAdapter caller allowProviders (task.5405)", () => {
  const allowed = "akash16yr3wxt97ae045a06kr3ycde9srcgpg8syjxxm";
  const other = "akash1v0f04wr3tkh9uf43q9eqfd0whpfeu8qevlq99h";
  const stranger = "akash1froggy";
  const harnessWith = () =>
    harness({
      providers: [
        providerEntry(allowed),
        providerEntry(other),
        providerEntry(stranger),
      ],
      bids: (dseq) => [
        bidEntry(dseq, stranger, "1"),
        bidEntry(dseq, other, "500"),
        bidEntry(dseq, allowed, "900"),
      ],
    });

  it("with NO operator pin the caller list is the pin: only a listed provider can win", async () => {
    const h = harnessWith();
    await makeAdapter(h.fetchImpl, { bidTimeoutMs: 0 }).allocateAndLease({
      spec: SPEC,
      allowedProviders: new Set([allowed]),
    });
    expect(h.leased).toEqual([{ dseq: "1", provider: allowed }]);
  });

  it("with an operator pin the caller list only NARROWS: a caller-listed provider outside the pin never wins", async () => {
    const h = harnessWith();
    await makeAdapter(h.fetchImpl, {
      bidTimeoutMs: 0,
      allowedProviders: [allowed, other],
    }).allocateAndLease({
      spec: SPEC,
      allowedProviders: new Set([other, stranger]),
    });
    expect(h.leased).toEqual([{ dseq: "1", provider: other }]);
  });

  it("providerPinRefusal names an unsatisfiable list BEFORE anything is paid, and is undefined otherwise", () => {
    const h = harnessWith();
    const adapter = makeAdapter(h.fetchImpl, {
      allowedProviders: [allowed],
    });
    expect(adapter.providerPinRefusal(new Set([stranger]))).toMatch(
      /share no provider/
    );
    expect(adapter.providerPinRefusal(new Set([allowed, stranger]))).toBe(
      undefined
    );
    expect(
      makeAdapter(h.fetchImpl, {}).providerPinRefusal(new Set([stranger]))
    ).toBe(undefined);
    expect(h.leased).toEqual([]);
  });
});

describe("AkashComputeAdapter boot SLO", () => {
  const providers = [
    providerEntry("akash1first"),
    providerEntry("akash1second"),
    providerEntry("akash1third"),
  ];
  const threeBids = (dseq: string) => [
    bidEntry(dseq, "akash1first", "100"),
    bidEntry(dseq, "akash1second", "200"),
    bidEntry(dseq, "akash1third", "300"),
  ];

  it.each([
    ["status_unavailable", { statusAvailable: false }, false],
    ["no_endpoint", { endpoints: () => [] }, true],
    ["version_unavailable", { serving: () => false }, true],
    ["source_mismatch", { versionSha: () => "b".repeat(40) }, false],
    ["readiness_unavailable", { ready: () => false }, false],
  ] as const)("classifies a %s boot timeout without leaking probe data", async (stage, probe, providerFailure) => {
    const { records, store } = memStore();
    const h = harness({
      providers: [providerEntry("akash1only")],
      bids: (dseq) => [bidEntry(dseq, "akash1only", "100")],
      ...probe,
    });

    const error = await makeAdapter(h.fetchImpl, {
      bootSloMs: 0,
      outcomeStore: store,
    })
      .provisionWithAllocation(
        {
          env: "t",
          spec: SPEC,
          expectedSourceSha: SOURCE_SHA,
          idempotencyKey: "receipt",
        },
        async () => {}
      )
      .catch((value: unknown) => value);

    expect(error).toMatchObject({
      code: "BOOT_SLO_TIMEOUT",
      bootFailureStage: stage,
    });
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    expect(records.map((record) => record.outcome)).toEqual(
      providerFailure ? ["slo_timeout"] : []
    );
  });

  it("closes the lease, records the strike, and boots on the next screened provider", async () => {
    // dseq 1 (akash1first) never serves; dseq 2 (akash1second) serves immediately.
    const h = harness({
      providers,
      bids: threeBids,
      serving: (host) => host.startsWith("d2."),
    });
    const { records, store } = memStore();

    const out = await makeAdapter(h.fetchImpl, {
      bootSloMs: 0,
      outcomeStore: store,
    }).provision({ env: "t", spec: SPEC });

    expect(h.leased).toEqual([
      { dseq: "1", provider: "akash1first" },
      { dseq: "2", provider: "akash1second" },
    ]);
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    expect(out.leaseId).toBe("2");
    expect(records).toEqual([
      expect.objectContaining({
        providerAccount: "akash1first",
        outcome: "slo_timeout",
        leaseId: "1",
      }),
      expect.objectContaining({
        providerAccount: "akash1second",
        outcome: "boot_ok",
        leaseId: "2",
      }),
    ]);
  });

  it("closes and fails immediately when application readiness is unhealthy", async () => {
    const h = harness({
      providers,
      bids: threeBids,
      serving: () => true,
      ready: (host) => host.startsWith("d2."),
    });
    const { records, store } = memStore();

    const error = await makeAdapter(h.fetchImpl, {
      bootSloMs: 0,
      outcomeStore: store,
    })
      .provision({ env: "t", spec: SPEC })
      .catch((value: unknown) => value);

    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1first" }]);
    expect(error).toMatchObject({
      code: "BOOT_SLO_TIMEOUT",
      bootFailureStage: "readiness_unavailable",
    });
    expect(records).toEqual([]);
  });

  it("gives up with a terminal BOOT_SLO_TIMEOUT after the provider attempt cap", async () => {
    const h = harness({
      providers,
      bids: threeBids,
      serving: () => false,
    });
    const { records, store } = memStore();

    const err = await makeAdapter(h.fetchImpl, {
      bootSloMs: 0,
      outcomeStore: store,
    })
      .provision({ env: "t", spec: SPEC })
      .catch((e: unknown) => e);

    expect((err as AkashComputeError).code).toBe("BOOT_SLO_TIMEOUT");
    expect((err as AkashComputeError).message).toContain("akash1first");
    expect((err as AkashComputeError).message).toContain("akash1third");
    // every failed deployment was closed (escrow refunds) and every strike recorded
    expect(h.deletes).toEqual([
      `${BASE}/v1/deployments/1`,
      `${BASE}/v1/deployments/2`,
      `${BASE}/v1/deployments/3`,
    ]);
    expect(records.map((r) => [r.providerAccount, r.outcome])).toEqual([
      ["akash1first", "slo_timeout"],
      ["akash1second", "slo_timeout"],
      ["akash1third", "slo_timeout"],
    ]);
  });

  it("keeps polling status through transient read failures inside the SLO window", async () => {
    let statusCalls = 0;
    const h = harness({
      providers: [providerEntry("akash1p")],
      bids: (dseq) => [bidEntry(dseq, "akash1p", "5")],
    });
    const base = h.fetchImpl;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (/\/v1\/deployments\/\d+$/.test(String(url))) {
        statusCalls++;
        if (statusCalls === 1) return jsonResponse({ error: "boom" }, 500);
      }
      return base(url as never, init);
    });

    const out = await makeAdapter(fetchImpl).provision({
      env: "t",
      spec: SPEC,
    });
    expect(out.state).toBe("active");
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("AkashComputeAdapter failure containment", () => {
  it("adopts exactly one deployment created beyond a durable allocation cursor", async () => {
    let listWave = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const u = String(url);
      if (u.includes("/v1/deployments?skip=0&limit=100")) {
        listWave++;
        const dseqs = listWave === 1 ? ["40", "41"] : ["40", "41", "42"];
        return jsonResponse({
          data: {
            deployments: dseqs.map((dseq) => ({
              deployment: { id: { dseq }, state: "active" },
              leases: [],
            })),
            pagination: { hasMore: false },
          },
        });
      }
      if (u === `${BASE}/v1/deployments/42`) {
        return jsonResponse({
          data: {
            deployment: { id: { dseq: "42" }, state: "active" },
            leases: [],
          },
        });
      }
      throw new Error(`unhandled ${u}`);
    });
    const adapter = makeAdapter(fetchImpl);
    const cursor = await adapter.allocationCursor();
    expect(cursor).toBe("41");
    await expect(adapter.findAllocationSince(cursor)).resolves.toMatchObject({
      outcome: "adopted",
      output: { leaseId: "42", state: "pending" },
    });
  });

  it("reports ambiguity when more than one LIVE deployment exists beyond the allocation cursor", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          deployments: ["42", "43"].map((dseq) => ({
            deployment: { id: { dseq }, state: "active" },
            leases: [],
          })),
          pagination: { hasMore: false },
        },
      })
    );
    await expect(
      makeAdapter(fetchImpl).findAllocationSince("41")
    ).resolves.toEqual({ outcome: "ambiguous", dseqs: ["42", "43"] });
  });

  // bug.5192. The old signature answered `null` here, which the actuator could only read as
  // "a paid allocation may exist and was not found" — an unresolvable state that held the
  // WALLET-WIDE writer slot forever. Nothing live beyond the baseline means nothing is
  // billing, and that is a settled fact, not an unknown.
  it("reports `settled` — never an unresolvable null — when nothing is live beyond the cursor", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          deployments: [
            { deployment: { id: { dseq: "41" }, state: "active" }, leases: [] },
          ],
          pagination: { hasMore: false },
        },
      })
    );
    await expect(
      makeAdapter(fetchImpl).findAllocationSince("41")
    ).resolves.toEqual({ outcome: "settled" });
  });

  it("treats a CLOSED deployment beyond the cursor as settled, not as live spend", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        data: {
          deployments: [
            { deployment: { id: { dseq: "42" }, state: "closed" }, leases: [] },
          ],
          pagination: { hasMore: false },
        },
      })
    );
    await expect(
      makeAdapter(fetchImpl).findAllocationSince("41")
    ).resolves.toEqual({ outcome: "settled" });
  });

  it("closes the deployment when the create response omits the manifest", async () => {
    const deletes: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u === `${BASE}/v1/providers`) return jsonResponse([]);
      if (u.endsWith("/v1/deployments") && init?.method === "POST") {
        // dseq present (escrow on-chain) but manifest missing → must refund, not strand.
        return jsonResponse({ data: { dseq: "55" } });
      }
      if (init?.method === "DELETE") {
        deletes.push(u);
        return jsonResponse({ data: { success: true } });
      }
      return jsonResponse({ data: [] });
    });

    const err = await makeAdapter(fetchImpl)
      .provision({ env: "t", spec: SPEC })
      .catch((e: unknown) => e);

    expect((err as AkashComputeError).code).toBe("UNEXPECTED_SHAPE");
    expect((err as AkashComputeError).message).toContain("55");
    expect(deletes).toEqual([`${BASE}/v1/deployments/55`]);
  });

  it("never fails a provision because the outcome store is down", async () => {
    const h = harness({
      providers: [providerEntry("akash1p")],
      bids: (dseq) => [bidEntry(dseq, "akash1p", "5")],
    });
    const brokenStore: ProviderOutcomeStore = {
      record: async () => {
        throw new Error("db down");
      },
      stats: async () => {
        throw new Error("db down");
      },
    };

    const out = await makeAdapter(h.fetchImpl, {
      outcomeStore: brokenStore,
    }).provision({ env: "t", spec: SPEC });
    expect(out.state).toBe("active");
  });

  it("never echoes raw response bodies or parsed provider messages in HTTP_ERROR", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          '{"message":"invalid manifest","echo":"AUTH_SECRET=supersecret"}',
          {
            status: 422,
            statusText: "Unprocessable Entity",
          }
        )
    );
    const err = await makeAdapter(fetchImpl)
      .balances()
      .catch((e: unknown) => e);
    const msg = (err as AkashComputeError).message;
    expect(msg).toContain("422");
    expect(msg).not.toContain("invalid manifest");
    expect(msg).not.toContain("supersecret");
    // Key NAMES are schema, not data — they cannot carry an SDL or a secret, and they are what
    // makes a 422 diagnosable at all (bug.5247).
    expect(msg).toContain("keys=echo,message");
  });

  it("names an identifier-shaped Console error code without echoing its prose (bug.5247)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          '{"code":"INVALID_SDL","message":"service web: resources changed, AUTH_SECRET=supersecret"}',
          { status: 422, statusText: "Unprocessable Entity" }
        )
    );
    const err = await makeAdapter(fetchImpl)
      .balances()
      .catch((e: unknown) => e);
    const msg = (err as AkashComputeError).message;
    expect(msg).toContain("422");
    expect(msg).toContain("code=INVALID_SDL");
    expect(msg).not.toContain("resources changed");
    expect(msg).not.toContain("supersecret");
  });

  it("takes nothing from a prose-valued allowlist field or a non-JSON body (bug.5247)", async () => {
    // `error` is allowlisted, but this value is a sentence — prose, not an enum.
    const prose = vi.fn<typeof fetch>(
      async () =>
        new Response(
          '{"error":"the SDL for web is invalid, token=supersecret"}',
          {
            status: 422,
          }
        )
    );
    const proseErr = await makeAdapter(prose)
      .balances()
      .catch((e: unknown) => e);
    expect((proseErr as AkashComputeError).message).not.toContain(
      "supersecret"
    );
    expect((proseErr as AkashComputeError).message).toContain("keys=error");

    const html = vi.fn<typeof fetch>(
      async () =>
        new Response("<html>gateway error supersecret</html>", { status: 502 })
    );
    const htmlErr = await makeAdapter(html)
      .balances()
      .catch((e: unknown) => e);
    expect((htmlErr as AkashComputeError).message).toBe(
      "Console request failed with HTTP 502"
    );
  });
});

describe("AkashComputeAdapter funding refusal (bug.5685)", () => {
  const withBody = (body: string, status: number) =>
    vi.fn<typeof fetch>(async () => new Response(body, { status }));
  const refusal = async (body: string, status: number) =>
    (await makeAdapter(withBody(body, status))
      .balances()
      .catch((e: unknown) => e)) as AkashComputeError;

  it("takes a structured providerCode ONLY from an allowlisted code on a 402, never from the message", async () => {
    for (const code of ["insufficient_balance", "payment_required"])
      expect(
        (await refusal(JSON.stringify({ code, message: "x" }), 402))
          .providerCode
      ).toBe(code);
    // another code, no code, prose in the message only: no providerCode
    expect(
      (await refusal('{"code":"card_declined"}', 402)).providerCode
    ).toBeUndefined();
    expect(
      (await refusal('{"message":"insufficient_balance"}', 402)).providerCode
    ).toBeUndefined();
    expect((await refusal("not json", 402)).providerCode).toBeUndefined();
    // the same code on any other status is not a funding refusal
    expect(
      (await refusal('{"code":"insufficient_balance"}', 422)).providerCode
    ).toBeUndefined();
    expect(
      (await refusal('{"code":"insufficient_balance"}', 500)).providerCode
    ).toBeUndefined();
  });

  it("a 402 at the DEPLOYMENT POST surfaces providerCode with no rollback (nothing opened)", async () => {
    const h = harness({ providers: [providerEntry("akash1zen")] });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) =>
      String(url) === `${BASE}/v1/deployments` && init?.method === "POST"
        ? jsonResponse({ code: "insufficient_balance" }, 402)
        : h.fetchImpl(url, init)
    );
    const err = (await makeAdapter(fetchImpl)
      .allocateAndLease({ spec: SPEC })
      .catch((e: unknown) => e)) as AkashComputeError;
    expect(err).toBeInstanceOf(AkashComputeError);
    expect(err.httpStatus).toBe(402);
    expect(err.providerCode).toBe("insufficient_balance");
    expect(err.rolledBackDseq).toBeUndefined();
    expect(h.deletes).toEqual([]);
  });

  it("a 402 at the LEASE POST is wrapped by the verified close: no providerCode, rolledBackDseq set", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
    });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) =>
      String(url) === `${BASE}/v1/leases` && init?.method === "POST"
        ? jsonResponse({ code: "insufficient_balance" }, 402)
        : h.fetchImpl(url, init)
    );
    const err = (await makeAdapter(fetchImpl)
      .allocateAndLease({ spec: SPEC })
      .catch((e: unknown) => e)) as AkashComputeError;
    expect(err.httpStatus).toBe(402);
    expect(err.providerCode).toBeUndefined();
    expect(err.rolledBackDseq).toBe("1");
  });
});

describe("AkashComputeAdapter transaction boundary (task.5095)", () => {
  it("allocates, publishes the handle before leasing, and returns without waiting for boot", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
    });
    const published: string[] = [];

    const result = await makeAdapter(h.fetchImpl, {
      // A boot SLO long enough to hang the test if the transaction path waited for it.
      bootSloMs: 600_000,
    }).allocateAndLease({
      spec: SPEC,
      onAllocated: async (leaseId) => {
        // The handle must be durable BEFORE the lease call: an unrecorded dseq is a
        // deployment nobody can find again.
        expect(h.leased).toEqual([]);
        published.push(leaseId);
      },
    });

    expect(published).toEqual(["1"]);
    expect(result).toEqual({ leaseId: "1", providerAccount: "akash1zen" });
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1zen" }]);
    // No /version or /readyz probe happened: convergence is the caller's problem.
    const probed = h.fetchImpl.mock.calls.some((call) =>
      String(call[0]).includes("/version")
    );
    expect(probed).toBe(false);
  });

  it("preserves a retained allocation after an accepted lease loses its response", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
      loseLeaseResponse: true,
    });
    const published: string[] = [];
    const error = await makeAdapter(h.fetchImpl)
      .allocateAndLease({
        spec: {
          ...SPEC,
          services: SPEC.services.map((service) => ({
            ...service,
            volumes: [
              {
                name: "database",
                sizeMi: 1024,
                mountPath: "/data",
                tier: "nvme",
              },
            ],
          })),
        },
        onAllocated: async (dseq) => {
          published.push(dseq);
        },
      })
      .catch((value: unknown) => value);
    expect(published).toEqual(["1"]);
    expect(h.leased).toEqual([{ dseq: "1", provider: "akash1zen" }]);
    expect(h.deletes).toEqual([]);
    expect(h.createBodies).toHaveLength(1);
    expect(error).toMatchObject({
      code: "ALLOCATION_OUTCOME_UNKNOWN",
      rolledBack: false,
    });
    expect((error as AkashComputeError).rolledBackDseq).toBeUndefined();
  });

  it("preserves retained storage after boot timeout instead of closing and trying another provider", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
      serving: () => false,
    });
    const error = await makeAdapter(h.fetchImpl, {
      bootSloMs: 5,
      bootPollIntervalMs: 1,
      maxProviderAttempts: 3,
    })
      .provision({ env: "test", spec: { ...SPEC, retentionPolicy: "retain" } })
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      code: "ALLOCATION_OUTCOME_UNKNOWN",
      rolledBack: false,
    });
    expect(h.deletes).toEqual([]);
    expect(h.createBodies).toHaveLength(1);
    expect(h.leased).toHaveLength(1);
  });

  it("still verifies and closes a retained deployment rejected before any lease submission", async () => {
    const h = harness({
      providers: [providerEntry("akash1froggy", { isAudited: false })],
      bids: (dseq) => [bidEntry(dseq, "akash1froggy", "50")],
    });
    const error = await makeAdapter(h.fetchImpl)
      .allocateAndLease({ spec: { ...SPEC, retentionPolicy: "retain" } })
      .catch((value: unknown) => value);
    expect(h.leased).toEqual([]);
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    expect(error).toMatchObject({
      code: "NO_ELIGIBLE_BIDS",
      rolledBackDseq: "1",
    });
  });

  it("screens providers on the transaction path and closes the deployment when none qualify", async () => {
    const h = harness({
      providers: [providerEntry("akash1froggy", { isAudited: false })],
      bids: (dseq) => [bidEntry(dseq, "akash1froggy", "50")],
    });

    const error = await makeAdapter(h.fetchImpl)
      .allocateAndLease({ spec: SPEC })
      .catch((e: unknown) => e);

    expect((error as AkashComputeError).code).toBe("NO_ELIGIBLE_BIDS");
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    // A terminal screening refusal also leaves a receipt behind. Before bug.5192 that receipt
    // held the wallet slot forever too; the verified close is what lets it settle.
    expect((error as AkashComputeError).rolledBackDseq).toBe("1");
  });

  it("closes the deployment when the caller cannot persist the allocated handle", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
    });

    const error = await makeAdapter(h.fetchImpl)
      .allocateAndLease({
        spec: SPEC,
        onAllocated: async () => {
          throw new Error("ledger down");
        },
      })
      .catch((e: unknown) => e);

    expect((error as AkashComputeError).code).toBe("UNEXPECTED_SHAPE");
    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    expect(h.leased).toEqual([]);
    // bug.5192: closing is not enough — the caller's receipt still holds the WALLET-WIDE slot
    // and can only settle it against proof. The dseq is reported only after the read-back.
    expect((error as AkashComputeError).rolledBackDseq).toBe("1");
    expect((error as AkashComputeError).rolledBack).toBe(true);
  });

  it("refuses to claim a rollback when the close cannot be VERIFIED", async () => {
    const h = harness({
      providers: [providerEntry("akash1zen")],
      bids: (dseq) => [bidEntry(dseq, "akash1zen", "100")],
      // The DELETE is sent and answers 200, but Console still reads the deployment as active.
      closeIsVerifiable: false,
    });

    const error = await makeAdapter(h.fetchImpl)
      .allocateAndLease({
        spec: SPEC,
        onAllocated: async () => {
          throw new Error("ledger down");
        },
      })
      .catch((e: unknown) => e);

    expect(h.deletes).toEqual([`${BASE}/v1/deployments/1`]);
    // A 200 from DELETE is NOT proof (bug.5189). No proof, no rollback claim: the receipt
    // stays held for the sweeper rather than being cleared over a possibly-live lease.
    expect((error as AkashComputeError).rolledBackDseq).toBeUndefined();
    expect((error as AkashComputeError).rolledBack).toBe(false);
  });

  it("updates an allocated handle in place without waiting for boot", async () => {
    const puts: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const u = String(url);
      if (u === `${BASE}/v1/deployments/42` && init?.method === "PUT") {
        puts.push(
          String(
            (JSON.parse(String(init.body)) as { data: { sdl: string } }).data
              .sdl
          )
        );
        return jsonResponse({ data: {} });
      }
      throw new Error(`unhandled ${init?.method} ${u}`);
    });

    await makeAdapter(fetchImpl, { bootSloMs: 600_000 }).updateAllocated({
      resourceId: "42",
      spec: SPEC,
    });

    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain("ghcr.io/cogni-dao/toks4:sha-abc");
  });
});

describe("Console list pagination contract (task.5132)", () => {
  it("never requests more than Console's documented page cap of 100", async () => {
    // Console's spec: limit "at most 100" (GET /v1/doc). 1000 drew HTTP 400 on every
    // call and silently killed create inside readCursor for three lane activations.
    const requested: number[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/deployments") {
        requested.push(Number(u.searchParams.get("limit")));
        return jsonResponse({
          data: { deployments: [], pagination: { hasMore: false } },
        });
      }
      throw new Error(`unhandled ${u}`);
    });
    const adapter = makeAdapter(fetchImpl);
    await adapter.allocationCursor();
    expect(requested.length).toBeGreaterThan(0);
    for (const l of requested) expect(l).toBeLessThanOrEqual(100);
  });
});

describe("recovery allocation money policy", () => {
  const policy = {
    pricingDenom: "uact" as const,
    pricingAmount: 100 as const,
    initialEscrowUsd: 0.5 as const,
  };
  it("submits native rate policy and proposed deposit field with matching SDL hash; ordinary defaults remain", async () => {
    const h = harness({
      providers: [providerEntry("p1")],
      bids: (dseq) => [
        {
          bid: {
            id: { dseq, gseq: 1, oseq: 1, provider: "p1" },
            state: "open",
            price: { denom: "uact", amount: "67.19422" },
          },
        },
      ],
    });
    const a = makeAdapter(h.fetchImpl, { deployDepositUsd: 4 });
    await a.allocateAndLease({ spec: SPEC, allocationPolicy: policy });
    const submitted = h.createBodies[0]?.data;
    if (!submitted) throw new Error("missing submitted deployment");
    expect(submitted.deposit).toBe(0.5);
    expect(submitted.sdl).toContain("denom: uact");
    expect(submitted.sdl).toContain("amount: 100");
    expect(a.sdlHash(SPEC, policy)).toBe(
      createHash("sha256").update(submitted.sdl).digest("hex")
    );
    expect(a.sdlHash(SPEC)).toBe(
      createHash("sha256")
        .update(
          buildAkashSdl(SPEC, {
            pricingDenom: "uakt",
            pricingAmount: 10000,
            auditors: [AKASH_OVERCLOCK_AUDITOR],
          })
        )
        .digest("hex")
    );
  });
  it.each([
    ["uact", "100.000000000000000001"],
    ["uakt", "1"],
    ["uact", "-1"],
  ])("cannot lease an out-of-policy bid %s %s", async (denom, amount) => {
    const h = harness({
      providers: [providerEntry("p1")],
      bids: (dseq) => [
        {
          bid: {
            id: { dseq, provider: "p1" },
            state: "open",
            price: { denom, amount },
          },
        },
      ],
    });
    await expect(
      makeAdapter(h.fetchImpl).allocateAndLease({
        spec: SPEC,
        allocationPolicy: policy,
      })
    ).rejects.toBeInstanceOf(AkashComputeError);
    expect(h.leased).toEqual([]);
  });
});
