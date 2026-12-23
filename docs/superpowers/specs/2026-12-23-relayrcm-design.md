# RelayRCM design

Date: 2026-12-23. Status: approved 2026-12-23.

## Intent

RelayRCM reconciles healthcare claims and triages denials across legacy payer systems. Ordinary code controls every step. Claude does narrow reading and classification jobs. Nothing irreversible happens without a person's approval.

It is a portfolio project: a reviewer should be able to clone it, run it, watch a claim move through, and see in the code why it is safe. Everything runs against mock systems with fake data.

## Goals

- `docker compose up` starts the whole demo, with or without a Claude API key.
- One denied claim goes end to end: portal login with TOTP, read the EOB, triage, human approval, submission.
- A worker killed at any point never causes a second submission.
- Every state change, model call and approval can be traced afterwards.

## Non-goals

- Real payers, real patient data, or a HIPAA compliance claim.
- Console user accounts. It listens on localhost only.
- Deploying to Azure. The deployment files are written, not applied.

## Anti-goals

- A model choosing what happens next, or triggering an irreversible action.
- A demo that only works with a live API key.
- Hiding an unclear outcome behind an automatic retry.

## Approaches considered

1. **One thin path first (chosen).** A working demo early, at the cost of revisiting some code as adapters are added.
2. **Layer by layer (the original five milestones).** Less rework, but nothing runs end to end until the fourth milestone.

## Build order

Each slice gets its own plan and ends in something runnable.

1. **Thin path:** mock portal, job engine, portal adapter, denial triage, approval console, redaction, audit log.
2. **Terminal:** mock green screen over SSH, terminal adapter, screen classification, write-off posting.
3. **Self-healing selectors:** portal Chaos Mode and the Claude fallback.
4. **Human MFA:** pause for an emailed or texted code, then resume.
5. **Computer Use:** a canvas-only screen, at most 5 actions.
6. **Hardening:** OpenTelemetry, Kubernetes manifests (Deployment, CronJob, Secret, Postgres StatefulSet), AKS and container registry config.

## Stack

TypeScript in strict mode, Node, pnpm workspaces, Zod at every boundary. Postgres with Drizzle. Playwright, `ssh2`, `otpauth`. Vite + React console with a small Node API. Pino logs. Anthropic TypeScript SDK.

Layout: `apps/mock-payer-portal`, `apps/mock-terminal`, `apps/console`, `apps/worker`, `packages/orchestrator`, `packages/adapters`, `infra/`.

## Job engine

### States

```
QUEUED -> QUERY_PORTAL -> ANALYZE_DENIAL -> AWAITING_APPROVAL -> EXECUTE_COMMIT -> COMPLETED
```

- `QUERY_TERMINAL` is added after `QUERY_PORTAL` in slice 2, and `AWAITING_MFA` in slice 4.
- A paid or pending claim goes from `QUERY_PORTAL` to `COMPLETED` with no action.
- `REJECTED`: the operator refused the proposal.
- `NEEDS_REVIEW`: a person has to look. Reached on any unclear outcome.
- `FAILED`: a read-only step ran out of retries.

`REJECTED`, `NEEDS_REVIEW` and `FAILED` are closed, view-only end states. A person can start a new job for the claim, but once a claim has any `submissions` row, no later job submits for it; it goes to `NEEDS_REVIEW`.

Login is not a saved state. A browser session cannot be restored from a database row, so each portal step logs in if it has no live session.

### Workers

A worker takes a job with `SELECT ... FOR UPDATE SKIP LOCKED`, records a lease with a token and expiry, and commits. It renews the lease while working. State updates succeed only with the current token, so a stalled worker cannot overwrite its replacement. An expired lease makes the job available again.

Read-only steps retry with backoff, up to 3 attempts, each with a timeout. A claim can have only one open job.

Tables: `jobs`, `job_steps`, `approval_requests`, `submissions`, `audit_logs`.

### Submitting exactly once

Actions are tagged `READ_ONLY` or `IRREVERSIBLE`. For an irreversible action:

