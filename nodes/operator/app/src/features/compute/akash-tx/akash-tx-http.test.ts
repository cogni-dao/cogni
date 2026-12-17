// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@features/compute/akash-tx/akash-tx-http.test`
 * Purpose: Pin the private actuator wire contract — authentication, strict schemas, and the
 *   stable code→status mapping a Crossplane composition will branch on.
 * Scope: Dispatcher unit tests plus one real socket round-trip through the server factory.
 *   Does NOT reach the Akash Console or a database.
 * Invariants: no unauthenticated mutation may ever reach the actuator; no migration state may
 *   ever refuse one (task.5135).
 * Side-effects: IO (one loopback HTTP server on an ephemeral port)
 * Links: ./akash-tx-http, @contracts/compute.akash-tx.v1, task.5095
 * @internal
 */

import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { AkashTxActuatorPort } from "@/ports";
import { AkashTxError } from "@/ports";

import {
  createAkashTxActuatorServer,
  createAkashTxDispatcher,
} from "./akash-tx-http";

const TOKEN = "test-token";
const AUTH = `Bearer ${TOKEN}`;

/** The RELEASE step, as it travels on an OBSERVE. Never on a mutation (task.5135). */
const MIGRATION_STEP = {
  profile: "cogni-node-app-v1",
  bundleDigest: `sha256:${"a".repeat(64)}`,
  image: `ghcr.io/cogni-dao/toks9@sha256:${"b".repeat(64)}`,
  doltgres: false,
};

const IDENTITY = {
  nodeId: "2f8b7a10-4c6e-4a7b-9d31-1c2e3f4a5b60",
  compositeUid: "8e5d4c3b-2a19-4f08-b7c6-5d4e3f2a1b09",
  compositeGeneration: 3,
};

const VALID_CREATE = {
  cogniKey: "candidate-a/toks9/1",
  environment: "candidate-a",
  identity: IDENTITY,
  spec: {
    name: "toks9",
    services: [
      {
        name: "app",
        image: "ghcr.io/cogni-dao/toks9:sha-abc",
        cpuUnits: 0.5,
        memoryMi: 512,
        storageMi: 1024,
      },
    ],
  },
};

function stubActuator(
  overrides: Partial<AkashTxActuatorPort> = {}
): AkashTxActuatorPort {
  return {
    observe: async () => ({ found: false }),
    create: async () => ({
      externalName: "7001",
      state: "pending",
      endpoints: [],
      replayed: false,
      recovered: false,
    }),
    update: async () => ({
      externalName: "7001",
      state: "active",
      endpoints: [],
    }),
    delete: async () => {},
    // The sweeper is a scheduled operation, never an HTTP route: the dispatcher must expose
    // no path that reaches it, which the route-surface assertions below pin.
    sweepStaleAllocations: async () => ({
      scanned: 0,
      rolledBack: 0,
      adopted: 0,
      held: 0,
    }),
    leaseLogSources: async () => ({ sources: [], token: "", ttlSeconds: 0 }),
    ...overrides,
  };
}

function dispatcherFor(actuator: AkashTxActuatorPort) {
  return createAkashTxDispatcher({ actuator, token: TOKEN });
}

describe("akash-tx account_unfunded wire (bug.5685)", () => {
  it("is a retryable 409 that carries nothingBilling: true on the wire", async () => {
    const dispatch = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError(
            "account_unfunded",
            "Console request failed with HTTP 402 (code=insufficient_balance)",
            undefined,
            true
          );
        },
      })
    );
    const res = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "account_unfunded",
      nothingBilling: true,
    });
  });
});

