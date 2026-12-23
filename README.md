# RelayRCM

Checks and fixes denied healthcare claims on a legacy payer portal and a green-screen clearinghouse terminal. Ordinary code controls every step, Claude does narrow reading and drafting jobs, and nothing irreversible happens without a person's approval.

Everything here is fake: the payer ("Northbridge Health Plan"), the clearinghouse, the patients and the claims. It is a demo, not a HIPAA-compliant system.

## Run it

You need Docker.

    docker compose up -d --build --wait

Open http://localhost:3000. The mock payer portal is at http://localhost:3001 (`biller` / `demo-pass`, TOTP secret `JBSWY3DPEHPK3PXP`). The mock terminal is an SSH screen:

    ssh -p 2222 biller@127.0.0.1    # password demo-pass, asked again on the sign-on screen

Pick a claim and press **Start job**:

| Claim | What happens |
|---|---|
| CLM-1007 | Denied as not medically necessary. An appeal letter is drafted and waits for your approval |
| CLM-1006 | Denied for a bad diagnosis code. A corrected claim waits for your approval |
| CLM-1008 | Patient deductible. Goes to review without calling a model |
| CLM-1009 | Missing data that the billing record does not have. Goes to review |
| CLM-1010 | Filing limit expired. A write-off of the balance waits for your approval, then is posted on the terminal |
| CLM-1001 to 1005 | Paid or pending. Nothing to do |

Reset everything with `docker compose down -v`. Once a claim has had a submission, no later job submits for it again, so reset to replay the demo. Restarting only the portal forgets its history, which the worker treats as a reason to ask a person.

## When the terminal changes

Code recognises the terminal's screens by their titles. Only a screen it does not recognise goes to Claude, and only while finding its way: the answer has to name the screen code expected and give the exact keys allowed there. A screen that asks for a password or commits a change is never sent. To see it, rename some screens:

    docker compose down -v
    TERMINAL_VARIANT=relabelled docker compose up -d --wait

Start CLM-1010. The `down -v` matters: a claim that has had a submission is never submitted again, even though restarting the terminal makes it forget its adjustments. The job completes, and the audit log shows each screen Claude was asked to read. Switch back with `TERMINAL_VARIANT=standard docker compose up -d --wait`.

For a real host, set `TERMINAL_HOST_FINGERPRINT` (base64 SHA-256 of its public key). Without a fingerprint the worker refuses to connect, unless `TERMINAL_INSECURE_HOST_KEY=true` as it is here, because the mock makes a new key at every start.

## When the portal changes

Code finds everything on the portal by its own selectors. When one finds nothing, Claude is shown the page's labels, never its values, and says which label means what. Code checks the answer and uses it once; nothing is remembered. To see it, switch the portal to Chaos Mode, which renames the labels and removes the hooks:

    docker compose down -v
    PORTAL_VARIANT=chaos docker compose up -d --wait

The console says which values Claude located, so check them on the portal before approving. The screenshot cannot show all of them: patient fields are blacked out and the denial is on another page. `PORTAL_VARIANT=chaos-buttons` also renames the submit buttons: those are never repaired, so an approved job goes to review and nothing is sent.

What is checked: the label picked contains an expected word and is the only one on the page that does; each value has the right format; the claim number is the one asked for; the birth date is before the date of service; a billed amount agrees with the clearinghouse balance plus adjustments; and the history is read only when it is the one table on the page, under a history heading. A rename outside those words goes to review. A label can still satisfy every check and be wrong. And "labels" means what the page marks up as labels: a page that printed a patient's name where a label belongs would send it.

Without an API key only the mock's own Chaos Mode can be repaired, because replay has recordings for those pages alone.

## When the portal asks for a code

The portal normally takes an authenticator code, which the worker generates itself. It can email a code instead, which only a person can read:

    docker compose down -v
    PORTAL_MFA=code docker compose up -d --wait

Start CLM-1007. The job stops at **Waiting for a sign-in code**. There is no real email: open http://localhost:3001/outbox, a page that stands in for the inbox, and type the newest code into the console. The job carries on from where it stopped. If it had already recorded a submission, it only looks for it. Switch back with `PORTAL_MFA=totp docker compose up -d --wait`.

- The code is stored until the worker takes it, then erased. It is not written to the audit log and is never sent to Claude.
- One code is asked for at a time, and every job that needs the portal waits for it.
- A code works for 10 minutes. A later one is refused, a new code is emailed, and you type that one.
- The worker holds the half-finished sign-in in memory. If it restarts, the next code you type is not used: a new one is emailed and the job says so. This also means only one worker can run in this mode.
- After three wrong codes, the waiting jobs go to review.

## A screen code cannot read

The payer's denial letters are drawn on a canvas: there is no text to select and no element to click. Before drafting an appeal, Claude reads the appeal deadline there with computer use: it looks at screenshots and chooses where to click or scroll, and code carries it out. Start CLM-1007 to see it. The console shows the date beside the draft, with the page it was read from.

What Claude can do there is fixed in code, whatever it asks for:

- Look, left-click and scroll. No typing, keys or dragging.
- At most 5 clicks and scrolls, and 8 turns.
- One page, in a browser session of its own where every other request is blocked and WebRTC is removed, so clicks and script in the letter cannot send anything. DNS lookups were not checked. It runs inside the worker, not in a separate container.
- What it reports has to name the right claim and be a real date after the date of service. A passed deadline goes to review, and is checked again before sending.

Code cannot check that the date was read correctly, so compare it with the page before approving. Nor can it black anything out of a picture: whatever the viewer shows is sent to Claude. The mock letter holds no patient details, and a real viewer could not be used this way without solving that.

Without a key, the clicks are replayed for real, but they and the date were written by hand, so replay reports that date whatever the screen shows. It demonstrates the limits, not that Claude can read the letter. Live mode has not been run.

## Recorded or live

Without a key the console says **Replay: recorded responses**. The answers in `packages/adapters/fixtures/replay/` are currently hand-written, not recorded from a model. For live calls:

    cp .env.example .env    # then set ANTHROPIC_API_KEY
    docker compose up -d --wait

Live mode has not been run against the real API yet. To replace the hand-written answers with real ones (at most fifteen calls, which cost money; the letter recording is not remade this way):

    pnpm fixtures:record
    pnpm test

For the denial letter, screenshots of the viewer and the claim number are sent. For a changed portal page only its labels and column headings are sent. Otherwise only denial codes, remarks, procedure and diagnosis codes, amount, date of service, claim ID and the clinical summary are sent. The patient's name, birth date, SSN and member ID are stripped from free text first, in the common ways of writing them. It will not catch a nickname, a misspelling or an unusual format.

## Traces

The compose stack runs Jaeger: open http://localhost:16686 and pick `relayrcm-worker`. Each job step is a span, with a span inside it for each model call. A span holds the job and claim IDs, the state, the attempt, how it went and which model answered. A failure is recorded by the error's type, never its message, and nothing is instrumented automatically, so no URL, SQL or page content is exported. Without `OTEL_EXPORTER_OTLP_ENDPOINT` nothing is exported at all.

## On Kubernetes

You need Docker, [kind](https://kind.sigs.k8s.io), kubectl and `lsof`, and for `check` the setup under Develop (Node, `pnpm install` and Chromium). Stop the compose stack first, since the same ports are used.

    infra/kind-demo.sh up       # a local cluster named relayrcm, with the image built and loaded
    infra/kind-demo.sh check    # forwards the ports and runs the end-to-end test
    infra/kind-demo.sh down     # deletes the cluster

To use the console, forward it and open http://localhost:3000:

    kubectl --context kind-relayrcm -n relayrcm port-forward service/console 3000:3000

`check` expects an empty history, so run it once per new cluster. A nightly CronJob queues claims that have never had a job, and approves nothing. To run it now (give the job a new name each time):

    kubectl --context kind-relayrcm -n relayrcm create job sweep-now --from=cronjob/sweep

On a kind cluster, the end-to-end test passed, a stray pod could not connect to the console or to Postgres, and deleting the worker and database pods while an approved claim was being sent still left one entry at the payer. That was one run of each, not a guarantee for every moment a pod can die.

The limits:

- One worker. The half-finished sign-in is in its memory. A rollout stops the old one first, but a deleted pod can overlap its replacement for up to 30 seconds: that cannot send a claim twice, but it can lose a sign-in that is waiting for a code.
- No Ingress. The console has no accounts, so it is reached by port-forward only, and no pod may connect to it.
- The secrets in `infra/k8s/base/secret.yaml` are the demo's made-up ones.
- Postgres is a single pod with no backups.

`infra/terraform/azure` describes a container registry and an AKS cluster, and `infra/k8s/overlays/aks` is the matching overlay. **Neither has been applied.** The Terraform passes `validate` and the overlay renders; nothing has run on Azure. To use them you would build the image for `linux/amd64`, push it to the registry, and fill in the placeholders in the overlay.

## Why a claim is not submitted twice

1. Approval is tied to a hash of the exact payload on screen.
2. Before sending, the claim is read again. If it changed, or the payer already shows that action, a person decides. For a write-off the terminal is read again too: the balance must equal the approved amount, with no adjustment on the claim.
3. A row unique to the claim, with a reference, is committed before anything is sent.
4. The request is sent once. It goes outside the browser's network stack, because Chromium resends a POST when a connection drops. On the terminal, the form is read back from the screen and the commit key is pressed once.
5. After any crash or error, the worker only looks for its reference at the payer or on the terminal. It never sends again. Not found means a person checks.

Code catches some wrong claim IDs, codes, amounts and dates in a drafted letter, when they are written the usual way. It misses other forms and cannot check the medical statements, so read the letter before approving.

## Develop

    pnpm install
    pnpm --filter @relayrcm/adapters exec playwright install chromium
    pnpm db:up
    pnpm test
    pnpm typecheck
    pnpm e2e            # needs the full stack running on an empty database

## Not built yet

Texted codes. There are no user accounts: under compose the console's port is published on localhost only, and on Kubernetes a network policy keeps other pods out.
