# syntax=docker/dockerfile:1.7-labs
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

# Base image – shared across stages
FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.2 --activate

# Builder: full workspace install + build
# Cache efficiency relies on BuildKit pnpm-store mount (packages pre-fetched)
FROM base AS builder
RUN apk add --no-cache g++ make python3

# 1. Copy dependency manifests first (maximizes install layer caching)
#    --parents preserves directory structure with wildcards (BuildKit feature)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents nodes/operator/app/package.json ./
COPY --parents nodes/operator/graphs/package.json ./
COPY --parents packages/*/package.json ./
COPY --parents nodes/*/app/package.json ./
COPY --parents nodes/*/packages/*/package.json ./

# Use official node dist to avoid unofficial-builds.nodejs.org flakiness
ENV npm_config_disturl=https://nodejs.org/dist

# 2. Install dependencies (cached when manifests unchanged)
#    --ignore-scripts: skip lifecycle hooks (postinstall, etc.) since sources aren't copied yet
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --ignore-scripts

# Codex: stash platform binary for runner (standalone tracing misses it).
RUN ARCH=$(node -p "process.arch === 'x64' ? 'x64' : 'arm64'") && \
    mkdir -p /tmp/codex-native/@openai && \
    cp -rL "node_modules/.pnpm/@openai+codex@0.116.0-linux-${ARCH}/node_modules/@openai/codex" \
           "/tmp/codex-native/@openai/codex-linux-${ARCH}"

# 3. Copy full source (filtered by .dockerignore)
COPY . .
# The private cell factory loads these exact reviewed assets at runtime. Explicit
# builder copies fail here if the filtered context loses an asset, before app builds.
COPY infra/database-budget-profiles.yaml ./infra/database-budget-profiles.yaml
COPY infra/compose/runtime/postgres-init/provision.sh infra/compose/runtime/postgres-init/apply-control.sql ./infra/compose/runtime/postgres-init/
COPY infra/compose/runtime/postgres-init/control-migrations/0000_database_recovery_control.sql infra/compose/runtime/postgres-init/control-migrations/0001_database_recovery_watchdog.sql infra/compose/runtime/postgres-init/control-migrations/0003_disable_database_locking.sql ./infra/compose/runtime/postgres-init/control-migrations/

ARG APP_ENV=production

ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production \
    APP_ENV=${APP_ENV}

# Build all workspace packages (brute-force, not graph-scoped)
# Required: package exports point to dist/, must exist before Next.js build
# Uses canonical packages:build: tsup (JS) + tsc -b (declarations) + validation
RUN pnpm packages:build

# Build-time placeholder for AUTH_SECRET (required by env validation during Next.js page collection)
# Not a real secret; runtime containers must provide real AUTH_SECRET via deployment env
ARG AUTH_SECRET_BUILD="build-time-placeholder-min-32-chars-xxxxxxxxxxxxxxxx"
ENV AUTH_SECRET=${AUTH_SECRET_BUILD}

# Build the web app
RUN --mount=type=cache,id=next-cache,target=/app/nodes/operator/app/.next/cache,sharing=locked \
    pnpm --filter operator build

# task.5102 — the Akash transaction actuator. A dedicated process artifact riding in
# the shared operator image, started by its own Deployment
# (infra/k8s/base/akash-tx-actuator) rather than by the web entrypoint.
RUN pnpm --filter operator build:akash-tx-actuator \
    && pnpm --filter operator smoke:akash-tx-actuator-artifact

# bug.5240 — the lease-log pump. Same pattern: a dedicated keyless process artifact riding
# in the shared operator image, started by its own Deployment (infra/k8s/base/lease-log-pump).
RUN pnpm --filter operator build:lease-log-pump \
    && pnpm --filter operator smoke:lease-log-pump-artifact

# task.5400 — the node-deploy sequencer (blue/green deploy verb). Same pattern: a dedicated
# process artifact in the shared operator image, started by its own Deployment
# (infra/k8s/base/node-deploy-sequencer). It pays only through the akash-tx actuator.
RUN pnpm --filter operator build:node-deploy-sequencer \
    && pnpm --filter operator smoke:node-deploy-sequencer-artifact

# task.5247 — isolated database reliability actuator. The private autonomous process
# rides in the operator image but has its own Deployment, ServiceAccount, and secret bucket.
RUN pnpm --filter operator build:database-reliability-actuator \
    && pnpm --filter operator smoke:database-reliability-actuator-artifact

# Runner – lean production image
FROM node:22-alpine AS runner
WORKDIR /app

# Create non-root user
RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs \
  && apk add --no-cache curl ripgrep git

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV LOG_FORMAT=json

LABEL org.opencontainers.image.title="cogni-template"

# Copy standalone bundle (includes production dependencies)
# outputFileTracingRoot=../../../ means standalone output mirrors monorepo structure
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/.next/static ./nodes/operator/app/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/public ./nodes/operator/app/public
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/dist-akash-tx-actuator/akash-tx-actuator.mjs ./nodes/operator/app/akash-tx-actuator.mjs
# Private actuator-only database cell factory assets; no new image or controller.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/ops/database-cell-bootstrap.sh /app/database-cell-bootstrap/bootstrap.sh
COPY --from=builder --chown=nextjs:nodejs /app/infra/compose/runtime/postgres-init/ /app/database-cell-bootstrap/
COPY --from=builder --chown=nextjs:nodejs /app/infra/database-budget-profiles.yaml /app/database-cell-bootstrap/database-budget-profiles.yaml
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/dist-lease-log-pump/lease-log-pump.mjs ./nodes/operator/app/lease-log-pump.mjs
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/dist-node-deploy-sequencer/node-deploy-sequencer.mjs ./nodes/operator/app/node-deploy-sequencer.mjs
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/dist-database-reliability-actuator/database-reliability-actuator.mjs ./nodes/operator/app/database-reliability-actuator.mjs
COPY --from=builder --chown=nextjs:nodejs /app/infra/catalog ./infra/catalog
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/.cogni/repo-spec.yaml ./nodes/operator/.cogni/repo-spec.yaml