describe("akash-tx create excludeProviders (task.5400)", () => {
  const BLUE = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
  const create = async (
    extra: Record<string, unknown>
  ): Promise<{ status: number; received: Record<string, unknown>[] }> => {
    const received: Record<string, unknown>[] = [];
    const dispatch = dispatcherFor(
      stubActuator({
        create: async (input) => {
          received.push(input as unknown as Record<string, unknown>);
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
      })
    );
    const res = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify({ ...VALID_CREATE, ...extra }),
    });
    return { status: res.status, received };
  };

  it("absent: the actuator receives NO excludeProviders key (byte-identical to the old wire)", async () => {
    const { status, received } = await create({});
    expect(status).toBe(200);
    expect(received).toHaveLength(1);
    expect("excludeProviders" in (received[0] ?? {})).toBe(false);
  });

  it("present: the actuator receives exactly the list", async () => {
    const { status, received } = await create({ excludeProviders: [BLUE] });
    expect(status).toBe(200);
    expect(received[0]?.excludeProviders).toEqual([BLUE]);
  });

  it("invalid (not an akash1 address, too many, wrong type) is a 400 and nothing reaches the actuator", async () => {
    for (const bad of [
      ["not-an-address"],
      [BLUE.toUpperCase()],
      Array.from(
        { length: 17 },
        (_, i) => `akash1${String(i).padStart(38, "q")}`
      ),
      "akash1",
    ]) {
      const { status, received } = await create({ excludeProviders: bad });
      expect(status).toBe(400);
      expect(received).toHaveLength(0);
    }
  });
});

describe("akash-tx spec.databaseBinding (bug.5670)", () => {
  const send = async (
    route: "create" | "update",
    spec: Record<string, unknown>
  ): Promise<{ status: number; received: Record<string, unknown>[] }> => {
    const received: Record<string, unknown>[] = [];
    const dispatch = dispatcherFor(
      stubActuator({
        create: async (input) => {
          received.push(input.spec as unknown as Record<string, unknown>);
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
        update: async (input) => {
          received.push(input.spec as unknown as Record<string, unknown>);
          return { externalName: "7001", state: "active", endpoints: [] };
        },
      })
    );
    const res = await dispatch({
      method: "POST",
      path: `/v1/akash/${route}`,
      authorization: AUTH,
      body: JSON.stringify({
        ...VALID_CREATE,
        ...(route === "update" ? { externalName: "7001" } : {}),
        spec: { ...VALID_CREATE.spec, ...spec },
      }),
    });
    return { status: res.status, received };
  };

  it.each([
    "create",
    "update",
  ] as const)("%s: the field survives toSpec when present", async (route) => {
    const { status, received } = await send(route, { databaseBinding: "none" });
    expect(status).toBe(200);
    expect(received[0]?.databaseBinding).toBe("none");
  });

  it.each([
    "create",
    "update",
  ] as const)("%s: absent stays absent, so the actuator judges the release as the binder", async (route) => {
    const { status, received } = await send(route, {});
    expect(status).toBe(200);
    expect("databaseBinding" in (received[0] ?? {})).toBe(false);
  });

  it("any value but none is a 400 and nothing reaches the actuator", async () => {
    for (const bad of ["bound", "NONE", "", true, null, ["none"]]) {
      const { status, received } = await send("create", {
        databaseBinding: bad,
      });
      expect(status).toBe(400);
      expect(received).toHaveLength(0);
    }
  });

  it.each([
    "create",
    "update",
  ] as const)("%s: poolsDeclaredByNode survives toSpec when present, and absent stays absent (story.5176)", async (route) => {
    const declared = await send(route, { poolsDeclaredByNode: true });
    expect(declared.status).toBe(200);
    expect(declared.received[0]?.poolsDeclaredByNode).toBe(true);
    const absent = await send(route, {});
    expect("poolsDeclaredByNode" in (absent.received[0] ?? {})).toBe(false);
  });

  it("any poolsDeclaredByNode value but true is a 400 and nothing reaches the actuator", async () => {
    for (const bad of [false, "true", 1, null]) {
      const { status, received } = await send("create", {
        poolsDeclaredByNode: bad,
      });
      expect(status).toBe(400);
      expect(received).toHaveLength(0);
    }
  });
});

describe("akash-tx create allowProviders (task.5405)", () => {
  const A = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
  const create = async (
    extra: Record<string, unknown>
  ): Promise<{ status: number; received: Record<string, unknown>[] }> => {
    const received: Record<string, unknown>[] = [];
    const dispatch = dispatcherFor(
      stubActuator({
        create: async (input) => {
          received.push(input as unknown as Record<string, unknown>);
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
      })
    );
    const res = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify({ ...VALID_CREATE, ...extra }),
    });
    return { status: res.status, received };
  };

  it("absent: the actuator receives NO allowProviders key (byte-identical to the old wire)", async () => {
    const { status, received } = await create({});
    expect(status).toBe(200);
    expect("allowProviders" in (received[0] ?? {})).toBe(false);
  });

  it("present: the actuator receives exactly the list", async () => {
    const { status, received } = await create({ allowProviders: [A] });
    expect(status).toBe(200);
    expect(received[0]?.allowProviders).toEqual([A]);
  });

  it("invalid (empty list, not an akash1 address, more than 16, wrong type) is a 400 and nothing reaches the actuator", async () => {
    for (const bad of [
      [],
      ["not-an-address"],
      [A.toUpperCase()],
      Array.from(
        { length: 17 },
        (_, i) => `akash1${String(i).padStart(38, "q")}`
      ),
      "akash1",
    ]) {
      const { status, received } = await create({ allowProviders: bad });
      expect(status).toBe(400);
      expect(received).toHaveLength(0);
    }
  });
});

