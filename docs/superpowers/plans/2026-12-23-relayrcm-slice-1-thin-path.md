# RelayRCM Slice 1 (Thin Path) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One denied claim goes from a mock payer portal through triage and human approval to exactly one submission, with `docker compose up` and no API key.

**Architecture:** A Postgres-backed state machine in `packages/orchestrator` leases jobs to a worker. Step handlers in `apps/worker` call a Playwright portal adapter and two bounded Claude steps. A Fastify API and React console in `apps/console` hold the approval gate.

**Tech Stack:** TypeScript 7.1 (strict), Node 24, pnpm workspaces, Zod 4.6, Drizzle 0.45 with `pg` 8, Fastify 5, Playwright 1.66, `otpauth` 9, `@anthropic-ai/sdk` 1.25, Vite 8 + React 19, Pino 10, Vitest 5, Postgres in Docker.

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md`

## Global Constraints

- **Git:** never run `git commit` or `git push`; never create or switch branches. Each task ends by giving the user the commit message, ending with `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>`.
- Fake data only. The payer is the invented "Northbridge Health Plan".
- No model chooses the next state or triggers an irreversible action.
- Triage and letter drafting use `claude-sonnet-5-6`, effort set explicitly, server-side refusal fallback on.
- Confidence below 0.7 goes to `NEEDS_REVIEW`.
- No name, birth date, SSN or member ID in any model request.
- Without a key the system runs in replay mode. A missing recording is an error.
- The console is published on localhost only.
- Zod validates every boundary: HTTP input, scraped pages, model output, environment, seed files.
- ESM, `"strict": true`, `noUncheckedIndexedAccess`. Packages are named `@relayrcm/<dir>`.

## Review Focus

1. Approve clicked twice, or from two tabs: one decision, one submission (Task 3).
2. The submit request times out after the portal applied it: confirmed by reference, never resent (Task 8).
3. The portal session expires mid-run, or a TOTP code is rejected at a time-window edge: one fresh login, then carry on (Task 5).
4. Payer remark text holds a name as `DOE, JANE`, a US-format birth date, or instructions to the model: identifiers removed, instructions change nothing (Task 6).
5. Another web page in the operator's browser posts to the local console: refused (Task 9).

## File Structure

```
package.json, pnpm-workspace.yaml, tsconfig.base.json, vitest.config.ts, docker-compose.yml, Dockerfile
packages/domain/src/        types.ts (schemas), hash.ts
packages/orchestrator/src/  schema.ts, store.ts, runner.ts; drizzle/ (migrations)
packages/adapters/src/      portal.ts, billing.ts, redact.ts, model/{client,live,replay}.ts, triage.ts, letter.ts
packages/adapters/fixtures/ replay/<step>/<claimId>.json
apps/mock-payer-portal/src/ server.ts, views.ts, seed.ts
apps/worker/src/            handlers/{query,analyze,execute}.ts, main.ts, config.ts
apps/console/               server/api.ts, web/{App,JobList,JobDetail}.tsx
seed/claims.json            one file read by both the portal and the billing record
```

---

### Task 1: Workspace and domain types

**Files:** Create root config files, `packages/domain/src/{types,hash,index}.ts`, `seed/claims.json`, `.gitignore` (`node_modules`, `dist`, `data/`, `.env`). Test: `packages/domain/test/domain.test.ts`

**Produces** (all exported from `@relayrcm/domain`, each with a matching `XSchema` where it crosses a boundary):

```ts
type ActionType = 'CORRECTED_CLAIM' | 'APPEAL'
type ClaimStatus = 'PAID' | 'PENDING' | 'DENIED'
type JobState = 'QUEUED'|'QUERY_PORTAL'|'ANALYZE_DENIAL'|'AWAITING_APPROVAL'|'EXECUTE_COMMIT'
              |'COMPLETED'|'REJECTED'|'NEEDS_REVIEW'|'FAILED'
const OPEN_STATES: JobState[]            // the first five
type Patient = { name: string; dob: string; ssn: string; memberId: string }   // dob is YYYY-MM-DD
type Denial = { codes: string[]; remarkCodes: string[]; remarkText: string }  // codes like 'CO-16'
type HistoryEntry = { actionType: ActionType; reference: string; submittedAt: string }
type Claim = { claimId: string; status: ClaimStatus; patient: Patient; serviceDate: string;
               procedureCodes: string[]; diagnosisCodes: string[]; billedAmountCents: number;
               denial: Denial | null; history: HistoryEntry[] }
