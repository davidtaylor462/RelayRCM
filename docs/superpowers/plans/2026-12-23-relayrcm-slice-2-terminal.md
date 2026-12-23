# RelayRCM Slice 2 (Terminal) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A denied claim is also looked up on a green-screen terminal over SSH, and an approved write-off is posted there exactly once.

**Architecture:** A mock terminal app serves 80x24 screens over SSH. A terminal adapter renders the byte stream into a grid, recognises screens in code, and asks Claude only about an unrecognised navigation screen. The job engine gains a `QUERY_TERMINAL` state and a `WRITE_OFF` action.

**Tech Stack:** As slice 1, plus `ssh2` 2.0 (check that `@types/ssh2` 1.15 matches it; if not, declare the few types used) and `@xterm/headless` 6.0.

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md`

## Global Constraints

- **Git:** never run `git commit` or `git push`; never create or switch branches. Each task ends by giving the user the commit message, ending with `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>`.
- Fake data only. No model chooses the next job state or triggers an irreversible action.
- Code recognises screens first. The model (`claude-haiku-5-5`, effort `low`, no `fallbacks`) is asked only about an unrecognised navigation screen.
- `F10` is not in the model's key set. The adjustment screen must be recognised by code and read back before `F10`.
- A write-off needs an approval tied to the payload hash, and one `submissions` row per claim, ever.
- `PR-` denials never reach a write-off.
- No name, birth date, SSN or member ID in any model request. Audit screen snapshots are scrubbed.
- Replay is the default without a key; a missing recording is an error.

## Review Focus

1. The connection drops right after `F10`: found by reference or sent to review, never posted again (Task 6).
2. The screen arrives in several packets, or the server is slow: no keys sent to a half-drawn screen (Task 3).
3. The model names the wrong screen or proposes keys outside the allowlist: nothing is sent (Task 4).
4. Posting form shows a different claim, amount or a truncated reference: no `F10` (Task 5).
5. A balance or adjustment changes between approval and posting: review, nothing posted (Task 6).

## File Structure

```
apps/mock-terminal/src/          screens.ts (pure render + key handling), server.ts (SSH), main.ts
packages/adapters/src/           submission.ts (PreparedSubmission, NotSentError, moved from portal.ts)
packages/adapters/src/terminal/  session.ts, recognise.ts, navigate.ts, adapter.ts
apps/worker/src/handlers/        terminal.ts (new); analyze.ts, execute.ts (modified)
```

---

### Task 1: Write-off action and terminal state

**Files:** Modify `packages/domain/src/types.ts`, `packages/orchestrator/src/{schema,store,runner}.ts`, `packages/orchestrator/drizzle/` (new migration). Test: `packages/orchestrator/test/store.test.ts`, `packages/domain/test/domain.test.ts`

**Produces:**

```ts
ActionType = 'CORRECTED_CLAIM' | 'APPEAL' | 'WRITE_OFF'
Payload |= { type: 'WRITE_OFF'; claimId: string; amountCents: number; reasonCode: string }
type Adjustment = { reference: string; amountCents: number; reasonCode: string; postedAt: string }
type TerminalRecord = { claimId: string; balanceCents: number; adjustments: Adjustment[] }
JobState and StepState gain 'QUERY_TERMINAL'; OPEN_STATES includes it
```

Moves: `QUERY_PORTAL` may go to `QUERY_TERMINAL` (no longer to `ANALYZE_DENIAL`); `QUERY_TERMINAL` to `ANALYZE_DENIAL`, `FAILED`, `NEEDS_REVIEW`. The open-job unique index and the `leaseNext` state list both name states, so both need the new one.

- [ ] **Step 1: Write failing tests**

```ts
test('a job in QUERY_TERMINAL is leased', ...)
test('a job in QUERY_TERMINAL blocks a second job for the claim', ...)   // OpenJobExistsError
test('a WRITE_OFF payload parses; a negative or fractional amount does not', ...)
test('migrating a slice 1 database keeps its jobs', ...)  // apply 0000-0001, insert, migrate, read
```

- [ ] **Step 2:** `pnpm db:up && pnpm vitest run packages`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement; generate the index migration with drizzle-kit. Update the existing tests that move `QUERY_PORTAL` straight to `ANALYZE_DENIAL`.
- [ ] **Step 4:** Run the tests. Expected: PASS. (Worker tests fail until Task 6; record that in the ledger.)
- [ ] **Step 5:** Hand over `feat: add write-off action and terminal state`.

---

### Task 2: Mock clearinghouse terminal

**Files:** Create `apps/mock-terminal/src/{screens,server,main,index}.ts`, `package.json`. Test: `apps/mock-terminal/test/terminal.test.ts`

**Consumes:** `Claim`, `Adjustment`.

**Produces:**

```ts
buildTerminal(opts: { seed: Claim[]; username: string; password: string; variant?: 'standard'|'relabelled';
  adjustments?: Record<string, Adjustment[]>; faults?: { dropAfterCommit?: boolean; chunkBytes?: number; delayMs?: number } })
  : { listen(port: number, host?: string): Promise<{ port: number; fingerprint: string }>; close(): Promise<void>; adjustments(claimId): Adjustment[] }