describe("akash-tx dispatcher", () => {
  it("prepares a diagnostic from authenticated references without allocating or accepting credentials", async () => {
    const received: unknown[] = [];
    const dispatch = createAkashTxDispatcher({
      token: TOKEN,
      actuator: stubActuator({
        create: async () => {
          throw new Error("diagnostic must not allocate");
        },
      }),
      databaseCellDiagnostic: async (input) => {
        received.push(input);
        return {
          version: 1,
          action: "diagnostic-clone",
          allocationReceiptId: "receipt",
          nodeId: input.identity.nodeId,
          nodeSlug: input.nodeSlug,
          environment: "production",
          provider: "akash",
          providerAccount: "provider",
          dseq: input.externalName,
          failureDomainId: "failure-domain",
          systemIdentifier: "123",
          sourceSha: "a".repeat(40),
          targetBuildSha: "b".repeat(40),
          sourceDatabaseName: "cogni_toks9",
          databaseName: "cogni_toks9_diagnostic",
          replayRole: "replay_toks9_diagnostic",
          connectionLimit: 8,
          statementTimeoutMs: 2000,
          verification: { rows: "1000", sha256: "a".repeat(64) },
          completedAt: "2026-10-15T00:00:00Z",
        };
      },
    });
    const input = {
      cogniKey: "cell/production/toks9/1",
      environment: "production",
      identity: IDENTITY,
      nodeSlug: "toks9",
      budgetProfile: "dedicated-high-throughput-v1",
      externalName: "7001",
    };
    const request = {
      method: "POST",
      path: "/v1/akash/prepare-database-cell-diagnostic",
      authorization: AUTH,
      body: JSON.stringify(input),
    };
    const { authorization: _authorization, ...unauthenticatedRequest } =
      request;
    expect((await dispatch(unauthenticatedRequest)).status).toBe(401);
    expect(
      (
        await dispatch({
          ...request,
          body: JSON.stringify({ ...input, rootPassword: "caller-secret" }),
        })
      ).status
    ).toBe(400);
    expect(received).toHaveLength(0);
    const response = await dispatch(request);
    expect(response.status).toBe(200);
    expect(received).toEqual([input]);
    expect(JSON.stringify(response.body)).not.toContain("Password");
  });
  it("invokes only the owned diagnostic observer after auth and strict reference validation", async () => {
    const received: unknown[] = [];
    const observation = {
      version: 1,
      action: "diagnostic-status",
      nodeId: IDENTITY.nodeId,
      sourceSha: "a".repeat(40),
      targetBuildSha: "b".repeat(40),
      systemIdentifier: "1",
      failureDomainId: "akash:neutral:1",
      parentRolesContained: true,
      parentRuntimeSessions: 0,
      replayRole: "replay_toks9_diagnostic",
      replayConnections: 8,
      connectionLimit: 8,
      cellSubstrate: {
        version: 1 as const,
        scope: "dedicated-cell" as const,
        sourceSha: "a".repeat(40),
        observedAt: "2026-10-15T00:00:00Z",
        ioPressurePct: 0,
        connectionPct: 10,
        memoryHeadroomPct: 80,
        diskHeadroomPct: 80,
      },
      observedAt: "2026-10-15T00:00:00Z",
    };
    const dispatch = createAkashTxDispatcher({
      actuator: stubActuator(),
      token: TOKEN,
      databaseCellDiagnostic: async () => {
        throw Error("observer must not clone");
      },
      databaseCellDiagnosticObserve: async (input) => {
        received.push(input);
        return observation;
      },
    });
    const input = {
      cogniKey: "cell/production/toks9/1",
      environment: "production",
      identity: IDENTITY,
      nodeSlug: "toks9",
      budgetProfile: "dedicated-high-throughput-v1",
      externalName: "7001",
    };
    const request = {
      method: "POST",
      path: "/v1/akash/observe-database-cell-diagnostic",
      authorization: AUTH,
      body: JSON.stringify(input),
    };
    const { authorization: _authorization, ...unauthenticated } = request;
    expect((await dispatch(unauthenticated)).status).toBe(401);
    for (const override of [
      { endpoint: "foreign.example" },
      { rootPassword: "caller-secret" },
      { databaseName: "foreign_db" },
    ])
      expect(
        (
          await dispatch({
            ...request,
            body: JSON.stringify({ ...input, ...override }),
          })
        ).status
      ).toBe(400);
    expect(received).toEqual([]);
    expect(await dispatch(request)).toEqual({ status: 200, body: observation });
    expect(received).toEqual([input]);
    expect((await dispatcherFor(stubActuator())(request)).status).toBe(503);
  });
  it("denies diagnostic preparation when its private executor is unavailable", async () => {
    const response = await dispatcherFor(stubActuator())({
      method: "POST",
      path: "/v1/akash/prepare-database-cell-diagnostic",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: "cell/production/toks9/1",
        environment: "production",
        identity: IDENTITY,
        nodeSlug: "toks9",
        budgetProfile: "dedicated-high-throughput-v1",
        externalName: "7001",
      }),
    });
    expect(response.status).toBe(503);
  });
  it("resolves the current private kit for same-lease cell UPDATE without caller spec or secrets", async () => {
    let kitVersion = "unsealed";
    const versions: string[] = [];
    const dispatch = createAkashTxDispatcher({
      token: TOKEN,
      actuator: stubActuator({
        create: async (input) => {
          versions.push(input.spec.services[0]?.env?.CERT_VERSION ?? "missing");
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
        update: async (input) => {
          expect(input.externalName).toBe("7001");
          versions.push(input.spec.services[0]?.env?.CERT_VERSION ?? "missing");
          return { externalName: "7001", state: "active", endpoints: [] };
        },
      }),
      databaseCellSpec: async () => ({
        ...VALID_CREATE.spec,
        services: VALID_CREATE.spec.services.map((service) => ({
          ...service,
          env: { CERT_VERSION: kitVersion },
        })),
      }),
    });
    const reference = {
      cogniKey: "cell/production/toks9/1",
      environment: "production",
      identity: IDENTITY,
      nodeSlug: "toks9",
      budgetProfile: "dedicated-high-throughput-v1",
    };
    expect(
      (
        await dispatch({
          method: "POST",
          path: "/v1/akash/create-database-cell",
          authorization: AUTH,
          body: JSON.stringify(reference),
        })
      ).status
    ).toBe(200);
    kitVersion = "observed-host-sealed";
    const update = { ...reference, externalName: "7001" };
    expect(
      (
        await dispatch({
          method: "POST",
          path: "/v1/akash/update-database-cell",
          authorization: AUTH,
          body: JSON.stringify(update),
        })
      ).status
    ).toBe(200);
    expect(versions).toEqual(["unsealed", "observed-host-sealed"]);
    expect(
      (
        await dispatch({
          method: "POST",
          path: "/v1/akash/update-database-cell",
          authorization: AUTH,
          body: JSON.stringify({ ...update, tlsPrivateKey: "caller-key" }),
        })
      ).status
    ).toBe(400);
    expect(versions).toHaveLength(2);
  });
  it("delegates a private cell reference through the same create path and refuses caller secrets", async () => {
    let received: unknown;
    const dispatch = createAkashTxDispatcher({
      token: TOKEN,
      actuator: stubActuator({
        create: async (input) => {
          received = input;
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
      }),
      databaseCellSpec: () => VALID_CREATE.spec,
    });
    const input = {
      cogniKey: "cell/production/toks9/1",
      environment: "production",
      identity: IDENTITY,
      nodeSlug: "toks9",
      budgetProfile: "dedicated-high-throughput-v1",
    };
    expect(
      (
        await dispatch({
          method: "POST",
          path: "/v1/akash/create-database-cell",
          authorization: AUTH,
          body: JSON.stringify(input),
        })
      ).status
    ).toBe(200);
    expect(received).toEqual({
      cogniKey: input.cogniKey,
      environment: "production",
      identity: IDENTITY,
      spec: VALID_CREATE.spec,
    });
    for (const override of [
      { rootPassword: "caller-secret" },
      { spec: VALID_CREATE.spec },
    ]) {
      expect(
        (
          await dispatch({
            method: "POST",
            path: "/v1/akash/create-database-cell",
            authorization: AUTH,
            body: JSON.stringify({ ...input, ...override }),
          })
        ).status
      ).toBe(400);
    }
    expect(
      (
        await dispatcherFor(stubActuator())({
          method: "POST",
          path: "/v1/akash/create-database-cell",
          authorization: AUTH,
          body: JSON.stringify(input),
        })
      ).status
    ).toBe(503);
  });
  it("preserves named persistent volumes through strict wire validation", async () => {
    const volumes = [
      {
        name: "pgdata",
        sizeMi: 20480,
        mountPath: "/var/lib/postgresql/data",
        tier: "nvme",
      },
    ];
    let received: unknown;
    const dispatch = dispatcherFor(
      stubActuator({
        create: async (input) => {
          received = input.spec.services[0]?.volumes;
          return {
            externalName: "7001",
            state: "pending",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
      })
    );
    const payload = {
      ...VALID_CREATE,
      spec: {
        ...VALID_CREATE.spec,
        services: [{ ...VALID_CREATE.spec.services[0], volumes }],
      },
    };
    const result = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: `Bearer ${TOKEN}`,
      body: JSON.stringify(payload),
    });
    expect(result.status).toBe(200);
    expect(received).toEqual(volumes);
    for (const invalid of [
      [{ ...volumes[0], mountPath: "/" }],
      [{ ...volumes[0], mountPath: "/data/../etc" }],
      [{ ...volumes[0], sizeMi: 0 }],
      [{ ...volumes[0], tier: "unknown" }],
      [volumes[0], volumes[0]],
    ]) {
      const denied = await dispatch({
        method: "POST",
        path: "/v1/akash/create",
        authorization: `Bearer ${TOKEN}`,
        body: JSON.stringify({
          ...payload,
          spec: {
            ...payload.spec,
            services: [{ ...payload.spec.services[0], volumes: invalid }],
          },
        }),
      });
      expect(denied.status).toBe(400);
    }
  });

  it("refuses to construct without a bearer token", () => {
    expect(() =>
      createAkashTxDispatcher({ actuator: stubActuator(), token: "" })
    ).toThrow(/bearer token/);
  });

  it("rejects an unauthenticated mutation", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: "Bearer nope",
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(401);
  });

  it("answers health without authentication and without provider IO", async () => {
    let observed = 0;
    const dispatch = dispatcherFor(
      stubActuator({
        observe: async () => {
          observed += 1;
          return { found: false };
        },
      })
    );
    const response = await dispatch({ method: "GET", path: "/healthz" });
    expect(response).toEqual({ status: 200, body: { status: "ok" } });
    expect(observed).toBe(0);
  });

  it("creates through the actuator and echoes the typed result", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      externalName: "7001",
      replayed: false,
    });
  });

  it("rejects an unknown key instead of silently ignoring it", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify({ ...VALID_CREATE, deposit: 500 }),
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: "invalid_request" });
  });

  it("rejects a malformed body", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: "not json",
    });
    expect(response.status).toBe(400);
  });

  it("maps a wallet block to 409 and names the owner", async () => {
    const dispatch = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError(
            "wallet_allocation_blocked",
            "another allocation holds the wallet slot",
            "other-key"
          );
        },
      })
    );
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "wallet_allocation_blocked",
      ownerCogniKey: "other-key",
    });
  });

  it("logs every AkashTxError response so a failed op is visible in-cluster (bug.5221)", async () => {
    const warns: Array<{ fields: Record<string, unknown>; msg: string }> = [];
    const dispatch = createAkashTxDispatcher({
      actuator: stubActuator({
        create: async () => {
          throw new AkashTxError(
            "provider_unavailable",
            "Console request failed with HTTP 401"
          );
        },
      }),
      token: TOKEN,
      log: {
        info: () => {},
        warn: (fields: Record<string, unknown>, msg: string) =>
          warns.push({ fields, msg }),
        error: () => {},
      },
    });
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      msg: "akash_tx_http_op_failed",
      fields: {
        path: "/v1/akash/create",
        code: "provider_unavailable",
        causeMessage: "Console request failed with HTTP 401",
      },
    });
  });

  it("logs host-routed serving truth without collapsing an absent probe to false", async () => {
    const infos: Array<{ fields: Record<string, unknown>; msg: string }> = [];
    const dispatch = createAkashTxDispatcher({
      actuator: stubActuator({
        observe: async () => ({
          found: true,
          resource: {
            externalName: "7001",
            state: "active",
            endpoints: ["provider.example:80"],
          },
        }),
      }),
      token: TOKEN,
      log: {
        info: (fields: Record<string, unknown>, msg: string) =>
          infos.push({ fields, msg }),
        warn: () => {},
        error: () => {},
      },
    });
    const expectedSourceSha = "a".repeat(40);
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/observe",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: "xcw:cogni-preview:node-1:0",
        expectedSourceSha,
        publicHost: "node-preview.cognidao.org",
      }),
    });

    expect(response.status).toBe(200);
    expect(infos).toEqual([
      {
        msg: "akash_tx_host_routed_probe_result",
        fields: {
          cogniKey: "xcw:cogni-preview:node-1:0",
          publicHost: "node-preview.cognidao.org",
          expectedSourceSha,
          found: true,
          resourceState: "active",
          endpointCount: 1,
          endpoints: ["provider.example:80"],
          serving: null,
        },
      },
    ]);
  });

  it("maps an unresolved allocation to 409 and an unknown outcome to 502", async () => {
    const unresolved = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError("allocation_unresolved", "unresolved");
        },
      })
    );
    const unknown = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError("outcome_unknown", "unknown");
        },
      })
    );
    const body = JSON.stringify(VALID_CREATE);
    expect(
      (
        await unresolved({
          method: "POST",
          path: "/v1/akash/create",
          authorization: AUTH,
          body,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await unknown({
          method: "POST",
          path: "/v1/akash/create",
          authorization: AUTH,
          body,
        })
      ).status
    ).toBe(502);
  });

  it("maps a rolled-back allocation to a RETRYABLE 409, and exposes no sweep route", async () => {
    // bug.5192: the Composition treats 409 as retryable (`Progressing`) and anything else as
    // Failed. A settled-and-freed receipt is precisely "come back with the same key", so the
    // very next reconcile creates instead of wedging.
    const dispatch = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError("allocation_rolled_back", "settled, retry");
        },
      })
    );
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "allocation_rolled_back",
    });

    // The sweeper is scheduled in the composition root, never reachable over the wire: it
    // settles receipts, and nothing outside this process gets to ask for that.
    for (const path of ["/v1/akash/sweep", "/v1/akash/sweepStaleAllocations"]) {
      expect(
        (
          await dispatch({
            method: "POST",
            path,
            authorization: AUTH,
            body: "{}",
          })
        ).status
      ).toBe(404);
    }
  });

  it("accepts a create that states NO migration at all (task.5135)", async () => {
    // The inverse of the pre-task.5135 assertion, which required the field and 400'd without
    // it. Buying compute has nothing to prove about a database.
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });
    expect(response.status).toBe(200);
  });

  it("accepts an update that states NO migration at all", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/update",
      authorization: AUTH,
      body: JSON.stringify({ ...VALID_CREATE, externalName: "7001" }),
    });
    expect(response.status).toBe(200);
  });

  it("still ACCEPTS the deprecated migration field, and drops it", async () => {
    // Zero-downtime: a Composition rendered before the rematerialize still sends it, and 400ing
    // the whole fleet mid-rollout would be worse than the bug being fixed. It must never reach
    // the actuator.
    let seen: unknown;
    const dispatch = dispatcherFor(
      stubActuator({
        create: async (input) => {
          seen = input;
          return {
            externalName: "7001",
            state: "active",
            endpoints: [],
            replayed: false,
            recovered: false,
          };
        },
      })
    );
    for (const policy of ["Skip", "RequireBeforeTransaction"]) {
      const response = await dispatch({
        method: "POST",
        path: "/v1/akash/create",
        authorization: AUTH,
        body: JSON.stringify({ ...VALID_CREATE, migration: { policy } }),
      });
      expect(response.status).toBe(200);
      expect(seen).not.toHaveProperty("migration");
    }
  });

  it("refuses a deprecated migration policy it does not know", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify({
        ...VALID_CREATE,
        migration: { policy: "TrustMe" },
      }),
    });
    expect(response.status).toBe(400);
  });

  it("carries the release step, its workload and its environment on OBSERVE", async () => {
    let seen: unknown;
    const dispatch = dispatcherFor(
      stubActuator({
        observe: async (input) => {
          seen = input;
          return { found: false, migration: { phase: "running" } };
        },
      })
    );
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/observe",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: VALID_CREATE.cogniKey,
        workload: "toks9",
        environment: "candidate-a",
        migration: MIGRATION_STEP,
      }),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ migration: { phase: "running" } });
    expect(seen).toMatchObject({
      workload: "toks9",
      environment: "candidate-a",
      migration: MIGRATION_STEP,
    });
  });

  it("carries the composite's own verdict on OBSERVE", async () => {
    // bug.5416: the composite is the only party that knows which of its ranked branches won,
    // and it has no log plane of its own. The unpaid tick is its telemetry channel.
    let seen: unknown;
    const dispatch = dispatcherFor(
      stubActuator({
        observe: async (input) => {
          seen = input;
          return { found: false };
        },
      })
    );
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/observe",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: VALID_CREATE.cogniKey,
        composite: { phase: "Failed", failureReason: "MigrationFailed" },
      }),
    });
    expect(response.status).toBe(200);
    expect(seen).toMatchObject({
      composite: { phase: "Failed", failureReason: "MigrationFailed" },
    });
  });

  it("refuses a composite verdict whose reason is not a bounded token", async () => {
    // The bound is the cardinality control: a free-text reason would put a message, a SHA or a
    // lease handle onto a telemetry field. A strict object + pattern rejects it at the edge.
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/observe",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: VALID_CREATE.cogniKey,
        composite: {
          phase: "Failed",
          failureReason: "migration for bundle digest of abc123 failed",
        },
      }),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a release step that names no digest", async () => {
    // The step is a strict object: an under-specified one is a schema error, not a silent pass.
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/observe",
      authorization: AUTH,
      body: JSON.stringify({
        cogniKey: VALID_CREATE.cogniKey,
        migration: { profile: "cogni-node-app-v1" },
      }),
    });
    expect(response.status).toBe(400);
  });

  it("has no status code a migration can reach", async () => {
    // The three migration refusals (409/422/503) are GONE from the error union. A database can
    // no longer answer a paid request at all, so there is nothing left to map.
    const source = readFileSync(
      path.join(__dirname, "akash-tx-http.ts"),
      "utf8"
    );
    const table = source.slice(
      source.indexOf("STATUS_BY_CODE"),
      source.indexOf("export interface AkashTxHttpRequest")
    );
    expect(table).not.toMatch(/migration_/);
  });

  it("404s an unknown operation", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/close-everything",
      authorization: AUTH,
      body: "{}",
    });
    expect(response.status).toBe(404);
  });

  it("requires an external name to delete", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/delete",
      authorization: AUTH,
      body: JSON.stringify({ cogniKey: "k1" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("akash-tx server binding", () => {
  const server = createAkashTxActuatorServer({
    actuator: stubActuator(),
    token: TOKEN,
  });

  afterAll(() => {
    server.close();
  });

  it("serves the dispatcher over a real socket", async () => {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;

    const created = await fetch(`http://127.0.0.1:${port}/v1/akash/create`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify(VALID_CREATE),
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ externalName: "7001" });

    const denied = await fetch(`http://127.0.0.1:${port}/v1/akash/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(VALID_CREATE),
    });
    expect(denied.status).toBe(401);
  });
});

describe("akash-tx identity on the wire (task.5103)", () => {
  it("400s a create that will not name the consuming node", async () => {
    let created = 0;
    const dispatch = dispatcherFor(
      stubActuator({
        create: async () => {
          created += 1;
          throw new Error("unreachable");
        },
      })
    );
    const { identity: _omitted, ...anonymous } = VALID_CREATE;

    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(anonymous),
    });

    expect(response.status).toBe(400);
    // The refusal happens at the wire; the wallet writer is never reached.
    expect(created).toBe(0);
  });

  it("400s an identity whose nodeId is not a uuid", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify({
        ...VALID_CREATE,
        identity: { ...IDENTITY, nodeId: "toks9" },
      }),
    });
    expect(response.status).toBe(400);
  });

  it("maps an identity conflict to a terminal 422, never a retryable 409", async () => {
    const dispatch = dispatcherFor(
      stubActuator({
        create: async () => {
          throw new AkashTxError(
            "identity_conflict",
            "this cogniKey is bound to a different node"
          );
        },
      })
    );

    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/create",
      authorization: AUTH,
      body: JSON.stringify(VALID_CREATE),
    });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({ code: "identity_conflict" });
  });
});

describe("lease-log-sources route (bug.5240)", () => {
  it("dispatches an authorized read and returns the snapshot", async () => {
    const sources = [
      {
        nodeId: "4b06359a-a859-4399-888e-a8c7a6696f7e",
        workload: "poly",
        environment: "candidate-a",
        dseq: "7001",
        gseq: 1,
        oseq: 1,
        providerAccount: "akash1provider",
        providerHostUri: "https://provider.example.com:8443",
        services: ["app", "paper-trader"],
      },
    ];
    const dispatch = dispatcherFor(
      stubActuator({
        leaseLogSources: async (input) => {
          expect(input).toEqual({ environment: "candidate-a" });
          return { sources, token: "jwt", ttlSeconds: 300 };
        },
      })
    );
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/lease-log-sources",
      authorization: `Bearer ${TOKEN}`,
      body: JSON.stringify({ environment: "candidate-a" }),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ token: "jwt", ttlSeconds: 300 });
  });

  it("rejects an unauthenticated read", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/lease-log-sources",
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  it("rejects a malformed input", async () => {
    const dispatch = dispatcherFor(stubActuator());
    const response = await dispatch({
      method: "POST",
      path: "/v1/akash/lease-log-sources",
      authorization: `Bearer ${TOKEN}`,
      body: JSON.stringify({ limit: 0 }),
    });
    expect(response.status).toBe(400);
  });
});

describe("private applied cell registration", () => {
  const input = {
    cogniKey: "fixture-primary",
    nodeId: IDENTITY.nodeId,
    allocationEnvironment: "production",
    manualCutoverPacketSha256: "f".repeat(64),
    readmissionReceiptId: "manual-readmission-fixture",
  };
  it("authenticates and admits references only before reaching the registration capability", async () => {
    const received: unknown[] = [];
    const dispatch = createAkashTxDispatcher({
      actuator: stubActuator(),
      token: TOKEN,
      databaseCellAppliedRegistration: {
        registerApplied: async (value) => {
          received.push(value);
          return [];
        },
      },
    });
    const request = {
      method: "POST",
      path: "/v1/akash/database-cell-binding/register-applied",
      authorization: AUTH,
      body: JSON.stringify(input),
    };
    const { authorization: _authorization, ...unauthenticated } = request;
    expect((await dispatch(unauthenticated)).status).toBe(401);
    expect(
      (
        await dispatch({
          ...request,
          body: JSON.stringify({
            ...input,
            approved: true,
            systemIdentifier: "forged",
          }),
        })
      ).status
    ).toBe(400);
    expect(received).toEqual([]);
    expect((await dispatch(request)).status).toBe(200);
    expect(received).toEqual([input]);
  });
  it("fails closed when the applied evidence capability is unavailable", async () => {
    const dispatch = dispatcherFor(stubActuator());
    expect(
      (
        await dispatch({
          method: "POST",
          path: "/v1/akash/database-cell-binding/register-applied",
          authorization: AUTH,
          body: JSON.stringify(input),
        })
      ).status
    ).toBe(503);
  });
});