type BillingRecord = { claimId: string; correctedFields: Record<string,string> | null; clinicalSummary: string | null }
type Payload = { type: 'CORRECTED_CLAIM'; claimId: string; fields: Record<string,string> }
             | { type: 'APPEAL'; claimId: string; letter: string }
function hashOf(value: unknown): string            // sha256 hex of JSON with sorted keys
function claimHash(claim: Claim): string           // hashOf without `history`
```

`seed/claims.json` holds `{ claims: Claim[], billing: BillingRecord[] }`:

| Claim | Status / code | Billing record | Expected end |
|---|---|---|---|
| CLM-1001 to 1003 | PAID | none | COMPLETED |
| CLM-1004, 1005 | PENDING | none | COMPLETED |
| CLM-1006 | CO-16 | corrected `diagnosisCodes` | approval, corrected claim |
| CLM-1007 | CO-50 | clinical summary | approval, appeal |
| CLM-1008 | PR-1 | none | NEEDS_REVIEW, no model call |
| CLM-1009 | CO-16 | empty | NEEDS_REVIEW |
| CLM-1010 | CO-29 | none | NEEDS_REVIEW (write-off) |

- [ ] **Step 1: Write failing tests**

```ts
test('hash ignores key order', () => expect(hashOf({a:1,b:2})).toBe(hashOf({b:2,a:1})))
test('history does not change the claim hash', () =>
  expect(claimHash({...claim, history:[entry]})).toBe(claimHash(claim)))
test('seed has 10 valid claims', () => expect(SeedSchema.parse(seed).claims).toHaveLength(10))
```

- [ ] **Step 2:** Run `pnpm vitest run packages/domain`. Expected: FAIL (module not found).
- [ ] **Step 3:** Create the workspace, the types and the seed. Scripts: `test`, `typecheck` (`tsc -b`), `db:up` (`docker compose up -d db`, host port 55432).
- [ ] **Step 4:** Run `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Hand over commit message `chore: scaffold workspace and domain types`.

---

### Task 2: Mock payer portal

**Files:** Create `apps/mock-payer-portal/src/{server,views,seed}.ts`. Test: `apps/mock-payer-portal/test/portal.test.ts`

**Consumes:** `Claim`, `SeedSchema`.

**Produces:** `buildPortal(opts: { seed: Claim[]; username: string; password: string; totpSecret: string; faults?: { dropSubmitResponse?: boolean; expireSessions?: boolean } }): FastifyInstance`

Server-rendered pages, every input with a `<label>`, every action a named button (the adapter relies on this):

| Route | Content |
|---|---|
| `GET/POST /login` | "Username", "Password", "Authenticator code", button "Sign in" |
| `GET /claims/:claimId` | definition list of claim and patient fields, history table; 404 page "Claim not found" |
| `GET /claims/:claimId/eob` | HTML EOB with CARC/RARC codes and remark text |
| `POST /claims/:claimId/corrections` | one field per corrected value, "Reference", button "Submit corrected claim" |
| `POST /claims/:claimId/appeals` | "Appeal letter", "Reference", button "Submit appeal" |

The portal accepts repeat submissions, as real ones may, so tests can detect a duplicate. State is in memory. Patient values carry `data-pii`.

- [ ] **Step 1: Write failing tests** (use `app.inject`)

```ts
test('claim page without a session redirects to /login', ...)   // 302, location '/login'
test('wrong TOTP code is refused', ...)                         // 401
test('valid login then claim page shows status and history', ...)
test('appeal appears in history with its reference', ...)
test('a second identical appeal is also recorded', ...)         // history length 2
```