1. An approval is tied to a hash of the exact payload shown to the operator.
2. Before submitting, the worker re-reads the claim. If the claim changed, go to `NEEDS_REVIEW`.
3. If the payer history already shows this kind of action on this claim, do not submit. Go to `NEEDS_REVIEW`.
4. Write a `submissions` row with a unique reference, unique per claim and action type, and commit it.
5. Submit once, sending the reference.
6. Confirm the reference appears in the payer history, then mark `COMPLETED`.

A worker that recovers a job with a `submissions` row never submits. It looks for the reference: found means `COMPLETED`, not found means `NEEDS_REVIEW`, because the request may still be in flight.

### What gets submitted

Code builds every payload. Corrected values come from a seeded mock billing record. For an appeal, Claude drafts the letter text from the denial and a fake clinical summary in that record. The operator approves or rejects but cannot edit. The approval hash covers the final letter. If the record lacks a needed value, the job goes to `NEEDS_REVIEW`.

The draft uses placeholders such as `{{PATIENT_NAME}}` and `{{MEMBER_ID}}`, which code fills in after the call. A letter with an unknown or unfilled placeholder, or a claim ID, code, amount or date that does not match the input, goes to `NEEDS_REVIEW`. Claude cannot check its own facts this way, so the operator reads the whole letter before approving. Drafting happens within `ANALYZE_DENIAL`, and the saved letter is reused on retry.

### Patient responsibility

A denial carrying any `PR-` code, such as `PR-1` (deductible), goes to `NEEDS_REVIEW` by a code rule, without calling the model. That money is normally billed to the patient, so it must not be written off.

## Claude steps

Every call returns structured output checked against a Zod schema. A refusal, truncated or invalid output goes to `NEEDS_REVIEW` for triage, and fails the step for read-only helpers. Payer text is treated as data, never as instructions.

| Step | Slice | Model | Limits |
|---|---|---|---|
| Denial triage | 1 | `claude-sonnet-5-6`, effort set explicitly, server-side refusal fallback on | Returns `RESUBMIT_CORRECTED`, `APPEAL_MEDICAL_NECESSITY` or `WRITE_OFF`, a confidence and a reason |
| Appeal letter draft | 1 | `claude-sonnet-5-6`, effort set explicitly, server-side refusal fallback on | Only for `APPEAL_MEDICAL_NECESSITY`. Returns letter text with placeholders. Invalid or refused goes to `NEEDS_REVIEW` |
| Screen classification and keystrokes | 2 | `claude-haiku-5-5` | Code recognises known screens first; the model is asked only about an unrecognised navigation screen. Keys checked against an allowlist. The commit key `F10` is never accepted from the model, and the screen that commits must be recognised by code |
| Selector repair | 3 | `claude-sonnet-5-6` | Deterministic selectors first. For a submit button, the repaired element must also match the expected role and name, or the job goes to `NEEDS_REVIEW` |
| Canvas click | 5 | Current computer use toolset (`computer_toolset_20260801`, check the docs when building) | Read-only navigation, 5 actions, locked-down browser session |

Confidence below 0.7 goes to `NEEDS_REVIEW`. The score is the model's own estimate, so it can only hold a job back, never skip approval.

**Replay mode** returns recorded responses keyed by step and input, and is the default when no key is set. The console shows which mode is running. A missing recording is an error, not a guess. Tests use replay. Until there is a key to record with, fixtures are hand-written and labelled as such.

## Data sent to Claude

Only an allowlist of fields is sent: denial codes, remark text, procedure and diagnosis codes, amounts, dates of service, the claim ID, and the clinical summary for an appeal. Names, birth dates, SSNs and member IDs are removed, including from free text. Screenshots and DOM snapshots have those fields masked before capture. The audit log stores what was actually sent.

## Slice 2 decisions (2026-12-23)

- Code drives the terminal; Claude helps only with a navigation screen code does not recognise. A variant mode of the mock terminal relabels screens to show this.
- The terminal is the clearinghouse: it holds each claim's adjustments and is where a write-off is posted.
- A write-off needs approval and follows the same submit-once rules as a portal submission.

## Slice 3 decisions (2026-12-23)

Approaches considered for a repair:

