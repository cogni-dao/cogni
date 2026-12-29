# runtime · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft
- **Last reviewed:** 2026-12-29

## Purpose

Production runtime configuration directory copied to VM hosts for container orchestration and database initialization. Contains app + postgres + litellm + openfga + alloy + temporal + git-sync services, and Playwright MCP server under the `mcp-playwright` profile (dev-only). Edge (Caddy) is in separate `../edge/` project.

## Pointers

- [docker-compose.yml](docker-compose.yml): Production container stack (app, postgres, litellm, alloy, temporal)
- [docker-compose.dev.yml](docker-compose.dev.yml): Development container stack (includes local loki, grafana)
- [postgres-init/](postgres-init/): Postgres database initialization scripts
- [doltgres-init/](doltgres-init/): Doltgres knowledge-plane provisioning (roles, per-node `knowledge_*` databases)
- [configs/](configs/): Service configuration templates (litellm, alloy, temporal, `doltgres-limits.yaml`, `postgres-limits.yaml`)
- [docker-daemon.json](docker-daemon.json): Docker daemon log limits (reference only, applied via bootstrap.yaml)
- [Edge stack](../edge/): TLS termination (Caddy) - separate compose project, never stopped during deploys

## Boundaries

```json
{
  "layer": "infra",
  "may_import": [],
  "must_not_import": ["*"]
}
```

## Public Surface

- **Exports:** none
- **CLI (if any):** docker-compose commands
- **Env/Config keys:** `APP_IMAGE`, `MIGRATOR_IMAGE`, `APP_ENV`, `DEPLOY_ENVIRONMENT`, `COGNI_REPO_URL` (git-sync), `COGNI_REPO_REF` (git-sync, pinned SHA), `GIT_READ_USERNAME` (git-sync), `GIT_READ_TOKEN` (git-sync, Contents:Read PAT), `COGNI_REPO_PATH` (app, `/repo/current`), `COGNI_REPO_SHA` (app), `POSTGRES_ROOT_USER`, `POSTGRES_ROOT_PASSWORD`, `APP_DB_USER`, `APP_DB_PASSWORD`, `APP_DB_SERVICE_USER`, `APP_DB_SERVICE_PASSWORD`, `APP_DB_READONLY_USER`, `APP_DB_READONLY_PASSWORD`, `APP_DB_NAME`, `NODE_NAME` (db-migrate), `DATABASE_URL` (explicit DSN, app_user), `DATABASE_SERVICE_URL` (explicit DSN, app_service), `DB_BACKUP_INTERVAL_SECONDS`, `DB_BACKUP_RETENTION_DAYS`, `DB_BACKUP_MIN_FREE_MB`, `DB_BACKUP_MIN_KEEP`, `DB_BACKUP_OBSERVABILITY_GRACE_SECONDS`, `DOLTGRES_PASSWORD` / `DOLTGRES_READER_PASSWORD` / `DOLTGRES_WRITER_PASSWORD` (provisioning; derived deterministically from `POSTGRES_ROOT_PASSWORD` in deploy-infra.sh), `DOLTGRES_MEM_LIMIT` / `DOLTGRES_MEMSWAP_LIMIT` / `DOLTGRES_GOMEMLIMIT` / `DOLTGRES_CPUS` (per-env caps from `configs/doltgres-limits.yaml`, bug.5702), `APP_BASE_URL`, `NEXTAUTH_URL`, `AUTH_SECRET`, `LITELLM_MASTER_KEY`, `OPENROUTER_API_KEY`, `LITELLM_DATABASE_URL`, `OPENFGA_API_URL`, `OPENFGA_STORE_ID`, `OPENFGA_AUTHORIZATION_MODEL_ID`, `OPENFGA_API_TOKEN`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, `LANGFUSE_TRACING_ENVIRONMENT` (derived from DEPLOY_ENVIRONMENT), `GRAFANA_CLOUD_LOKI_URL`, `GRAFANA_CLOUD_LOKI_USER`, `GRAFANA_CLOUD_LOKI_API_KEY`, `GRAFANA_PDC_SIGNING_TOKEN`, `GRAFANA_PDC_HOSTED_GRAFANA_ID`, `GRAFANA_PDC_CLUSTER`, `GRAFANA_PDC_NETWORK_ID`, `GRAFANA_PDC_NETWORK_UUID`, `METRICS_TOKEN` (app+alloy), `BILLING_INGEST_TOKEN` (app+litellm, callback auth), `INTERNAL_OPS_TOKEN` (app internal ops auth), `COGNI_NODE_ENDPOINTS` (litellm, per-node callback routing), `COGNI_DEFAULT_NODE_ID` (repo-spec-derived default node label for shared runtime metrics), `PROMETHEUS_REMOTE_WRITE_URL` (alloy), `PROMETHEUS_USERNAME` (alloy), `PROMETHEUS_PASSWORD` (alloy), `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_TASK_QUEUE`, `TEMPORAL_DB_USER`, `TEMPORAL_DB_PASSWORD`, `TEMPORAL_DB_HOST`, `TEMPORAL_DB_PORT`
- **Files considered API:** `docker-compose.yml`, `db-backup/*.sh`, `postgres-init/*.sh`, `configs/alloy-config.alloy`

