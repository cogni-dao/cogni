// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@scripts/lib/plan-database-recovery-host-rebind`
 * Purpose: Plan reviewed hostname-only probe evidence reattestation.
 * Scope: Pure validation and private stdin/stdout; does not access native hosts or secret stores.
 * Invariants: Ordinary sealing is unchanged; only source-approved plans may reattest;
 * native cluster, credentials and sibling bindings survive; caller performs CAS.
 * Side-effects: IO (CLI only)
 * Links: scripts/ci/secret-materialize.sh
 * @internal
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  recoveryBindingErrorCategory,
  recoveryBindingInputSchema,
  sealRecoveryBinding,
} from "./materialize-database-recovery-binding";

const authorizationSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unarmed"), receipt: z.null() }).strict(),
  z
    .object({
      state: z.literal("armed"),
      // Reviewed source authorization for this read-only evidence operation.
      // This is not an attestation of data migration or producer/source fencing.
      receipt: z
        .object({
          reference: z.string().url(),
        })
        .strict(),
    })
    .strict(),
]);
const planSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,100}$/),
    operation: z.literal("hostname-only-probe-reattestation"),
    nodeId: z.string().uuid(),
    nodeSlug: z.string(),
    environment: z.enum(["candidate-a", "preview", "production"]),
    transition: z.literal("existing-same-identity-to-canonical-host"),
    newHost: z.string().refine(isIPv4),
    machineId: z.string().regex(/^[0-9a-f]{32}$/),
    authorization: authorizationSchema,
  })
  .strict();
export type HostRebindPlan = z.infer<typeof planSchema>;

// Runtime authority is reviewed source, never an environment flag or CLI plan.
// Reviewed authorization is limited to this probe-only operation.
// It never asserts data migration, old-VM retirement or source fencing.
export const reviewedHostRebindPlans: readonly HostRebindPlan[] = [
  {
    id: "operator-production-32gb-rehost-20261021",
    operation: "hostname-only-probe-reattestation",
    nodeId: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
    nodeSlug: "operator",
    environment: "production",
    transition: "existing-same-identity-to-canonical-host",
    newHost: "84.32.244.43",
    machineId: "9e8bb1a5190947e7b7a29f5d1a0d4f71",
    authorization: {
      state: "armed",
      receipt: {
        reference:
          "https://github.com/cogni-dao/cogni/pull/2861#issuecomment-6324746219",
      },
    },
  },
  {
    // bug.5638: candidate-a moved to a new Cherry VM on 2026-11-17 (VPS -> VDS). Same probe-only
    // reattestation as the production rehost above; the receipt quotes the CEO heal instruction.
    id: "operator-candidate-a-16gb-rehost-20261117",
    operation: "hostname-only-probe-reattestation",
    nodeId: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
    nodeSlug: "operator",
    environment: "candidate-a",
    transition: "existing-same-identity-to-canonical-host",
    newHost: "84.32.83.170",
    machineId: "48837aa82fdb4eb0aeb1a74123b0c201",
    authorization: {
      state: "armed",
      receipt: {
        reference:
          "https://github.com/cogni-dao/cogni/pull/3178#issuecomment-6971233184",
      },
    },
  },
  {
    // bug.5689: preview moved to a new Cherry host on 2026-12-21 (6 GB shared VPS 956410 ->
    // 16 GB bare metal 1100887). Same probe-only reattestation as the two rehosts above;
    // the receipt quotes the CEO instruction.
    id: "operator-preview-16gb-rehost-20261221",
    operation: "hostname-only-probe-reattestation",
    nodeId: "4ff8eac1-4eba-4ed0-931b-b1fe4f64713d",
    nodeSlug: "operator",
    environment: "preview",
    transition: "existing-same-identity-to-canonical-host",
    newHost: "188.214.128.142",
    // The move kept the old /etc/machine-id (restored 2026-12-21 23:58Z), so the identity
    // matches the prior binding. Only the host changes.
    machineId: "8f4465edff51405484c8bf10083992fa",
    authorization: {
      state: "armed",
      receipt: {
        reference:
          "https://github.com/cogni-dao/cogni/pull/3285#issuecomment-7930819950",
      },
    },
  },
];

