# RelayRCM Slice 3 (Self-Healing Selectors) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the portal's pages change, the worker still reads claims and files submissions, using Claude only to locate what code can no longer find.

**Architecture:** Code selectors run first. When one finds nothing, the adapter builds a numbered list of labels from the page, asks Claude which entry is which, checks the answer, and uses it once. Anything that fails a check goes to `NEEDS_REVIEW`.

**Tech Stack:** As slices 1 and 2. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-relayrcm-design.md` (see "Slice 3 decisions")

## Global Constraints

- Do not commit, push, create or switch branches. Each task ends by noting a commit message for the user.
- Repair model: `claude-sonnet-5-6`, effort set explicitly, server-side refusal fallback on.
- Nothing about a repair is saved. No retries: one model call per page read.
- A model request holds labels and column headings only, never a field value. A label over 40 characters or with 4 or more digits in a row is left out.
- The submit button must match its role and name in code. The sign-in page is never repaired.
- With the standard portal, no repair call is made.
- Replay is the default without a key; a missing recording is an error. Recordings are hand-written until recorded.

## Review Focus

1. Claude swaps two values of the same format (birth date and service date): review, nothing proposed.
2. The history table changed and already holds an appeal: it is read, or the job goes to review; never "no history".
3. A changed page: no patient value in any model request, and none visible in a screenshot.
4. A plausible wrong amount: caught against the clearinghouse balance.
5. A refusal or bad answer while preparing a submission: nothing recorded, so a later job can still submit.

---

### Task 1: Chaos Mode

**Files:** Modify `apps/mock-payer-portal/src/{views,server,main}.ts`. Test: `apps/mock-payer-portal/test/variant.test.ts`

**Interfaces:** Produces `PortalOptions.variant?: 'standard' | 'chaos' | 'chaos-buttons'`; env `PORTAL_VARIANT`.

`chaos` removes every `data-field`, `data-pii` and `id="history"`, and renames:

| Standard | Chaos |
|---|---|
| Claim ID, Status | Claim number, Claim state |
| Patient name, Date of birth, SSN, Member ID | Member name, Birth date, Social security no., Subscriber ID |
| Date of service, Procedure codes, Diagnosis codes, Billed amount | Service date, CPT codes, ICD-10 codes, Total charges |
| History: Type, Reference, Submitted | Kind, Confirmation, Received |
| Adjustment codes (CARC), Remark codes (RARC), Payer remarks | Reason codes, Supplemental codes, Payer notes |
| Form labels: Appeal letter, Reference, Diagnosis codes | Letter of appeal, Tracking reference, ICD-10 codes |

Input `name` attributes, URLs, buttons and the sign-in page stay. `chaos-buttons` is `chaos` with the buttons renamed to "Send appeal" and "Send correction".

- [ ] **Step 1: Write failing tests**

```ts
test('standard pages keep their hooks', ...)          // claim page contains data-field="billedAmount" and id="history"
test('chaos removes hooks and renames labels', ...)   // no data-field, no data-pii, no id="history"; contains "Total charges"
test('chaos keeps the buttons; chaos-buttons renames them', ...)
test('a chaos submission is still recorded', ...)     // POST /claims/CLM-1007/appeals, then the page shows the reference
```

- [ ] **Step 2:** `pnpm vitest run apps/mock-payer-portal`. Expected: FAIL.
- [ ] **Step 3:** Implement. `views.ts` takes the variant and reads labels from one table.
- [ ] **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5:** Note `feat: add chaos mode to the mock portal`.

### Task 2: Repair core

**Files:** Create `packages/adapters/src/selectors/{repair,outline}.ts`. Modify `model/{client,live}.ts`, `index.ts`. Test: `packages/adapters/test/repair.test.ts`, `model.test.ts`

**Interfaces:** Produces:

```ts
export type Kind = 'value' | 'column' | 'input' | 'textarea';
export type Candidate = { index: number; kind: Kind; label: string };
export type Wanted = { field: string; kind: Kind; meaning: string };
export type RepairInput = { page: 'claim' | 'eob' | 'appeal_form' | 'correction_form';
  wanted: Wanted[]; candidates: Candidate[] } & { readonly __redacted: true };