- [ ] **Step 2:** Run `pnpm vitest run apps/mock-payer-portal`. Expected: FAIL.
- [ ] **Step 3:** Implement with Fastify, `@fastify/formbody`, `@fastify/cookie` and `otpauth` (6 digits, 30 s, window 1). Escape all interpolated values.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add mock payer portal with TOTP login`.

---

### Task 3: Schema and job store

**Files:** Create `packages/orchestrator/src/{schema,store,errors,index}.ts`, `packages/orchestrator/drizzle/`. Test: `packages/orchestrator/test/store.test.ts` (real Postgres, `TEST_DATABASE_URL`)

**Consumes:** `JobState`, `ActionType`, `Payload`, `hashOf`.

**Tables:**

| Table | Columns that matter | Constraint |
|---|---|---|
| `jobs` | id uuid, claim_id, state, data jsonb, reason, attempts, available_at, lease_token, lease_expires_at | unique `claim_id` where state is open |
| `job_steps` | job_id, state, attempt, outcome, error, started_at, finished_at | |
| `approval_requests` | id, job_id, payload jsonb, payload_hash, claim_hash, status `PENDING/APPROVED/REJECTED`, decided_at | unique `job_id` |
| `submissions` | job_id, claim_id, action_type, reference, confirmed_at | unique `claim_id`; unique `reference` |
| `audit_logs` | id bigserial, job_id, at, type, data jsonb, screenshot_sha256 | trigger rejects UPDATE and DELETE |

Unique `claim_id` on `submissions` is what enforces "no later job submits".

**Produces:**

```ts
type Job = { id: string; claimId: string; state: JobState; data: Record<string,unknown>; reason: string|null; attempts: number }
type LeasedJob = Job & { leaseToken: string }
createStore(databaseUrl: string): Store   // runs migrations in store.migrate()
interface Store {
  createJob(claimId): Promise<Job>                               // OpenJobExistsError
  leaseNext(leaseMs): Promise<LeasedJob | null>                  // SKIP LOCKED; attempts += 1
  renewLease(job: LeasedJob, leaseMs): Promise<boolean>
  transition(job: LeasedJob, to: JobState, patch?: { data?: object; reason?: string }): Promise<void>  // resets attempts
  retryLater(job: LeasedJob, delayMs: number, error: string): Promise<void>
  requestApproval(job: LeasedJob, req: { payload: Payload; claimHash: string }): Promise<void>
  decide(approvalId: string, payloadHash: string, decision: 'APPROVED'|'REJECTED'): Promise<void>      // StaleApprovalError
  recordSubmission(job: LeasedJob, actionType: ActionType): Promise<{ reference: string }>             // AlreadySubmittedError
  getSubmission(claimId): Promise<{ jobId; actionType; reference; confirmedAt: Date|null } | null>
  confirmSubmission(reference): Promise<void>
  audit(jobId, type: string, data: object, screenshotSha256?: string): Promise<void>
  getJob(id), listJobs(), getTimeline(jobId), getApproval(jobId), migrate(), close()
}
```

Rules: every write that takes a `LeasedJob` checks the token inside its transaction and throws `LeaseLostError`. `transition`, `requestApproval` and `decide` write their audit row in the same transaction and enforce the allowed moves (spec state diagram plus `REJECTED`, `NEEDS_REVIEW`, `FAILED`). `decide` moves the job to `EXECUTE_COMMIT` or `REJECTED`. The reference is `RLY-<uuid>`.

- [ ] **Step 1: Write failing tests**

```ts
test('second open job for a claim is refused', ...)             // OpenJobExistsError
test('20 parallel leaseNext calls over 5 jobs yield 5 distinct jobs', ...)
test('expired lease can be re-leased and the old token is rejected', ...)  // LeaseLostError
test('AWAITING_APPROVAL jobs are never leased', ...)
test('decide with a wrong payload hash throws StaleApprovalError', ...)
test('two concurrent approvals: one succeeds, one StaleApprovalError', ...)
test('second submission for a claim throws AlreadySubmittedError, from any job or action type', ...)
test('audit rows cannot be updated or deleted', ...)
test('illegal transition QUEUED -> EXECUTE_COMMIT is refused', ...)
```

- [ ] **Step 2:** Run `pnpm db:up && pnpm vitest run packages/orchestrator`. Expected: FAIL.
- [ ] **Step 3:** Implement. Generate the migration with drizzle-kit; add the partial index and audit trigger as SQL.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add Postgres job store with leases and submission guard`.

---

### Task 4: Step runner

**Files:** Create `packages/orchestrator/src/runner.ts`. Test: `packages/orchestrator/test/runner.test.ts`

**Consumes:** `Store`, `LeasedJob`.

