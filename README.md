# RelayRCM

Checks and fixes denied healthcare claims on a legacy payer portal. Ordinary code controls every step, Claude does narrow reading and drafting jobs, and nothing irreversible happens without a person's approval.

Everything here is fake: the payer ("Northbridge Health Plan"), the patients and the claims. It is a demo, not a HIPAA-compliant system.

## Run it

You need Docker.

    docker compose up -d --build --wait

Open http://localhost:3000. The mock payer portal is at http://localhost:3001 (`biller` / `demo-pass`, TOTP secret `JBSWY3DPEHPK3PXP`).

Pick a claim and press **Start job**:

| Claim | What happens |
|---|---|
| CLM-1007 | Denied as not medically necessary. An appeal letter is drafted and waits for your approval |
| CLM-1006 | Denied for a bad diagnosis code. A corrected claim waits for your approval |
| CLM-1008 | Patient deductible. Goes to review without calling a model |
| CLM-1009 | Missing data that the billing record does not have. Goes to review |
| CLM-1010 | Filing limit expired. A write-off is proposed, which goes to review for now |
| CLM-1001 to 1005 | Paid or pending. Nothing to do |

Reset everything with `docker compose down -v`. Once a claim has had a submission, no later job submits for it again, so reset to replay the demo. Restarting only the portal forgets its history, which the worker treats as a reason to ask a person.

## Recorded or live

Without a key the console says **Replay: recorded responses**. The answers in `packages/adapters/fixtures/replay/` are currently hand-written, not recorded from a model. For live calls:

    cp .env.example .env    # then set ANTHROPIC_API_KEY
    docker compose up -d --wait

Live mode has not been run against the real API yet. To replace the hand-written answers with real ones (at most eight calls, which cost money):

    pnpm fixtures:record
    pnpm test

Only denial codes, remarks, procedure and diagnosis codes, amount, date of service, claim ID and the clinical summary are sent. The patient's name, birth date, SSN and member ID are stripped from free text first, in the common ways of writing them. It will not catch a nickname, a misspelling or an unusual format.

## Why a claim is not submitted twice

1. Approval is tied to a hash of the exact payload on screen.
2. Before sending, the claim is read again. If it changed, or the payer already shows that action, a person decides.
3. A row unique to the claim, with a reference, is committed before anything is sent.
4. The request is sent once. It goes outside the browser's network stack, because Chromium resends a POST when a connection drops.
5. After any crash or error, the worker only looks for its reference at the payer. It never sends again. Not found means a person checks.

Code catches some wrong claim IDs, codes, amounts and dates in a drafted letter, when they are written the usual way. It misses other forms and cannot check the medical statements, so read the letter before approving.

## Develop

    pnpm install
    pnpm --filter @relayrcm/adapters exec playwright install chromium
    pnpm db:up
    pnpm test
    pnpm typecheck
    pnpm e2e            # needs the full stack running on an empty database

## Not built yet

Green-screen terminal and write-off posting, self-healing selectors, pause for emailed or texted codes, Computer Use, OpenTelemetry, Kubernetes and Azure files. There are no user accounts: the console listens on localhost only.