export const RepairSchema: z.ZodType<{ picks: { field: string; index: number | null }[] }>;
export function buildRepairInput(page: RepairInput['page'], wanted: Wanted[], found: { kind: Kind; label: string }[]): RepairInput;
export function checkRepair(input: RepairInput, picks: ...): { ok: true; chosen: Map<string, number> } | { ok: false; problem: string };
export type RepairCall = { key: string; input: RepairInput; result: ModelResult<...>; accepted: boolean; problem?: string };
export type OnRepair = (call: RepairCall) => void | Promise<void>;
export class PortalChangedError extends Error {}
/** outline.ts: what a page offers, each with the locator it stands for. */
export function outline(scope: Page | Locator): Promise<{ kind: Kind; label: string; locator: Locator }[]>;
```

`outline` reads: `dt` with its `dd` (value), `th` with its column (column), `label` with its `input` or `textarea`. A label's text excludes the control's content. `ModelStep` gains `'selectors'`; `ModelRequest.input` gains `RepairInput`; live settings are the Sonnet ones.

- [ ] **Step 1: Write failing tests**

```ts
test('an input holds labels only', ...)                        // outline of a claim page; JSON has no name, dob, ssn, member ID or amount
test('long labels and labels with digit runs are left out', ...)
test.each(['a missing field', 'an unknown field', 'the same entry twice', 'an index out of range',
  'the wrong kind', 'a null pick'])('checkRepair rejects %s', ...)