**Produces:**

```ts
type StepState = 'QUEUED'|'QUERY_PORTAL'|'ANALYZE_DENIAL'|'EXECUTE_COMMIT'
type StepResult = { kind: 'next'; to: JobState; data?: object; reason?: string }
                | { kind: 'approval'; payload: Payload; claimHash: string; data?: object }
type StepHandler = (job: LeasedJob) => Promise<StepResult>
class SimulatedCrash extends Error {}
runOnce(store: Store, handlers: Record<StepState, StepHandler>, opts?: { leaseMs?: number; timeoutMs?: number; maxAttempts?: number; backoffMs?: number[] }): Promise<boolean>
```

Defaults: lease 30 s renewed every 10 s, step timeout 60 s, 3 attempts, backoff `[1000, 5000, 25000]`. On exhaustion `EXECUTE_COMMIT` goes to `NEEDS_REVIEW` (the outcome may be unclear), every other state to `FAILED`. The exhaustion check also runs before the handler, so a job that keeps killing its worker stops. `SimulatedCrash` is rethrown without touching the job. `LeaseLostError` abandons the job quietly. Each attempt writes a `job_steps` row.

- [ ] **Step 1: Write failing tests**

```ts
test('returns false with nothing to do', ...)
test('a throwing handler is retried, then FAILED after 3 attempts', ...)
test('exhausted EXECUTE_COMMIT goes to NEEDS_REVIEW', ...)
test('a handler over the timeout counts as a failed attempt', ...)
test('SimulatedCrash leaves the job leased and unchanged', ...)
test('a job at attempts 4 is closed without calling the handler', ...)
```

- [ ] **Step 2:** Run `pnpm vitest run packages/orchestrator`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement `runOnce`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add state machine runner`.

---

### Task 5: Portal adapter

**Files:** Create `packages/adapters/src/{portal,screenshots}.ts`. Test: `packages/adapters/test/portal.test.ts` (starts `buildPortal` on a random port)

**Consumes:** `buildPortal`, `Claim`, `ClaimSchema`, `Payload`.

**Produces:**

```ts
createPortalAdapter(cfg: { baseUrl; username; password; totpSecret; screenshotDir }): Promise<PortalAdapter>
interface PortalAdapter {
  readClaim(claimId: string): Promise<{ claim: Claim; screenshotSha256: string }>   // ClaimNotFoundError
  submit(payload: Payload, reference: string): Promise<void>                        // one POST, no retry
  close(): Promise<void>
}
```

Selectors are by label and role only, kept in one object at the top of `portal.ts` for slice 3. Screenshots use Playwright's `mask` on `[data-pii]` and are saved as `<sha256>.png`. `readClaim` logs in when redirected to `/login`; a rejected code waits for the next 30 s window and tries once more. `submit` ensures the session before filling the form and never repeats the click.

- [ ] **Step 1: Write failing tests**

```ts
test('reads CLM-1006 with denial CO-16 and patient fields', ...)
test('unknown claim throws ClaimNotFoundError', ...)
test('re-logs in once when the session has expired', ...)
test('a rejected TOTP code is retried with the next code', ...)
test('submit records exactly one history entry with the reference', ...)
test('submit with a dropped response throws and still sends only once', ...)  // history length 1
```

- [ ] **Step 2:** Run `pnpm exec playwright install chromium && pnpm vitest run packages/adapters`. Expected: FAIL.
- [ ] **Step 3:** Implement. Parse scraped values through `ClaimSchema`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add Playwright portal adapter`.

---

### Task 6: Redaction and model client

**Files:** Create `packages/adapters/src/{redact,billing}.ts`, `packages/adapters/src/model/{client,live,replay}.ts`. Test: `packages/adapters/test/{redact,model}.test.ts`

**Consumes:** `Claim`, `BillingRecord`, `hashOf`.

**Produces:**

