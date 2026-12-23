# RelayRCM Slice 4 (Sign-In Code Pause) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the portal emails a sign-in code, the job pauses, a person types the code in the console, and the job carries on.

**Architecture:** The adapter keeps the code page open and reports a challenge ID. Jobs that hit it move to `AWAITING_MFA`, remembering which step to return to. A submitted code makes the job leasable again, and the same worker types it in.

**Tech Stack:** As before. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md` (see "Slice 4 decisions")

## Global Constraints

- Do not commit, push, create or switch branches. Each task ends by noting a commit message for the user.
- The code appears in no audit row, job data, reason, error or log, and no model request. It is erased when taken for use.
- One sign-in in progress per adapter. While it is pending, nothing starts another.
- A code is six digits, valid 10 minutes, and refused for good after three wrong tries.
- The sign-in and code pages are never repaired by the model.
- With `PORTAL_MFA` unset, sign-in works as before and no job pauses.

## Review Focus

1. A code arrives twice, or for an older challenge: refused, never typed.
2. The pause happens while checking a submission: resuming only checks.
3. Two jobs need the portal at once: one code is sent, and one entry frees both.
4. The worker restarts while jobs wait: they get a new code and say why.
5. Three wrong codes: every waiting job goes to review, and no new code is sent by itself.

---

### Task 1: Emailed codes on the mock portal

**Files:** Modify `apps/mock-payer-portal/src/{views,server,main}.ts`. Test: `apps/mock-payer-portal/test/mfa.test.ts`

**Interfaces:** Produces `PortalOptions.mfa?: 'totp' | 'code'` (default `totp`), `codeTtlMs?: number`; env `PORTAL_MFA`. `GET /verify` has label "Emailed code" and button "Verify"; `GET /outbox` (no sign-in, demo stand-in for email) lists codes newest first in `[data-code]`.

In `code` mode `/login` has no authenticator field. A right password sets a pending cookie, adds a code to the outbox and redirects to `/verify`. `POST /verify`: right code gives a session; wrong gives 401 with "That code was not accepted"; the third wrong try, or an expired challenge, redirects to `/login`.

- [ ] **Step 1: Write failing tests**

```ts
test('totp mode is unchanged', ...)
test('a password alone sends a code and gives no session', ...)
test('the right code signs in', ...)
test('a wrong code is refused, and the third ends the challenge', ...)
test('an expired code is refused', ...)                       // codeTtlMs: 0
```

- [ ] **Step 2:** `pnpm vitest run apps/mock-payer-portal`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5:** Note `feat: add emailed sign-in codes to the mock portal`.

### Task 2: The paused state

**Files:** Modify `packages/domain/src/types.ts`, `packages/orchestrator/src/{schema,store,runner,errors}.ts`; create migration `0003`. Test: orchestrator `store`, `runner`, `migrate` tests

**Interfaces:** Produces:

- `JobState` and `StepState` gain `AWAITING_MFA` (an open state). Column `jobs.mfa_code text`, never part of `Job`.
- Transitions: `QUERY_PORTAL`, `EXECUTE_COMMIT` → `AWAITING_MFA`; `AWAITING_MFA` → itself, `QUERY_PORTAL`, `EXECUTE_COMMIT`, `NEEDS_REVIEW`.
- `job.data.mfa: { challengeId: string; resume: 'QUERY_PORTAL' | 'EXECUTE_COMMIT' }`
- `submitCode(jobId, challengeId, code): Promise<void>`, throwing `StaleCodeError`
- `takeCode(job: LeasedJob): Promise<string | null>` (reads and clears in one statement, under the lease)
- `wakeWaiting(challengeId): Promise<void>` sets an empty code, meaning "look again", on waiting jobs that have none
- `leaseNext` takes an `AWAITING_MFA` job only when `mfa_code` is not null. A step that gives up in `AWAITING_MFA` ends `NEEDS_REVIEW`.

- [ ] **Step 1: Write failing tests**

```ts
test('a waiting job is not leased until a code arrives', ...)
test.each(['another challenge', 'a second code', 'a job that is not waiting'])('submitCode refuses %s', ...)
test('takeCode returns the code once, and getJob never shows it', ...)
test('wakeWaiting frees jobs on that challenge only, without overwriting a code', ...)
test('a waiting job blocks a second job for the claim', ...)
test('giving up while waiting ends NEEDS_REVIEW', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/orchestrator`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5:** Note `feat: add a paused state for sign-in codes`.

### Task 3: The adapter's challenge

**Files:** Modify `packages/adapters/src/portal.ts`. Test: `packages/adapters/test/portal-mfa.test.ts`

**Interfaces:** Consumes Task 1. Produces:

```ts
export class MfaRequiredError extends Error { challengeId: string }
export type SignInStatus = 'pending' | 'signed_in' | 'locked' | 'gone';
// on PortalAdapter:
signInStatus(challengeId: string): SignInStatus;
completeSignIn(challengeId: string, code: string): Promise<'signed_in' | 'wrong' | 'locked' | 'gone'>;
```

Sign-in runs on its own page, which stays open while a challenge is pending; any call needing a session then throws `MfaRequiredError` with the same ID, without touching the portal. `gone` covers an unknown ID and an expired challenge. A browser error while typing the code is rethrown without its text, which would contain the code.

- [ ] **Step 1: Write failing tests**

```ts
test('a read in code mode throws MfaRequiredError and sends one code', ...)
test('a second read reuses the challenge and sends nothing', ...)
test('the right code signs in and the read then works', ...)
test('wrong codes: wrong, wrong, locked, and the status stays locked', ...)
test('an expired or unknown challenge is gone', ...)
test('prepareSubmission in code mode throws before any form is touched', ...)
test('a failure while typing does not carry the code', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/portal-mfa`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm vitest run packages/adapters`. Expected: PASS.
- [ ] **Step 5:** Note `feat: hold the portal's code page open`.

### Task 4: Pause and resume

**Files:** Create `apps/worker/src/handlers/mfa.ts`. Modify `handlers/index.ts`, `test/{harness,flow.test,exactly-once.test}.ts`

**Interfaces:** Consumes Tasks 2 and 3.

`createHandlers` wraps the steps so that `MfaRequiredError` moves the job to `AWAITING_MFA` with reason "the portal sent a sign-in code". The `AWAITING_MFA` step takes the code, then by status:

| Status or result | Job |
|---|---|
| `signed_in` | back to `resume`; `wakeWaiting` |
| `wrong` | stays, reason "that code was not accepted" |
| `locked` | `NEEDS_REVIEW`; `wakeWaiting` |
| `gone` | back to `resume`, reason "that sign-in expired or the worker restarted; a new code will be sent" |

The code is passed to `completeSignIn` only when the status is `pending` and the code is not empty. A job woken with an empty code while still `pending` stays waiting.

- [ ] **Step 1: Write failing tests**

```ts
test('a job pauses, takes the code and reaches approval', ...)
test('a session lost before submitting pauses, then submits once', ...)
test('a pause while checking a submission never sends again', ...)   // expire at after_submit; one history entry
test('two jobs share one code', ...)
test('after a restart a new code is asked for', ...)                // a second adapter
test('three wrong codes end every waiting job in review, with one code sent', ...)
test('the code is in no job, audit row or step', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/worker`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Note `feat: pause jobs for a sign-in code`.

### Task 5: Console

**Files:** Modify `apps/console/server/api.ts`, `web/{JobDetail.tsx,states.ts,styles.css}`. Test: `apps/console/test/{api,ui}.test`

**Interfaces:** `POST /api/jobs/:id/code` with `{ challengeId, code }`: 204; 400 unless six digits; 409 on `StaleCodeError`.

`AWAITING_MFA` is labelled "Waiting for a sign-in code" and marked in the job list like a waiting approval. The job shows: "The payer portal sent a sign-in code. Type it here.", a field "Sign-in code" (numeric, `autocomplete="one-time-code"`), and "Send code". The field empties after sending, and a second click sends nothing.

- [ ] **Step 1: Write failing tests**

```ts
test('the api passes a six-digit code on, once', ...)
test.each(['12345', 'abcdef', ''])('the api refuses %s', ...)
test('a waiting job shows the code field and sends the challenge on screen', ...)
test('409 asks the operator to reload', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/console`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Note `feat: enter sign-in codes in the console`.

### Task 6: Demo

**Files:** Modify `docker-compose.yml`, `.env.example`, `README.md`, `e2e/demo.test.ts`

`PORTAL_MFA` is passed to the portal (default `totp`). README gets "When the portal asks for a code": `PORTAL_MFA=code docker compose up -d --wait`, the outbox at `http://localhost:3001/outbox`, and what a restart does.

- [ ] **Step 1:** e2e: with `PORTAL_MFA=code`, `startJob` enters the newest outbox code when the job asks, and the test's own portal client signs in the same way. Read the mode from the running portal (`/login` has no authenticator field), not from the shell.
- [ ] **Step 2:** `pnpm db:up && pnpm test && pnpm typecheck`, then stop `db`.
- [ ] **Step 3:** For `PORTAL_MFA` = `totp`, `code`: `docker compose -p relayrcm-e2e down -v`, `up -d --build --wait`, `pnpm e2e`. Expected: PASS both. Finish with `down -v` on that project only. Look at one screenshot of the code prompt.
- [ ] **Step 4:** Note `feat: run the sign-in code pause in the demo`.