1. **Repair each time (chosen).** Claude picks from a numbered list of elements, code verifies the pick, nothing is saved. A call on every changed page, but a bad repair cannot carry to the next claim.
2. **Repair and remember.** Fewer calls, but a wrong repair that passed the checks keeps being used.
3. **Repair with sign-off.** Safest, but jobs stall and the portal does not really heal itself.

- Only labels and column headings are sent, never a field's value.
- A picked value must have the right format, and its label must contain an expected word and be the only label on the page that does.
- The submit button and the sign-in page are never repaired.
- A history that cannot be identified is never read as empty: the job goes to review.
- The operator is told when values were located by a repair.

## Slice 4 decisions (2026-12-23)

Approaches considered for resuming a job paused on a sign-in code:

1. **Keep the page open (chosen).** The job pauses, the worker holds the code page and does other work. No portal session is stored; a worker restart costs a second code.
2. **Wait in place.** Simplest, but one unanswered code stalls every job.
3. **Save the half-finished sign-in, encrypted.** Survives restarts, but the database holds something that can get into the portal.

- Only a person types the code. It is never sent to Claude or logged, and is erased when taken for use.
- One sign-in is in progress at a time; every job that needs it waits for the same code.
- After the portal refuses the code three times, the waiting jobs go to review. Nothing asks for a new code by itself.
- Resuming after a submission was recorded only looks for it. It never sends.

## Slice 5 decisions (2026-12-23)

Approaches considered for a screen code cannot read:

1. **Computer use (chosen).** Claude sees screenshots and chooses each click or scroll; code carries it out. Without a key the steps are hand-written, which shows the guardrails but not that Claude can do the task.
2. **Claude points, code clicks.** Simpler, but not computer use.
3. **Read only.** Safest, but breaks when the viewer's controls move.

- The screen is the payer's letter viewer, drawn on a canvas. Before drafting an appeal, the job reads the appeal deadline on page 2.
- A passed deadline sends the job to review. Otherwise the operator sees the date and the page it was read from.
- Code cannot black out anything in a picture, so the mock letter holds no patient details. A real viewer could not be used this way without solving that.
- A locked-down browser session inside the worker, not a separate container: weaker isolation, one service fewer.
- 5 actions means clicks and scrolls; looking does not count.

## Slice 6 decisions (2026-12-23)

Approaches considered for proving the Kubernetes files:

1. **Run them on a local kind cluster (chosen).** Proves they work, at the cost of one more tool and a slower check.
2. **Check them without running.** Shows only that they are well formed.

- Tracing is spans written by hand, with a short list of attributes. No automatic instrumentation, which would record URLs and SQL. Errors are recorded by type, never by message.
- A nightly task queues claims that have never had a job. It approves nothing.
- One worker: the sign-in page is held in its memory.
- The console has no accounts, so no other pod may reach it.
- Azure is Terraform for the cluster and registry, checked but never applied.
- Three faults left from slice 5 that affect live mode are fixed here.

## Slice 1 in detail

**Mock billing record:** seeded corrected values and fake clinical summaries, read by the worker.

**Mock portal**, "Northbridge Health Plan" (invented): server-rendered, password plus TOTP, claim search, claim detail with history, HTML EOB with CARC/RARC codes, forms for an appeal and a corrected claim. 10 seeded claims mixing paid, pending and denied, including `CO-16`, `CO-50` and `PR-1`. The TOTP secret is a seeded demo value.

**Console:** job list with live state, job detail with timeline, extracted data and screenshots, the proposed payload, Approve and Reject, and a button to start a job for a claim. It polls the API.

**Write-off** proposals go to `NEEDS_REVIEW` until slice 2, where the terminal can post the adjustment.

**Audit log:** append-only. Records transitions, redacted prompts, model outputs, screenshot hashes and approval decisions.

## Done when (slice 1)

- A fresh clone runs the demo with `docker compose up` and no API key.
- A denied claim can be approved and appears once in the portal history.
- A rejected claim leaves the portal unchanged.
- Tests kill the worker before and after each step of a submission and never produce a second one.
- Two workers running at once never process the same job.
- A test shows no seeded name, birth date, SSN or member ID in any model request.

## Left to the builder

Table columns, API routes, console styling, the wording of prompts, seed data details, retry delays and timeouts.
