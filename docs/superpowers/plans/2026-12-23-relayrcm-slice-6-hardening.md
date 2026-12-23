# RelayRCM Slice 6 (Hardening) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trace each job step, run the demo on Kubernetes, and describe the Azure setup.

**Architecture:** Spans use `@opentelemetry/api`, which does nothing until the worker starts an exporter. Kubernetes files are Kustomize: a base, a `kind` overlay that is run and tested, and an `aks` overlay that is only rendered. Terraform describes the cluster and registry.

**Tech Stack:** `@opentelemetry/api` 1.10.0, `@opentelemetry/sdk-node` and `exporter-trace-otlp-http` 0.303.0, Jaeger, `kind` 0.33.0, `kubectl apply -k`, `hashicorp/terraform` Docker image.

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md` (see "Slice 6 decisions")

## Global Constraints

- Do not commit, push, create or switch branches. Each task ends by noting a commit message for the user.
- Installing `kind` with Homebrew is approved. Install nothing else on the machine.
- Every `kubectl` command names `--context kind-relayrcm`. Only the `relayrcm` cluster is created or deleted. Nothing is applied to Azure.
- Span attributes are limited to `job.id`, `claim.id`, `state`, `attempt`, `outcome`, `error.type`, `model.step`, `model.name`, `model.mode`. No messages, URLs, payloads or exception events.
- No automatic instrumentation. With `OTEL_EXPORTER_OTLP_ENDPOINT` unset nothing is exported.
- Secrets in the repo are the demo's fake values only. No API key.
- Image tags are pinned, never `latest`.

## Review Focus

1. A step fails with patient details in the message: the span holds the error's type only.
2. The trace collector is down: jobs run as before.
3. Another pod calls the console to approve: the connection is refused.
4. The worker or database pod is deleted around a submission: still one submission.
5. The nightly task runs twice, or a claim already has a finished job: no second job.

---

### Task 1: The three slice 5 faults

**Files:** Modify `packages/adapters/src/{viewer,model/computer}.ts`, `apps/worker/src/handlers/analyze.ts`. Test: `adapters/test/{viewer,computer}.test.ts`, `worker/test/deadline.test.ts`

`text: null` and `scroll.coordinate: null` count as absent; a click without a coordinate is refused with "coordinate is required". Each model request has `{ timeout: 30_000, maxRetries: 1 }` and the loop an `AbortSignal` of 150 s, under the 180 s step limit. A read that throws still audits `letter_read` with the actions taken and `problem: <error type>`, then rethrows.

- [ ] **Step 1:** `test('nulls for unused fields are accepted')`, `test('a click without a coordinate says what is missing')`, `test('each request has a timeout and the loop a deadline')`, `test('a read that throws leaves its actions on record')`. **Step 2:** `pnpm vitest run packages/adapters apps/worker/test/deadline`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same. Expected: PASS.
- [ ] **Step 5:** Note `fix: harden the live letter read`.

### Task 2: Tracing

**Files:** Create `packages/orchestrator/src/trace.ts`, `apps/worker/src/tracing.ts`. Modify `orchestrator/src/runner.ts`, `adapters/src/model/{live,replay}.ts`, `apps/worker/src/main.ts`, `docker-compose.yml`. Test: `orchestrator/test/trace.test.ts`

**Interfaces:** Produces `traced<T>(name: string, attributes: SpanAttributes, work: (span) => Promise<T>): Promise<T>`; spans `job.step`, `model.call`; `startTracing(env): { shutdown(): Promise<void> } | null`. Compose gains `jaeger` (UI on `127.0.0.1:16686`), and the worker is pointed at it.

- [ ] **Step 1: Failing tests** with an in-memory exporter

```ts
test('a step is a span with its job, state, attempt and outcome', ...)
test('a failed step records the error type and nothing of the message', ...)   // message holds a seeded name and SSN
test('a model call is a span inside its step', ...)
test('a collector that is down does not fail a step', ...)
test('no endpoint, no exporter', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/orchestrator`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS. **Step 5:** `docker compose -p relayrcm-e2e up -d --build --wait`, run `pnpm e2e`, and read spans for `relayrcm-worker` from `localhost:16686/api/traces`; then `down -v`. Expected: `job.step` spans, no seeded patient value.
- [ ] **Step 6:** Note `feat: trace job steps and model calls`.

### Task 3: The nightly sweep

**Files:** Create `apps/worker/src/{sweep,sweep-main}.ts`. Test: `apps/worker/test/sweep.test.ts`

**Interfaces:** Produces `sweep(store: Store, claimIds: string[]): Promise<string[]>`, the claims it queued. It skips any claim with a job in any state, and treats `OpenJobExistsError` as skipped.

- [ ] **Step 1:** `test('claims with no job are queued')`, `test('a claim with a finished job is left alone')`, `test('running twice queues nothing new')`, `test('a job created meanwhile is skipped')`. **Step 2:** `pnpm vitest run apps/worker/test/sweep`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same. Expected: PASS.
- [ ] **Step 5:** Note `feat: queue new claims nightly`.

### Task 4: Kubernetes files on kind

**Files:** Create `infra/k8s/base/` (namespace, secret, `postgres` StatefulSet and Service, `portal`, `terminal`, `console`, `worker` Deployments and Services, `sweep` CronJob, screenshot PVC, NetworkPolicy), `infra/k8s/overlays/kind/` (with Jaeger), `infra/kind-demo.sh`.

- Worker: 1 replica, strategy `Recreate`. CronJob: `0 2 * * *`, `concurrencyPolicy: Forbid`.
- App pods: `runAsUser: 1001`, `fsGroup: 1001`, no privilege escalation, capabilities dropped, memory limits; the worker has a memory `emptyDir` at `/dev/shm`.
- Console probes are `exec` requests to `127.0.0.1:3000`, because it rejects other host names. Services are `ClusterIP`, with no Ingress.
- NetworkPolicy: no pod may connect to the console; only app pods to Postgres.
- `kind-demo.sh up|check|down`: refuses to run while the compose ports are taken; builds, `kind load`s and applies; `check` port-forwards 3000, 3001, 2222 and 16686 and runs `pnpm e2e`.

- [ ] **Step 1:** `brew install kind`. **Step 2:** Write the files. `kubectl kustomize infra/k8s/overlays/kind`. Expected: renders.
- [ ] **Step 3:** `infra/kind-demo.sh up && infra/kind-demo.sh check`. Expected: all pods ready, e2e 3/3.
- [ ] **Step 4: Review Focus checks**, each with its output: a throwaway pod cannot connect to `console:3000`; delete the worker pod and then the Postgres pod after an approval, and the payer history still has one entry; `kubectl create job --from=cronjob/sweep` twice, and the second queues nothing; Jaeger holds `job.step` spans. **Step 5:** `infra/kind-demo.sh down`.
- [ ] **Step 6:** Note `feat: run the demo on Kubernetes`.

### Task 5: Azure

**Files:** Create `infra/k8s/overlays/aks/`, `infra/terraform/azure/{main,variables,outputs}.tf`.

Terraform: resource group, container registry (admin account off), AKS with a system identity and network policy on, and `AcrPull` for the kubelet. The overlay takes the image from the registry and uses `azurefile-csi` `ReadWriteMany` for screenshots. It leaves out Jaeger, and its secret values are placeholders.

- [ ] **Step 1:** Write. **Step 2:** `kubectl kustomize infra/k8s/overlays/aks`; in the Terraform image, `fmt -check`, `init -backend=false`, `validate`. Expected: renders, `Success!`.
- [ ] **Step 3:** Note `feat: describe the Azure deployment`.

### Task 6: README

**Files:** Modify `README.md`, `.gitignore` (Terraform state and `.terraform`)

Sections "Traces", "On Kubernetes" (what was run, and what was not: AKS never applied, one worker, the console reachable only by port-forward, demo secrets). Drop OpenTelemetry, Kubernetes and Azure from "Not built yet".

- [ ] **Step 1:** Write. **Step 2:** `pnpm db:up && pnpm test && pnpm typecheck`, then stop `db`. Expected: PASS.
- [ ] **Step 3:** Note `docs: how to run on Kubernetes`.
