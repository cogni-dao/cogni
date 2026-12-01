#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2026 Cogni-DAO
#
# Contract tests for the rollout strategy (bug.5100, bug.5018):
#   - base node-app keeps zero-downtime RollingUpdate (maxUnavailable 0, maxSurge 1);
#   - no overlay, operator included, may patch /spec/strategy. A Recreate kills the serving
#     pod before its replacement is Ready, so every deploy becomes an outage.
#   - one named exception: the preview operator keeps Recreate (PREVIEW_NO_SURGE) because the
#     preview VM cannot hold a surge pod. Exit: resize the preview VM, then drop the exception.
#   - the operator Doltgres init runs the shared guarded migrator, which tolerates the old pod.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$REPO_ROOT"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "  ok — $*"; }

BASE="infra/k8s/base/node-app/deployment.yaml"

deployment_patch_ops() {
  yq -o=json -I=0 \
    '[.patches[]? | select(.target.kind == "Deployment" and .target.name == "node-app") | .patch | from_yaml | .[]]' \
    "$1"
}

echo "[1/2] base preserves the zero-downtime production policy"
yq -e '
  .spec.strategy.type == "RollingUpdate" and
  .spec.strategy.rollingUpdate.maxUnavailable == 0 and
  .spec.strategy.rollingUpdate.maxSurge == 1
' "$BASE" >/dev/null \
  || fail "base node-app must remain RollingUpdate with maxUnavailable=0 and maxSurge=1"
pass "base policy is RollingUpdate 0/1"

echo "[2/2] every overlay, operator included, inherits the base rollout strategy"
for overlay in infra/k8s/overlays/{candidate-a,preview,production}/*/kustomization.yaml; do
  OPS="$(deployment_patch_ops "$overlay")"
  if [ "$overlay" = "infra/k8s/overlays/preview/operator/kustomization.yaml" ]; then
    jq -e '[.[] | select(.path | startswith("/spec/strategy"))] ==
      [{"op":"replace","path":"/spec/strategy","value":{"type":"Recreate"}}]' <<<"$OPS" >/dev/null \
      || fail "$overlay: the only allowed strategy patch is the PREVIEW_NO_SURGE Recreate"
    grep -q "PREVIEW_NO_SURGE" "$overlay" || fail "$overlay: the Recreate must carry its PREVIEW_NO_SURGE reason"
    continue
  fi
  jq -e 'all(.[]; (.path | startswith("/spec/strategy")) | not)' <<<"$OPS" >/dev/null \
    || fail "$overlay must inherit the base zero-downtime rollout strategy (no Recreate, no strategy patch)"
done
shared_migrator="exec node /app/nodes/operator/app/migrate-doltgres.mjs /app/nodes/operator/app/doltgres-migrations"
for env in candidate-a preview production; do
  overlay="infra/k8s/overlays/${env}/operator/kustomization.yaml"
  jq -e --arg cmd "$shared_migrator" '
    [.[] | select(.op == "add" and .path == "/spec/template/spec/initContainers/-")
      | .value | select(.name == "migrate-doltgres") | select(.command == ["/bin/sh", "-c", $cmd])]
    | length == 1
  ' <<<"$(deployment_patch_ops "$overlay")" >/dev/null \
    || fail "$overlay migrate-doltgres must run the shared guarded migrator"
done
pass "only preview keeps its PREVIEW_NO_SURGE Recreate; operator Doltgres init is the shared migrator"