```ts
type ModelInput = { claimId; denialCodes: string[]; remarkCodes: string[]; remarkText: string; procedureCodes: string[];
  diagnosisCodes: string[]; billedAmountCents: number; serviceDate: string; clinicalSummary: string|null } & { readonly __redacted: true }
buildModelInput(claim: Claim, record: BillingRecord | null): ModelInput     // the only constructor
scrub(text: string, patient: Patient): string                               // replaces with '[REDACTED]'
loadBillingRecord(claimId: string): BillingRecord | null                    // from seed/claims.json
type ModelStep = 'triage' | 'appeal_letter'
type ModelResult<T> = { ok: true; output: T; model: string } | { ok: false; reason: 'refusal'|'truncated'|'invalid' }
interface ModelClient { readonly mode: 'live'|'replay';
  run<T>(req: { step: ModelStep; system: string; input: ModelInput; schema: z.ZodType<T> }): Promise<ModelResult<T>> }
createLiveClient(sdk?: Anthropic): ModelClient
createReplayClient(dir: string): ModelClient                                // MissingRecordingError
```

`scrub` matches, case-insensitively: full name in both orders (`Jane Doe`, `DOE, JANE`), each name part of 3+ letters as a whole word, birth date as ISO and `MM/DD/YYYY`, SSN with and without dashes, member ID.

Live call:

```ts
sdk.beta.messages.parse({
  model: 'claude-sonnet-5-6', max_tokens: 16000,
  betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
  system, messages: [{ role: 'user', content: JSON.stringify(input) }],
  output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
})
```

Check `stop_reason` first: `refusal`, then `max_tokens` as `truncated`, anything else but `end_turn` as `invalid`. A parse error from the SDK is `invalid`; `Anthropic.APIError` is rethrown so the runner retries.

Replay reads `<dir>/<step>/<claimId>.json` as `{ inputHash, handWritten: boolean, output }`. A missing file or a different `inputHash` throws; the output is still validated by `schema`.

- [ ] **Step 1: Write failing tests**

```ts
test('scrub removes DOE, JANE and 03/14/1961 and the dashless SSN', ...)
test('no seeded name, dob, ssn or memberId appears in any ModelInput', ...)  // all 10 claims
test('injection text in remarkText stays inside the JSON user message', ...)  // system prompt unchanged
test('live client sends the model, betas, fallbacks and effort above', ...)   // fake sdk
test('refusal, max_tokens and bad JSON map to the three reasons', ...)
test('replay throws on missing file and on stale inputHash', ...)
```

- [ ] **Step 2:** Run `pnpm vitest run packages/adapters`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add redaction and live/replay model client`.

---

### Task 7: Triage, letter and payload

**Files:** Create `packages/adapters/src/{triage,letter}.ts`, `packages/adapters/fixtures/replay/{triage,appeal_letter}/`, `scripts/rehash-fixtures.ts`. Test: `packages/adapters/test/{triage,letter}.test.ts`

**Consumes:** `ModelClient`, `buildModelInput`, `ModelInput`.

**Produces:**

```ts
const TriageSchema  // { recommendation: 'RESUBMIT_CORRECTED'|'APPEAL_MEDICAL_NECESSITY'|'WRITE_OFF'; confidence: 0..1; reason: string }
triage(client, input): Promise<ModelResult<Triage>>
draftLetter(client, input): Promise<ModelResult<{ letter: string }>>
fillLetter(draft: string, patient: Patient, input: ModelInput): { ok: true; letter: string } | { ok: false; problem: string }
```

The letter prompt requires: placeholders `{{PATIENT_NAME}}`, `{{MEMBER_ID}}`, `{{DATE_OF_BIRTH}}` for identity; ISO dates; no fact absent from the input.

`fillLetter` fails on: any other `{{...}}`, leftover `{{` or `}}`, a `CLM-\d+` other than `claimId`, a `(CO|PR|OA|PI)-\d+` not in `denialCodes`, an ICD-style code not in `diagnosisCodes`, a 5-digit code after `CPT` not in `procedureCodes`, a `$` amount other than the billed amount, an ISO date other than `serviceDate`, or a written-out or `MM/DD/YYYY` date.

Fixtures: triage for 1006, 1007, 1009, 1010; letter for 1007. All `handWritten: true`.

- [ ] **Step 1: Write failing tests**

```ts
test('fills the three placeholders', ...)
test.each(['{{ADDRESS}}','CLM-9999','CO-97','$1.00','2020-01-01','March 3, 2026'])('rejects %s', ...)
test('every fixture replays against the current seed', ...)
test('TriageSchema rejects confidence 1.2', ...)
```

- [ ] **Step 2:** Run `pnpm vitest run packages/adapters`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement, write fixtures, set hashes with `pnpm fixtures:rehash`.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add denial triage and appeal letter drafting`.

