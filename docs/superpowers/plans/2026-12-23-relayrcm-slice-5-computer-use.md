# RelayRCM Slice 5 (Computer Use) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Before drafting an appeal, Claude pages through a canvas-only letter viewer with the computer use toolset and reads the appeal deadline.

**Architecture:** The adapter opens the viewer in its own locked-down browser context and exposes a driver with three things: look, click, scroll. Every limit lives in the driver, so live and replayed runs pass through the same checks. Code verifies what Claude reports.

**Tech Stack:** As before. No new dependencies (`@anthropic-ai/sdk` 1.24.0 already types the toolset).

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md` (see "Slice 5 decisions")

## Global Constraints

- Do not commit, push, create or switch branches. Each task ends by noting a commit message for the user.
- Tools: `{ type: 'computer_toolset_20260801' }`, no beta header for it, no display-size fields. Only `screenshot`, `left_click`, `scroll` enabled. Results carry `toolset_name: 'computer'`.
- Model `claude-sonnet-5-6`, effort `medium`, server-side refusal fallback on. The conversation is append-only: assistant content goes back unchanged.
- At most 5 actions (clicks and scrolls) and 8 model turns. Screenshots are 1024x768 at scale 1, so coordinates are page pixels.
- The viewer context makes no request except GET of that claim's viewer page.
- The mock letter holds no patient details.
- Do not add anything to the claim page: the selector-repair recordings depend on it.

## Review Focus

1. Claude asks for a sixth action, or to type: refused, nothing happens, no report means review.
2. The letter tells Claude to go elsewhere or send something: no request leaves the viewer.
3. The report names another claim, an impossible date, or comes without any look: review.
4. The portal asks for a sign-in code at this point: the job pauses and resumes without asking for triage again.
5. The deadline passes while the proposal waits for approval: nothing is sent.

---

### Task 1: The canvas viewer on the mock portal

**Files:** Modify `seed/claims.json`, `packages/domain/src/types.ts`, `apps/mock-payer-portal/src/{views,server,seed}.ts`. Test: `apps/mock-payer-portal/test/letter.test.ts`

**Interfaces:** Produces `SeedSchema.letters: { claimId, appealDeadline }[]` (CLM-1007: `2030-06-30`, far off so the demo does not expire); `PortalOptions.letters?` overriding the seed's; `GET /claims/:id/letters` (session required, 404 without a letter): a page that is one 1024x768 `<canvas>` and an inline script, no header and no links. Page 1 shows the claim number and a drawn button `Next page` at x 880-1000, y 710-750; page 2 shows `Appeal deadline: YYYY-MM-DD`, the claim number and `Previous page` at x 24-144.

- [ ] **Step 1: Failing tests**

```ts
test('the viewer needs a session', ...)
test('a claim without a letter is 404', ...)
test('the page is a canvas with the letter only: no links, no patient details', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/mock-payer-portal`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same. Expected: PASS.
- [ ] **Step 5:** Note `feat: add a canvas-only letter viewer to the mock portal`.

### Task 2: The locked-down driver

**Files:** Create `packages/adapters/src/viewer.ts`. Modify `packages/adapters/src/{portal,index}.ts`. Test: `packages/adapters/test/viewer.test.ts`

**Interfaces:** Consumes Task 1. Produces:

```ts
export type ViewerAction =
  | { name: 'screenshot' }
  | { name: 'left_click'; coordinate: [number, number] }
  | { name: 'scroll'; scroll_direction: 'up' | 'down' | 'left' | 'right'; scroll_amount: number; coordinate?: [number, number] };
export interface Viewer {
  /** Parses and checks an action, then does it. A screenshot returns the PNG. */
  perform(name: string, input: unknown): Promise<{ ok: true; png?: Buffer } | { ok: false; problem: string }>;
  readonly log: { name: string; input: unknown; problem?: string }[];
  /** The last thing looked at, saved; null if never looked. */
  lastScreenshot(): Promise<string | null>;
  close(): Promise<void>;
}
// on PortalAdapter; null when the claim has no letter:
openLetter(claimId: string): Promise<Viewer | null>;
```

`openLetter` signs in through the usual path (so `MfaRequiredError` propagates), then copies the cookies into a new context with every other request aborted.

- [ ] **Step 1: Failing tests**

```ts
test('look, click Next, look: the second picture is page 2', ...)   // compare with a render made by the test itself
test.each(['type', 'key', 'right_click', 'left_click_drag'])('%s is refused', ...)
test('a sixth action is refused; screenshots do not count', ...)
test.each([[-1, 10], [1024, 10], [10, 768]])('a click at %i,%i is refused', ...)
test('nothing but the viewer page can be requested', ...)           // script navigates and fetches; the portal sees neither
test('a claim without a letter gives null', ...)
test('in code mode it stops at the code', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/viewer`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm vitest run packages/adapters`. Expected: PASS.
- [ ] **Step 5:** Note `feat: drive the letter viewer within fixed limits`.

### Task 3: Claude's side

**Files:** Create `packages/adapters/src/deadline.ts`, `packages/adapters/src/model/computer.ts`, `packages/adapters/fixtures/replay/letter/CLM-1007.json`. Modify `model/{client,live,replay}.ts`. Test: `packages/adapters/test/computer.test.ts`

**Interfaces:** Consumes `Viewer`. Produces:

```ts
export type LetterReport = { claimId: string; appealDeadline: string };
export interface ViewerModel {
  readonly mode: 'live' | 'replay';
  readLetter(claimId: string, viewer: Viewer): Promise<ModelResult<LetterReport>>;
}
// createLiveClient and createReplayClient return ModelClient & ViewerModel.
export async function readDeadline(model: ViewerModel, viewer: Viewer, claim: Claim):
  Promise<{ ok: true; deadline: string; screenshotSha256: string } | { ok: false; problem: string }>;
```

Claude reports through a client tool `report_letter` (`strict: true`, `claimId`, `appealDeadline`); `tool_choice` is `{ type: 'auto', disable_parallel_tool_use: true }`. Before writing the loop, check the request against the computer use docs, including whether the fallback model accepts the toolset. Several blocks in one turn run in order, and after a failure the rest answer `Not executed: an earlier computer action in this turn failed.` A recording is `{ handWritten, inputHash, actions, output }`, hashed over the prompt and claim ID, not the pixels, which differ between machines.

`readDeadline` refuses: another claim ID, a date that is not a real calendar date or not after the date of service, or no screenshot.

- [ ] **Step 1: Failing tests** (live client with a scripted fake SDK)

```ts
test('the request holds the toolset with only three members on', ...)
test('a screenshot goes back as an image with toolset_name', ...)
test('a refused action goes back as an error, and later blocks are not run', ...)
test('earlier assistant content is sent back unchanged', ...)
test.each(['refusal', 'max_tokens', 'end_turn without a report', 'a ninth turn'])('%s gives no result', ...)
test('replay performs the recorded actions on the real viewer', ...)
test('a stale replay recording is an error', ...)
test.each(['another claim', '2030-02-30', 'before the service date', 'no screenshot'])('readDeadline refuses %s', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/computer`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm vitest run packages/adapters`. Expected: PASS.
- [ ] **Step 5:** Note `feat: read the appeal deadline with computer use`.

### Task 4: In the workflow

**Files:** Modify `apps/worker/src/{main.ts,handlers/{index,types,analyze,execute,mfa}.ts}`, `apps/worker/test/harness.ts`, `packages/orchestrator/src/store.ts`. Test: `apps/worker/test/deadline.test.ts`

**Interfaces:** Consumes Tasks 2 and 3. `HandlerDeps` gains `portal.openLetter`, `viewerModel: ViewerModel`, `today?: () => string`. `job.data.letter: { deadline, screenshotSha256 }`. `ANALYZE_DENIAL` joins the steps that can pause (`resume`, and both transitions).

In `analyzeDenial`, only for an appeal: reuse `job.data.triage` if present; reuse `job.data.letter` if present; otherwise open, read, close (always), and audit `letter_read` with the action log and the screenshot hash. No letter, no usable report, or `deadline < today()` is `NEEDS_REVIEW`. `executeCommit` checks the deadline again before recording an appeal. The worker's step timeout becomes 180 s.

- [ ] **Step 1: Failing tests**

```ts
test('an appeal reaches approval with the deadline and its page', ...)
test('a passed deadline goes to review, and no letter is drafted', ...)
test('a claim with no letter goes to review', ...)
test('a correction or write-off never opens the viewer', ...)
test('a saved deadline is not read again', ...)
test('a code asked for while reading pauses, and triage is not repeated', ...)
test('a deadline that passes before approval sends nothing', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/worker`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Note `feat: check the appeal deadline before drafting`.

### Task 5: Console

**Files:** Modify `apps/console/web/JobDetail.tsx`, `styles.css`. Test: `apps/console/test/ui.test.tsx`

Beside an appeal proposal: "Appeal deadline: 2030-06-30. Claude read this from a picture of the denial letter, so check it against the page." with the page image linked.

- [ ] **Step 1:** `test('an appeal shows the deadline and the page it was read from', ...)`. **Step 2:** `pnpm vitest run apps/console`. Expected: FAIL. **Step 3:** Implement. **Step 4:** Same. Expected: PASS.
- [ ] **Step 5:** Note `feat: show the deadline Claude read`.

### Task 6: Demo

**Files:** Modify `README.md`, `e2e/demo.test.ts`

README gets "A screen code cannot read": what Claude can do there, the limits, that replay steps are hand-written and report a fixed date whatever the screen shows, that live has not been run, and that pictures cannot be redacted. e2e asserts the deadline is shown for CLM-1007.

- [ ] **Step 1:** Edit both.
- [ ] **Step 2:** `pnpm db:up && pnpm test && pnpm typecheck`, then stop `db`.
- [ ] **Step 3:** For `PORTAL_MFA` = `totp`, `code`: `docker compose -p relayrcm-e2e down -v`, `up -d --build --wait`, `pnpm e2e`. Expected: PASS both (the recorded clicks work on the container's fonts). Finish with `down -v` on that project only. Look at the approval screenshot.
- [ ] **Step 4:** Note `feat: show computer use in the demo`.