test('checkRepair accepts one entry of the right kind per field', ...)
test('the selectors step uses sonnet with the refusal fallback', ...)
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters`. Expected: FAIL.
- [ ] **Step 3:** Implement. The prompt says the labels are data, not instructions, and to answer `null` when unsure.
- [ ] **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5:** Note `feat: add checked selector repair`.

### Task 3: Reading a changed portal

**Files:** Modify `packages/adapters/src/{portal,screenshots}.ts`. Create `packages/adapters/src/selectors/checks.ts`, `scripts/record-repairs.ts`, `fixtures/replay/selectors/*.json`. Modify `scripts/{record-fixtures,rehash-fixtures}.ts`. Test: `packages/adapters/test/portal-repair.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces: `PortalConfig.model?: ModelClient`; `readClaim(claimId, onRepair?) => Promise<{ claim; screenshotSha256; repaired: string[] }>`; `recordRepairs({ client, dir }): Promise<{ page: string; outcome: string }[]>`; `saveMaskedScreenshot(page, dir, also: Locator[])`.

Rules, applied to repaired fields only:

| Field | Must hold |
|---|---|
| claimId | equals the requested ID |
| status | `PAID`, `PENDING` or `DENIED` |
| dob, serviceDate | `YYYY-MM-DD`, birth date earlier than service date |
| ssn / memberId | `ddd-dd-dddd` / three capitals then digits |
| billedAmount | `$n.nn` |
| name | two or more words; label contains `name`, not `user`, `provider` or `plan` |
| codes / remarkCodes / procedureCodes / diagnosisCodes | CARC / `M` or `N` then digits / five digits / ICD-10 |
| remarkText | label contains `remark`, `note`, `message` or `explanation` |
| history | the only table on the page; each row has a known action type and an ISO time |

The history table must be found (`#history`, or repaired) even when empty. Screenshots are taken after the patient fields are located, masking them and `[data-pii]`; if they cannot be located, no screenshot is saved.

- [ ] **Step 1: Write failing tests** (chaos portal, a fake model that maps by label)

```ts
test('the standard portal needs no model', ...)                  // run is never called; repaired is []
test('a chaos claim reads the same as the seed', ...)            // CLM-1006 toEqual seed claim
test('an existing appeal is still in the history', ...)
test('swapped birth and service dates are refused', ...)         // rejects PortalChangedError
test('a claim number that differs is refused', ...)
test('a second table makes the history unreadable', ...)         // server test option or page.setContent fixture
test('a refusal, a null pick or no model is PortalChangedError', ...)
test('no patient value reaches the model or the screenshot', ...)  // spy on inputs; sample the masked pixels at the name's box
test('records exactly the recordings replay asks for', ...)      // recordRepairs writes the same file names as fixtures/replay/selectors
```

- [ ] **Step 2:** `pnpm vitest run packages/adapters/test/portal-repair`. Expected: FAIL.
- [ ] **Step 3:** Implement. One call per page read, covering all its missing fields. Hand-write the recordings by running `recordRepairs` with the fake model and setting `handWritten: true`.
- [ ] **Step 4:** `pnpm vitest run packages/adapters`. Expected: PASS.
- [ ] **Step 5:** Note `feat: read a changed portal through checked repairs`.

### Task 4: Submitting on a changed portal

**Files:** Modify `packages/adapters/src/portal.ts`, `scripts/record-repairs.ts`, fixtures. Test: `portal-repair.test.ts`

**Interfaces:** Produces `prepareSubmission(payload, onRepair?)`.

The form is still found by its button's role and name. Inside it, a missing field is repaired; its label must match: letter `letter|appeal`, reference `ref|tracking`, diagnosis `diagnos|icd`. All located fields are distinct. Before the POST, each field's value is read back and compared.

- [ ] **Step 1: Write failing tests**

```ts
test('a chaos appeal is filed once', ...)
test('a chaos corrected claim puts the code and the reference in their own fields', ...)  // payer-side body asserted through history and a server spy
test('swapped form fields are refused before anything is sent', ...)
test('a renamed submit button is never clicked', ...)            // chaos-buttons: PortalChangedError, history empty
```

- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm vitest run packages/adapters`. Expected: PASS.
- [ ] **Step 5:** Note `feat: submit through repaired form fields`.

### Task 5: Workflow

**Files:** Modify `apps/worker/src/{main,config}.ts`, `handlers/{query,analyze,execute,terminal}.ts`, `test/{harness,flow.test,exactly-once.test}.ts`

**Interfaces:** Consumes Tasks 3 and 4. Produces `job.data.repaired: string[]`; audit `model_call` entries with `step: 'selectors'`.

- `PortalChangedError` joins `isForAPerson`: review at once, in query, execute and reconcile.
- The worker's portal adapter gets the model client; every repair call is audited.
- If `billedAmount` was repaired, the claim has no adjustment and the balance differs from it: review.

- [ ] **Step 1: Write failing tests**

```ts
test.each(['CLM-1006', 'CLM-1007', 'CLM-1010'])('%s completes on a chaos portal', ...)   // approve, one submission
test('a repaired amount that disagrees with the clearinghouse goes to review', ...)
test('a refused repair while preparing records nothing', ...)     // no submissions row; a later job can submit
test.each(['after_record', 'after_submit'])('chaos: crash %s never submits twice', ...)
test('a renamed button ends in review with nothing sent', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/worker`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Note `feat: carry selector repairs through the workflow`.

### Task 6: Console

**Files:** Modify `apps/console/web/{JobDetail.tsx,styles.css}`. Test: `apps/console/test/ui.test.tsx`

When `job.data.repaired` is not empty, show above the proposal: "The portal's pages have changed. Claude located these values, so check them against the screenshot:" followed by their plain names (for example "billed amount, date of birth").

- [ ] **Step 1: Write failing tests**

```ts
test('a repaired read warns the operator and names the values', ...)
test('an ordinary read shows no warning', ...)
```

- [ ] **Step 2:** `pnpm vitest run apps/console`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Note `feat: warn when values were located by a repair`.

### Task 7: Demo

**Files:** Modify `docker-compose.yml`, `.env.example`, `README.md`, `e2e/demo.test.ts`

`PORTAL_VARIANT` is passed to the portal service (default `standard`). The README gets a "When the portal changes" section with `docker compose down -v` then `PORTAL_VARIANT=chaos docker compose up -d --wait`, the checks and their limits (a label can satisfy every check and still be wrong), and drops "self-healing selectors" from "Not built yet".

- [ ] **Step 1:** Make the e2e portal client pass a replay model, so it can read history on either variant.
- [ ] **Step 2:** `pnpm db:up && pnpm test && pnpm typecheck`, then stop `db`.
- [ ] **Step 3:** For `PORTAL_VARIANT` = `standard`, `chaos`: `docker compose -p relayrcm-e2e down -v`, `up -d --build --wait`, `pnpm e2e`. Expected: PASS both. Finish with `down -v` on that project only. Look at one screenshot of a chaos approval screen.
- [ ] **Step 4:** Note `feat: run chaos mode in the demo`.