---

### Task 8: Step handlers and worker

**Files:** Create `apps/worker/src/handlers/{query,analyze,execute,index}.ts`, `apps/worker/src/{config,main}.ts`. Test: `apps/worker/test/{flow,exactly-once}.test.ts`

**Consumes:** everything above.

**Produces:**

```ts
type FaultPoint = 'before_record'|'after_record'|'after_submit'|'after_confirm'
createHandlers(deps: { store; portal: PortalAdapter; model: ModelClient; billing: typeof loadBillingRecord;
  fault?: (p: FaultPoint) => void }): Record<StepState, StepHandler>
loadConfig(env): Config   // MODEL_MODE overrides; else 'live' if ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, else 'replay'
```

Handlers:

- `QUEUED` returns `QUERY_PORTAL`.
- `QUERY_PORTAL`: read the claim; audit with the screenshot hash; `PAID`/`PENDING` to `COMPLETED`; `DENIED` to `ANALYZE_DENIAL` with the claim in `job.data`. Unknown claim to `FAILED` at once.
- `ANALYZE_DENIAL`, in order: any `PR-` code to `NEEDS_REVIEW` (no model call); triage; not ok, confidence < 0.7, or `WRITE_OFF` to `NEEDS_REVIEW`. `RESUBMIT_CORRECTED` needs `correctedFields`; `APPEAL_MEDICAL_NECESSITY` needs `clinicalSummary`, a draft and a passing `fillLetter`; anything missing to `NEEDS_REVIEW`. Audit the exact input sent and the output. Save the filled letter to `job.data` before requesting approval and reuse it on retry.
- `EXECUTE_COMMIT`:
  1. Read the submission for the claim. If it belongs to this job: never submit; reference in history means confirm and `COMPLETED`, else `NEEDS_REVIEW`. If it belongs to another job: `NEEDS_REVIEW`.
  2. Require an `APPROVED` request whose `payload_hash` equals `hashOf(payload)`.
  3. Re-read the claim. Changed `claimHash` or any history entry of this action type: `NEEDS_REVIEW`.
  4. `recordSubmission`, then `submit` once. A thrown error is not rethrown; go to step 5.
  5. Re-read. Reference in history: `confirmSubmission`, `COMPLETED`. Else `NEEDS_REVIEW`.

`main.ts` loops `runOnce`, sleeping 500 ms when idle, logs with Pino (redacting patient fields), and finishes the current step on SIGTERM. Under `CRASH_AT=<FaultPoint>` the fault hook does `process.kill(process.pid, 'SIGKILL')`.

- [ ] **Step 1: Write failing flow tests**

```ts
test.each(seedExpectations)('%s ends as expected', ...)     // the Task 1 table, replay mode
test('PR-1 makes no model call', ...)
test('confidence 0.69 goes to NEEDS_REVIEW', ...)
test('claim changed after approval goes to NEEDS_REVIEW and submits nothing', ...)
test('rejection leaves the portal history empty', ...)
test('unknown claim id ends FAILED after one attempt', ...)
```

- [ ] **Step 2: Write failing exactly-once tests**

```ts
test.each([['before_record','COMPLETED',1], ['after_record','NEEDS_REVIEW',0],
           ['after_submit','COMPLETED',1], ['after_confirm','COMPLETED',1]])
  ('crash %s ends %s with %i submissions', ...)             // SimulatedCrash, expire lease, run again
test('dropped submit response is confirmed, not resent', ...)  // COMPLETED, 1
test('a second job after completion submits nothing', ...)
test('a real SIGKILL at after_submit still yields one submission', ...)  // spawn main.ts with CRASH_AT
```