```

Every screen is 80x24, drawn with cursor positioning, its title on row 1, with no clock or other changing text:

| Screen | Title (standard) | Title (relabelled) | Keys |
|---|---|---|---|
| Login | `EDI-3270 SIGN ON` | same | type, `TAB`, `ENTER` |
| Menu | `MAIN MENU`, `1. Claim Inquiry`, `2. Post Adjustment` | `SELECT FUNCTION`, `1. Look up a claim`, `2. Adjust a balance` | `1`/`2`, `ENTER`, `F3` signs off |
| Inquiry | `CLAIM INQUIRY`, field `CLAIM ID` | `CLM LOOKUP`, field `CLM NO` | type, `ENTER`, `F3` |
| Detail | `CLAIM DETAIL`: claim id, patient name, balance, adjustment table (reference, amount, reason) | same | `F3` |
| Adjust | `POST ADJUSTMENT`: `CLAIM ID`, `AMOUNT`, `REASON`, `REFERENCE` (44 wide) | same | `TAB`, `F10` commits, `F3` |

A commit shows `ADJUSTMENT POSTED` on row 23 and lowers the balance. The terminal accepts a repeat commit, so tests can detect one. The host key is generated at start.

- [ ] **Step 1: Write failing tests** (drive with an `ssh2` client)

```ts
test('wrong password is refused', ...)
test('login, inquiry and detail show the seeded claim', ...)
test('F10 posts an adjustment with its reference and lowers the balance', ...)
test('the relabelled variant changes menu and inquiry only', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/mock-terminal`. Expected: FAIL.
- [ ] **Step 3:** Implement. `screens.ts` is pure (`state + key → state`, `state → ANSI`); `server.ts` only does SSH.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add mock green-screen terminal`.

---

### Task 3: Terminal session

**Files:** Create `packages/adapters/src/terminal/session.ts`. Test: `packages/adapters/test/session.test.ts`

**Consumes:** `buildTerminal`.

**Produces:**

```ts
type Key = 'TAB'|'ENTER'|'F3'|'F10'
openSession(cfg: { host; port; username; password; hostFingerprint?: string; insecureHostKey?: boolean; timeoutMs?: number })
  : Promise<TerminalSession>
interface TerminalSession {
  screen(): string[]                                        // 24 rows, trailing space trimmed
  waitFor(match: (screen: string[]) => boolean): Promise<string[]>   // ScreenTimeoutError
  settle(): Promise<string[]>                               // after 200 ms with no data
  press(key: Key): void; type(text: string): void; close(): void
}
```

`@xterm/headless` does the VT100 rendering. `F3` is `\x1bOR`, `F10` is `\x1b[21~`. A host key that does not match `hostFingerprint` is refused; with neither setting, the session is refused. Here `username`/`password` are the SSH credentials; the sign-on screen is filled by the adapter with the same pair.

- [ ] **Step 1: Write failing tests**

```ts
test('renders the sign-on screen as 24 rows', ...)
test('a screen split into 7-byte chunks with delays is read only when complete', ...)  // chunkBytes: 7
test('waitFor times out with the last screen in the message', ...)
test('a wrong host fingerprint is refused, and so is no setting at all', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/session`. Expected: FAIL.
- [ ] **Step 3:** Implement. `waitFor` must test only after each write has been parsed (the `write` callback).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add SSH terminal session`.

---

### Task 4: Screen recognition and Claude fallback

**Files:** Create `packages/adapters/src/terminal/{recognise,navigate}.ts`, fixtures under `replay/screen/`. Modify `src/model/{client,live,replay,record}.ts`, `src/redact.ts`. Test: `packages/adapters/test/navigate.test.ts`, `model.test.ts`

**Produces:**

```ts
type ScreenName = 'SIGN_ON'|'MENU'|'CLAIM_SEARCH'|'DETAIL_VIEW'|'ADJUSTMENT'
recognise(screen: string[]): ScreenName | null                  // standard titles only
buildScreenInput(screen: string[], goal: ScreenName, patient: Patient): ScreenInput   // scrubbed, branded
ModelStep |= 'screen'
ModelRequest.input: ModelInput | ScreenInput;  ModelRequest.key: string   // claimId, or hashOf(input).slice(0,16)
const ScreenPlanSchema = { screen: 'MENU'|'CLAIM_SEARCH'|'DETAIL_VIEW'|'UNKNOWN',
                           keys: ('1'|'2'|'TAB'|'ENTER'|'F3'|'CLAIM_ID')[] }
checkPlan(plan, at: 'MENU'|'CLAIM_SEARCH', goal: ScreenName): { ok: true } | { ok: false; problem: string }
goTo(session, goal, ctx: { claimId; patient; model; onModelCall }): Promise<string[]>   // UnknownScreenError
```

Allowlist, by where code believes it is and where it is going. Anything else is refused:

| From | Goal | Keys allowed |
|---|---|---|
| Menu | Claim search | `1 ENTER` |
| Menu | Adjustment | `2 ENTER` |
| Claim search | Detail | `CLAIM_ID ENTER` |

`goTo` knows which screen it expects, so a plan naming another screen is refused. The model is never asked about the sign-on screen or an adjustment screen. After a model-driven step the next screen is recognised by code, or is the claim search screen, which may again be unrecognised; at most 2 model calls per `goTo`. Code, not the model, substitutes `CLAIM_ID`. Live mode picks model settings by step: triage and letter as before, `screen` as in Global Constraints.

- [ ] **Step 1: Write failing tests**

```ts
test('standard screens are recognised and need no model call', ...)
test('a relabelled menu and search are handled by the model', ...)          // replay
test.each(['F10-like extra keys', 'wrong screen name', 'UNKNOWN', '2 ENTER when going to inquiry'])
  ('a plan with %s sends nothing', ...)                                     // UnknownScreenError
test('ScreenPlanSchema rejects F10', ...)
test('screen input has no patient identifiers', ...)
test('an unrecognised adjustment screen is not sent to the model', ...)
test('live screen calls use claude-haiku-5-5, effort low and no fallbacks', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement. Extend `recordFixtures` to record the two relabelled screens, and `rehash` to skip `screen/` (its file names are the hash).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: recognise terminal screens with Claude fallback`.

---

### Task 5: Terminal adapter

**Files:** Create `packages/adapters/src/{submission,terminal/adapter}.ts`; modify `portal.ts`, `index.ts`. Test: `packages/adapters/test/terminal.test.ts`

**Consumes:** `openSession`, `goTo`, `TerminalRecord`, `Payload`.

**Produces:**

```ts
createTerminalAdapter(cfg: SessionConfig & { model: ModelClient }): TerminalAdapter
interface TerminalAdapter {
  readRecord(claim: Claim, onScreen: (text: string, modelCall?: object) => Promise<void>): Promise<TerminalRecord>
  prepareAdjustment(claim: Claim, payload: Extract<Payload,{type:'WRITE_OFF'}>, onScreen): Promise<PreparedSubmission>
}
```

One SSH session per operation. `send(reference)` types the four fields, reads all four back from the grid and compares them exactly, then presses `F10` once and waits for `ADJUSTMENT POSTED`. Any failure before `F10` is written is `NotSentError`; any after it is an ordinary error. Snapshots passed to `onScreen` are scrubbed.

- [ ] **Step 1: Write failing tests**

```ts
test('reads balance and adjustments for CLM-1010', ...)
test('posts one adjustment with the reference', ...)
test('a reference too long for the field is NotSentError and posts nothing', ...)
test('a form that shows another claim id is NotSentError', ...)
test('a connection dropped after F10 throws a non-NotSentError and posted once', ...)
test('snapshots contain no patient name', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/terminal`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm vitest run packages`. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: add terminal adapter`.

---

### Task 6: Workflow

**Files:** Create `apps/worker/src/handlers/terminal.ts`; modify `handlers/{query,analyze,execute,index,types}.ts`, `config.ts`, `main.ts`, `test/{harness,flow.test,exactly-once.test}.ts`

**Consumes:** `TerminalAdapter`, `PreparedSubmission`.

**Produces:** `HandlerDeps` gains `terminal: TerminalAdapter`. Config gains `TERMINAL_HOST`, `TERMINAL_PORT` (2222), `TERMINAL_USERNAME`, `TERMINAL_PASSWORD`, `TERMINAL_HOST_FINGERPRINT`, `TERMINAL_INSECURE_HOST_KEY`.

- `QUERY_PORTAL`: a denied claim goes to `QUERY_TERMINAL`.
- `QUERY_TERMINAL`: `readRecord`, save it in `job.data.terminal`, then `ANALYZE_DENIAL`.
- `ANALYZE_DENIAL`: `WRITE_OFF` now proposes `{ amountCents: balanceCents, reasonCode: codes[0] }`; review instead if there is any adjustment or the balance is not positive. The `PR-` rule stays first.
- `EXECUTE_COMMIT` for `WRITE_OFF`: same order as slice 1. Before recording, re-read both systems: claim hash unchanged, no adjustment, balance equal to the approved amount. Reconcile looks for the reference where the action type says: terminal for `WRITE_OFF`, portal otherwise.

- [ ] **Step 1: Write failing tests**

```ts
// CLM-1010 now ends AWAITING_APPROVAL
test('an approved write-off posts once and completes', ...)
test('a rejected write-off posts nothing', ...)
test.each(['before_record','after_record','after_submit','after_confirm'])('write-off: crash %s never posts twice', ...)
  // ends COMPLETED 1, NEEDS_REVIEW 0, COMPLETED 1, COMPLETED 1
test('dropped after F10 is confirmed, not reposted', ...)
test('balance changed after approval goes to review and posts nothing', ...)
test('an existing adjustment stops the proposal', ...)
test('PR-1 with a WRITE_OFF model answer still makes no model call', ...)
test('the relabelled terminal completes the write-off', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/worker`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm test && pnpm typecheck`. Expected: PASS except console tests, if the new state breaks them.
- [ ] **Step 5:** Hand over `feat: post approved write-offs on the terminal`.

---

### Task 7: Console

**Files:** Modify `apps/console/web/{api,states,JobDetail}.tsx|ts`, `styles.css`. Test: `apps/console/test/ui.test.tsx`

Behavior: the route shows "Checking the terminal"; a write-off proposal shows "Write-off to be posted" with amount and reason code, and the gate text "Approving writes off this amount on the clearinghouse. It cannot be withdrawn from here."; terminal snapshots appear in order, monospace, 80 columns, scrolling sideways on narrow screens.

- [ ] **Step 1: Write failing tests**

```ts
test('a write-off shows its amount, reason and its own warning', ...)   // "$1,320.00"
test('terminal snapshots render as preformatted text', ...)
test('the route includes Checking the terminal', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/console`. Expected: new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Hand over `feat: show write-offs and terminal screens`.

---

### Task 8: Demo

**Files:** Modify `docker-compose.yml`, `Dockerfile`, `.env.example`, `README.md`, `e2e/demo.test.ts`

A `terminal` service, published on `127.0.0.1:2222`, with `TERMINAL_VARIANT` passed through (default `standard`). The worker sets `TERMINAL_INSECURE_HOST_KEY=true` because the mock's key changes at each start; the README says a real host needs the fingerprint.

- [ ] **Step 1: Write failing e2e test:** `CLM-1010: approve the write-off, completed, one adjustment on the terminal`.
- [ ] **Step 2:** `pnpm e2e` against the old stack. Expected: FAIL.
- [ ] **Step 3:** Update Docker files and README (terminal, variant mode, write-off row in the claim table).
- [ ] **Step 4:** `docker compose down -v && docker compose up -d --build --wait && pnpm e2e`, then again with `TERMINAL_VARIANT=relabelled`. Expected: PASS both times. Look at one screenshot of the write-off approval screen.
- [ ] **Step 5:** Hand over `feat: run the terminal in the demo`.