## Responsibilities

- This directory **does**: Provide production runtime configuration copied to VM hosts for deployment (app, postgres, litellm, openfga, alloy, temporal). Includes LiteLLM/OpenFGA networking + database wiring in dev stack.
- This directory **does not**: Handle TLS termination (see `../edge/`), build-time configuration, or development-only settings

## Usage

**SECURITY WARNING**: This directory is copied to production VMs. Never commit secrets.

```bash
# Production deployment (via deploy script, uses explicit project name)
docker compose --project-name cogni-runtime up -d --remove-orphans

# Database migration (via deploy script, uses db-migrate service)
docker compose --project-name cogni-runtime --profile bootstrap run --rm db-migrate

# View logs
docker compose --project-name cogni-runtime logs -f app
```

## Standards

- All secrets via environment variables (never hardcoded)
- Database initialization scripts must be idempotent
- Production-ready health checks required for all services

## Dependencies

- **Internal:** postgres-init scripts, service configs
- **External:** Docker, PostgreSQL, environment variables from deployment

## Change Protocol

- Update this file when **runtime configuration** changes
- Bump **Last reviewed** date
- Changes affect production deployment - coordinate with operations

## Notes

- **HIGHLY PROTECTED**: This directory is rsync'd to production VMs
- **Edge split**: TLS termination (Caddy) is in separate `../edge/` project to prevent ERR_CONNECTION_RESET during deploys
- **Shared network**: Runtime and edge share `cogni-edge` external network for service DNS resolution
- Database security uses two-user model (root + app credentials)
- Init scripts run only on first postgres container startup
- `NEXTAUTH_URL` env var provided with shell fallback to `APP_BASE_URL`; Auth.js uses `trustHost: true` (safe behind Caddy)
- Log collection: Alloy scrapes Docker containers (including PostgreSQL stderr and Caddy JSON runtime/access logs on stdout), reads the host kernel journal for OOM/SIGKILL attribution, tails k3s pod logs from `/var/log/pods`, and ships Kubernetes Events through `alloy-k8s-events`; applies strict label cardinality (app, env, service, stream/source plus low-cardinality event reason/type/kind); suppresses successful health-check/metrics-scrape log noise at pipeline level
- Alloy infra metrics: cAdvisor (container memory/CPU/OOM/network/disk) + node exporter (host memory/CPU/filesystem/network plus bounded conntrack/listen-overflow counters) → Grafana Cloud Mimir via a strict allowlist
- Alloy host mounts: `/proc:/host/proc:ro`, `/sys:/host/sys:ro`, `/:/host/root:ro` (required for node exporter)
- Alloy UI exposed at 127.0.0.1:12345 (internal only)
- `DEPLOY_ENVIRONMENT` must be set (local|candidate-a|preview|production) - used for env label, fail-closed validation
- `db-migrate` service runs via `--profile bootstrap`; inputs: `DATABASE_URL`, `NODE_NAME`
- `db-backup` is a resource-bounded `--profile backup` one-shot service, serialized by the host `cogni-db-backup.service` and scheduled by `cogni-db-backup.timer`; it runs `pg_dump`/`pg_dumpall --globals-only` against app Postgres and Temporal Postgres every `DB_BACKUP_INTERVAL_SECONDS` (default 24h), waits briefly for Alloy log collection via `DB_BACKUP_OBSERVABILITY_GRACE_SECONDS` (default 90s), and dumps live in the persistent `db_backups` volume with `DB_BACKUP_RETENTION_DAYS` retention (default 5d), `DB_BACKUP_MIN_FREE_MB` free-space floor (default 26000 MiB), and `DB_BACKUP_MIN_KEEP` minimum retained dumps (default 2). Candidate infra flights exercise a full backup; preview/production reconciles never launch an inline full dump.
- `MIGRATOR_IMAGE` required in production compose (no fallback), derived from APP_IMAGE with `-migrate` suffix
- `git-sync` runs as bootstrap profile service (prod) or regular service (dev), populates `repo_data` volume at `/repo/current` via atomic symlink
- App reads `COGNI_REPO_PATH=/repo/current` in all environments; `COGNI_REPO_REF` pins to deploy commit SHA
- Both dev and prod git-sync clone via HTTPS from `COGNI_REPO_URL` at `COGNI_REPO_REF` with `GIT_READ_TOKEN` auth (same path everywhere, no file:// shortcut)

**Local Dev (docker-compose.dev.yml):**

- Includes local Loki + Grafana + Caddy services (unified for simplicity)
- Alloy writes to local Loki (http://loki:3100)
- Grafana on http://localhost:3001 (anonymous admin access)
- No cloud credentials needed
- `dev:stack` captures host app stdout in `.context/dev-logs/app.log`. Dev Alloy tails only that log directory through `alloy-host-dev.alloy` and the existing JSON/Loki pipeline. It does not mount private workspace state.
- Dev app, worker and Temporal use the same explicit `TEMPORAL_NAMESPACE`. `DOLTGRES_DATA_VOLUME` can select an isolated local named volume; the default preserves `doltgres_data`.

**Preview/Production (docker-compose.yml):**

- Caddy runs in separate edge project (see `../edge/`)
- Alloy writes to Grafana Cloud Loki
- Environment variables: `DEPLOY_ENVIRONMENT`, `LOKI_WRITE_URL`, `LOKI_USERNAME`, `LOKI_PASSWORD`
- Metrics: App exposes `/api/metrics` (auth via `METRICS_TOKEN`); Alloy scrapes app + scheduler-worker + OpenFGA + cAdvisor + node exporter and ships to Mimir (via `PROMETHEUS_*`)
- **k3s scrape addressing**: app + scheduler-worker run as k3s pods (deploy-infra.sh `INFRA_SERVICES` excludes them from compose), so Alloy scrapes them at `host.docker.internal:<nodePort>` — operator app `:30000`, scheduler-worker `:30900` — NOT the compose DNS names `app:3000`/`scheduler-worker:9000` (dead since the k3s migration #785). OpenFGA stays compose, still scraped at `openfga:2112`. Alloy needs `extra_hosts: host.docker.internal:host-gateway` (Linux has no built-in resolution); the worker Service is published as a NodePort for this. Same host:port pattern the edge Caddy uses.
- Verify in Alloy UI (http://127.0.0.1:12345) and Grafana Cloud

**Doltgres (knowledge plane):**

- `doltgres`: Postgres-wire-compatible Dolt server, host port 5435→5432, volume `doltgres_data`, hard per-env `mem_limit`/`memswap_limit` (0 swap)/`GOMEMLIMIT` (~75%)/`cpus` from `configs/doltgres-limits.yaml` (bug.5702). Public-NIC traffic on 5435 is dropped by `DOCKER-USER` chain (see `infra/provision/cherry/harden-docker-public-ports.sh`); k3s pods on `10.42.0.0/16` reach it via the EndpointSlice node IP. Image pinned to `ghcr.io/cogni-dao/cogni-template@sha256:f892b365ad6fc6c683da839260f20c4015615c105176a3c21c015ca90d2b70a3` (qualified upstream0.57.3 binary with session attribution and cold-TEXT lifetime fixes, PR2881; existing GHCR pull custody required) (bug.5076 — `:latest` rolled an auth-file format change; 0.56.3 additionally fresh-inits broken with no connectable default DB, fixed in 0.57.3, verified 2026-08-04). Entrypoint is wrapped by `doltgres-init/install-creds.sh` — when `DOLT_CREDS_JWK` + `DOLT_CREDS_KEYID` are set, installs the keypair at `/root/.dolt/creds/<keyid>.jwk` and merges `user.creds` into `config_global.json` before exec'ing the upstream entrypoint; no-op when unset.
- `doltgres-provision` (profile: bootstrap): creates roles + per-node `knowledge_<node>` databases via `doltgres-init/provision.sh`; never commits application working sets. Schema and its first commit belong to drizzle-kit (k8s PreSync Job), not this script
- Doltgres 0.56 RBAC is non-functional — runtime `DOLTGRES_URL_*` in k8s secrets connects as `postgres` superuser. Writer role is provisioned but vestigial until upstream GRANT works
- Mirror env vars (operator only): `DOLT_CREDS_JWK`, `DOLT_CREDS_KEYID` (push auth for repo-spec `knowledge.remote`), and explicit env-scoped `DOLTHUB_OWNER`. See [`https://cognidao.org/knowledge/dolthub-mirror-bootstrap`](https://cognidao.org/knowledge/dolthub-mirror-bootstrap).
- See [knowledge data plane spec](https://node-template.cognidao.org/knowledge/knowledge-data-plane)

**Temporal Services:**

- `temporal-postgres`: Dedicated Postgres for Temporal (not shared with app DB)
- `temporal`: Temporal server with auto-setup (handles schema migrations), pinned to v1.29.1
- Temporal health failures remain observable but do not trigger autoheal restarts (`bug.5489`). Docker retains `restart: unless-stopped` for process exits; a slow dependency must not cause overlapping Docker restart operations against the shared server.
- `temporal-ui`: Web UI for debugging schedules (localhost:8233)
- Namespace auto-created via `DEFAULT_NAMESPACE=cogni-{APP_ENV}`
- Port forwarding: host port 7233 (gRPC) — public-NIC traffic dropped by `DOCKER-USER` (see `infra/provision/cherry/harden-docker-public-ports.sh`); k3s pods reach via node IP. UI on 127.0.0.1:8233.

**OpenFGA:**

- `openfga`: shared authorization runtime on HTTP port 8080, backed by the shared Postgres `openfga` database. Image pinned to `openfga/openfga:v1.17.1@sha256:ff96f68d2f03a029e051027415c106295c782084daeef0934479f04a3fdc2d57`.
- OpenFGA datastore readiness remains observable but does not trigger autoheal restarts. `restart: unless-stopped` still handles process exits; PostgreSQL unavailability must not create authorization restart loops.
- `openfga-migrate`: one-shot upstream schema migration; runs before the server starts.
- Operator pods reach it through `OPENFGA_API_URL=http://operator-openfga-external:8080`. `OPENFGA_STORE_ID` is runtime config from store bootstrap; `OPENFGA_API_TOKEN` is pod-consumed secret material and belongs in OpenBao/ESO, not checked-in Secret YAML.
- Host port 8080 is published for k3s pod access; public-NIC traffic is dropped by `infra/provision/cherry/harden-docker-public-ports.sh`. Logs are collected by Alloy, and Prometheus metrics are scraped from `openfga:2112` in preview/production metrics config.

**Playwright MCP (profile: mcp-playwright, dev-only):**

- `playwright-mcp`: Browser automation MCP server on `cogni-edge`, port 127.0.0.1:3003→3003
- Image: `mcr.microsoft.com/playwright/mcp`, Streamable HTTP on `/mcp`
- Env: `MCP_PLAYWRIGHT_URL` on app service (default: `http://playwright-mcp:3003/mcp`)
- Start: `pnpm dev:infra:mcp`
- Not in production compose — dev-only. See [MCP Control Plane Spec](https://node-template.cognidao.org/knowledge/mcp-tool-sources)
