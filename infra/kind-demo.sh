#!/usr/bin/env bash
# Runs the demo on a local kind cluster named relayrcm. It touches no other cluster.
#   up     create the cluster, build the image, apply the manifests and wait
#   check  forward the ports and run the end-to-end test (once per `up`: it expects an empty history)
#   down   delete the cluster
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=relayrcm
PORTS=(3000 3001 2222 16686)
kc() { kubectl --context "kind-$CLUSTER" -n relayrcm "$@"; }

ports_free() {
  for port in "${PORTS[@]}"; do
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "port $port is taken; stop what is using it first (for the compose demo: docker compose stop)" >&2
      exit 1
    fi
  done
}

case "${1:-}" in
  up)
    ports_free
    kind get clusters 2>/dev/null | grep -qx "$CLUSTER" || kind create cluster --name "$CLUSTER" --wait 120s
    docker build -t relayrcm-app:k8s .
    kind load docker-image relayrcm-app:k8s --name "$CLUSTER"
    running=$(kc get deployment console -o name 2>/dev/null || true)
    kubectl --context "kind-$CLUSTER" apply -k infra/k8s/overlays/kind
    # The tag does not change between builds, so pods already running are told to start again.
    if [[ -n $running ]]; then kc rollout restart deployment portal terminal console worker; fi
    for name in statefulset/postgres deployment/portal deployment/terminal deployment/console deployment/worker deployment/jaeger; do
      kc rollout status "$name" --timeout=300s
    done
    ;;
  check)
    ports_free
    pids=()
    trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
    for forward in console:3000 portal:3001 terminal:2222 jaeger:16686; do
      # Not through kc: the id kept must be kubectl's own, or the forward outlives this script.
      kubectl --context "kind-$CLUSTER" -n relayrcm port-forward "service/${forward%:*}" "${forward#*:}:${forward#*:}" >/dev/null &
      pids+=($!)
    done
    for port in "${PORTS[@]}"; do
      for _ in $(seq 50); do lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && break; sleep 0.2; done
    done
    pnpm e2e
    ;;
  down)
    kind delete cluster --name "$CLUSTER"
    ;;
  *)
    echo "usage: $0 up|check|down" >&2
    exit 2
    ;;
esac