# Repo-spec: node-specific DAO config (node_id, chain, governance).
# Each node MUST copy its own .cogni — NOT root (which is operator's identity).
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/.cogni ./.cogni

# Codex CLI for BYO-AI ChatGPT execution.
# Standalone output tracing can't detect spawned binaries.
# Install globally so pnpm resolves platform-specific optional deps (@openai/codex-linux-x64).
ENV PNPM_HOME="/usr/local/share/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@9.12.2 --activate && pnpm add -g @openai/codex@0.116.0 @openai/codex-sdk@0.116.0

# The global install has broken symlinks (pnpm v10 CAS). This COPY places the real
# platform binary where the SDK's createRequire chain finds it. See bug.0224.
COPY --from=builder --chown=nextjs:nodejs /tmp/codex-native/@openai/ ./node_modules/@openai/

# MCP server config — parseMcpConfigFromEnv reads config/mcp.servers.json relative to CWD.
# Next.js standalone does process.chdir(__dirname) → CWD becomes /app/nodes/operator/app at runtime.
COPY --from=builder --chown=nextjs:nodejs /app/config/mcp.servers.json ./nodes/operator/app/config/mcp.servers.json

# Build SHA plumbing: CI passes --build-arg BUILD_SHA=${GITHUB_SHA}; app reads APP_BUILD_SHA at runtime.
# Placed last so cache invalidation from a new commit only rebuilds the trailing metadata layer,
# not the expensive upstream COPY + pnpm-add-codex layers.
# No default: if CI forgets to pass the arg, APP_BUILD_SHA is empty and the pod visibly reports it.
ARG BUILD_SHA
ENV APP_BUILD_SHA=$BUILD_SHA

# bug.5183: SHA-addressed static bundle marker. `/version` is a force-dynamic
# server route reading APP_BUILD_SHA — it can report a SHA that a DIFFERENT
# container/image (rollout split-brain, two concurrent instances) is actually
# serving the client bundle from, so /version.buildSha alone is not proof the
# deployed STATIC layer matches. This marker is a real file baked into the
# served public/ tree of THIS image at a SHA-unique path, so an outside-cluster
# gate (scripts/ci/verify-buildsha.sh, VERIFY_BUNDLE_MARKER=1) can fetch
# /__cogni-build/<sha>.txt and prove the bytes the origin serves came from the
# flighted image. Path is unique per SHA → immutable/edge caches can never
# cross-build alias it (the second, independent defect in bug.5183). Written as
# nextjs so the runtime user can read it; skipped when BUILD_SHA is empty.
RUN if [ -n "$BUILD_SHA" ]; then \
      mkdir -p ./nodes/operator/app/public/__cogni-build && \
      printf '%s' "$BUILD_SHA" > "./nodes/operator/app/public/__cogni-build/${BUILD_SHA}.txt" && \
      chown -R nextjs:nodejs ./nodes/operator/app/public/__cogni-build; \
    fi

USER nextjs

# Migrate runner — bundled into runtime image so Deployment initContainers can
# invoke `node migrate.mjs` directly. task.0370 step 1.
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/src/adapters/server/db/migrations /app/nodes/operator/app/migrations
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/migrate.mjs /app/nodes/operator/app/migrate.mjs
# Pure divergence/reset decisions, sibling-imported by migrate.mjs (story.5036).
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/migration-divergence.mjs /app/nodes/operator/app/migration-divergence.mjs
# Doltgres migrate runner — task.0423: applies @cogni/operator-doltgres-schema
# migrations against `knowledge_operator`, then stamps a dolt_commit so DDL
# lands in dolt_log.
COPY --from=builder --chown=nextjs:nodejs /app/nodes/operator/app/src/adapters/server/db/doltgres-migrations /app/nodes/operator/app/doltgres-migrations
# Doltgres migrator + verifier — shared scripts (parity with the Postgres
# migrate.mjs COPY above). Verifier is sibling-imported by migrate-doltgres.mjs
# and runs the post-migrate schema check before any tracking-row stamping,
# closing the silent-skip gap from drizzle-orm's folderMillis-only "applied?"
# check.
# The standalone CLI imports the exact released helper index outside Next's trace.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@cogni-dao/doltgres-admission/dist /app/node_modules/@cogni-dao/doltgres-admission/dist
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@cogni-dao/doltgres-admission/package.json /app/node_modules/@cogni-dao/doltgres-admission/package.json
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/migrate-doltgres.mjs /app/nodes/operator/app/migrate-doltgres.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/verify-doltgres-schema.mjs /app/nodes/operator/app/verify-doltgres-schema.mjs

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:3000/livez || exit 1

CMD ["node", "nodes/operator/app/server.js"]

# rebuild: ship #1792 (vcs run-checks + node-scoped merge) to prod via merge queue