- [ ] **Step 3:** Run `pnpm vitest run apps/worker`. Expected: FAIL.
- [ ] **Step 4:** Implement handlers, config and main.
- [ ] **Step 5:** Run `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 6:** Hand over `feat: wire claim workflow with exactly-once submission`.

---

### Task 9: Console API

**Files:** Create `apps/console/server/{api,main}.ts`. Test: `apps/console/test/api.test.ts`

**Consumes:** `Store`, `ModelClient['mode']`, `loadBillingRecord`.

**Produces:** `buildApi(deps: { store; mode: 'live'|'replay'; screenshotDir: string; claimIds: string[]; allowedHosts: string[] }): FastifyInstance`

| Route | Result |
|---|---|
| `GET /api/meta` | `{ mode, claimIds }` |
| `GET /api/jobs` | `Job[]` without `data` |
| `GET /api/jobs/:id` | `{ job, timeline, approval }` |
| `POST /api/jobs` `{claimId}` | 201; 400 unknown claim; 409 open job |
| `POST /api/approvals/:id/decision` `{decision, payloadHash}` | 204; 409 stale |
| `GET /api/screenshots/:sha` | PNG; `sha` must match `^[0-9a-f]{64}$` |

Every request must carry an allowed `Host`; every POST must be `application/json` with no `Origin` or one whose host is allowed. No CORS headers.

- [ ] **Step 1: Write failing tests**

```ts
test('create, list and fetch a job', ...)
test('second open job gives 409', ...)
test('stale payload hash gives 409', ...)
test('foreign Host, foreign Origin and form-encoded POST are refused', ...)  // 403, 403, 415
test('screenshot path traversal is refused', ...)                            // 400 or 404
```

- [ ] **Step 2:** Run `pnpm vitest run apps/console`. Expected: FAIL.
- [ ] **Step 3:** Implement; `main.ts` also serves the built web files.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add console API with approval endpoint`.

---

### Task 10: Console UI

**Files:** Create `apps/console/web/{index.html,main.tsx,App.tsx,JobList.tsx,JobDetail.tsx,api.ts,styles.css}`, `vite.config.ts`. Test: `apps/console/test/ui.test.tsx` (Testing Library, jsdom, stubbed `fetch`)

**Consumes:** the Task 9 routes.

Behavior: poll every 2 s; a mode badge reading "Replay: recorded responses" or "Live"; claim picker with "Start job"; job list with state; detail with reason, timeline, extracted claim, screenshots and the exact payload (letter shown in full, as text); "Approve and execute" and "Reject" only in `AWAITING_APPROVAL`, disabled while sending; a 409 shows "This proposal changed. Reload and review it again."

- [ ] **Step 1: Write failing tests**

```ts
test('approve sends the payloadHash of the proposal on screen', ...)
test('buttons are absent outside AWAITING_APPROVAL', ...)
test('409 shows the reload message', ...)
test('letter markup renders as text', ...)
```

- [ ] **Step 2:** Run `pnpm vitest run apps/console`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement. Use the frontend-design skill for the styling.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add operator console`.

---

### Task 11: One-command demo

**Files:** Create `Dockerfile`, `.env.example`; modify `docker-compose.yml`, `README.md`. Test: `e2e/demo.test.ts`

**Consumes:** all apps.

Services: `db`, `portal`, `worker`, `console`, with health checks; the console runs migrations before the worker starts. Publish only `127.0.0.1:3000` (console) and `127.0.0.1:3001` (portal). The image is based on the Playwright 1.66.1 image. `portal` and `worker` share a fixed demo password and TOTP secret; screenshots live on a volume shared by `worker` and `console`. `ANTHROPIC_API_KEY` and `MODEL_MODE` pass through when set.

- [ ] **Step 1: Write the failing e2e test** (Playwright drives the console against the running stack)

```ts
test('CLM-1007: start, approve, completed, one appeal in the portal', ...)
test('CLM-1006: reject leaves portal history empty', ...)
```

- [ ] **Step 2:** Run `pnpm e2e`. Expected: FAIL (nothing listening).
- [ ] **Step 3:** Write the Docker files. README: quick start, demo walkthrough, how exactly-once works, live mode, how to reset (`docker compose down -v`), what is not built yet.
- [ ] **Step 4:** From a fresh copy of the repo in the scratchpad, with no key set: `docker compose up -d --build --wait && pnpm e2e`. Expected: PASS. Then `docker compose down -v`.
- [ ] **Step 5:** If a key is available and the user agrees to the spend, run CLM-1006 and CLM-1007 in live mode and record the fixtures (`handWritten: false`). Otherwise report that live mode is untested.
- [ ] **Step 6:** Hand over `feat: add docker compose demo and README`.