class HostRebindRejection extends Error {
  constructor(readonly category: string) {
    super(category);
  }
}
function requireProof(condition: boolean, category: string): asserts condition {
  if (!condition) throw new HostRebindRejection(category);
}

export function planRecoveryBinding(
  raw: unknown,
  plans: readonly HostRebindPlan[] = reviewedHostRebindPlans,
  now = Date.now()
) {
  const input = recoveryBindingInputSchema.parse(raw);
  try {
    return { bindings: sealRecoveryBinding(input), rebind: null };
  } catch (error) {
    // Preserve every ordinary rejection. Only an otherwise matching prior binding is
    // eligible for a source-reviewed canonical target; never accept a runtime override.
    if (recoveryBindingErrorCategory(error) !== "prior_host") throw error;
  }
  const matches = plans
    .map((p) => planSchema.parse(p))
    .filter(
      (p) =>
        p.nodeId === input.nodeId &&
        p.nodeSlug === input.nodeSlug &&
        p.environment === input.environment &&
        p.newHost === input.expectedHost
    );
  requireProof(matches.length === 1, "rebind_plan_scope");
  const plan = matches[0];
  requireProof(plan !== undefined, "rebind_plan_scope");
  requireProof(plan.authorization.state === "armed", "rebind_plan_unarmed");
  // Narrow the discriminated union for the safe receipt below.
  if (plan.authorization.state !== "armed")
    throw new HostRebindRejection("rebind_plan_unarmed");
  requireProof(input.machineId === plan.machineId, "rebind_plan_identity");
  const observedAt = Date.parse(input.observation.observedAt);
  requireProof(
    observedAt >= now - 120_000 && observedAt <= now + 5_000,
    "rebind_native_stale"
  );
  const prior = input.existingBindings.find(
    (b) => b.nodeId === input.nodeId && b.environment === input.environment
  );
  requireProof(prior !== undefined, "rebind_prior_missing");
  const oldUrl = new URL(prior.dsn);
  // The prior hostname is evidence to refresh, not destination authority. The
  // reviewed target plus native/recorded physical identity remain mandatory.
  requireProof(oldUrl.hostname !== plan.newHost, "rebind_prior_host");
  oldUrl.hostname = plan.newHost;
  // Exact normalized URL equality retains password, protocol, port, role, DB,
  // query and fragment. No credentials are accepted from the source plan.
  requireProof(
    oldUrl.href === new URL(input.dsn).href,
    "rebind_credentials_or_url"
  );
  // Run ALL existing guards again, changing only the explicitly authorized host.
  // In particular prior PG identity must equal both local and TCP identities.
  const bindings = sealRecoveryBinding({
    ...input,
    existingBindings: input.existingBindings.map((b) =>
      b === prior ? { ...b, dsn: input.dsn } : b
    ),
  });
  return {
    bindings,
    rebind: {
      planId: plan.id,
      planSha256: createHash("sha256")
        .update(JSON.stringify(plan))
        .digest("hex"),
      operation: plan.operation,
      authorizationReceipt: plan.authorization.receipt.reference,
      nodeId: input.nodeId,
      environment: input.environment,
      identityPreserved: true,
      credentialsPreserved: true,
      siblingsPreserved: true,
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    // No arguments/overrides: only the reviewed plans above are runtime authority.
    requireProof(process.argv.length === 2, "rebind_cli_arguments");
    process.stdout.write(
      JSON.stringify(planRecoveryBinding(JSON.parse(readFileSync(0, "utf8"))))
    );
  } catch (error) {
    const category =
      error instanceof HostRebindRejection
        ? error.category
        : recoveryBindingErrorCategory(error);
    process.stderr.write(`recovery binding receipt rejected: ${category}\n`);
    process.exitCode = 1;
  }
}
