import { useRef, useState } from 'react';
import { post, type Detail, type Payload } from './api.ts';
import { LABELS, ROUTE } from './states.ts';

const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

function Route({ detail }: { detail: Detail }) {
  const { job, timeline } = detail;
  // A pause is not a way off the route: it stands where the step that will carry on stands.
  const paused: string | undefined = job.state === 'AWAITING_MFA' ? job.data?.mfa?.resume : undefined;
  const at = paused ?? job.state;
  const exit = !ROUTE.includes(at);
  const visited = new Set(['QUEUED', ...timeline.filter((e) => e.type === 'transition' || e.type === 'decision').map((e) => e.data.to)]);
  return (
    <ol className="route" aria-label="Progress">
      {ROUTE.map((state) => (
        <li key={state} data-gate={state === 'AWAITING_APPROVAL' || state === paused || undefined}
          data-done={(visited.has(state) && state !== paused) || undefined}
          aria-current={state === at ? 'step' : undefined}>
          {LABELS[state === paused ? job.state : state]}
        </li>
      ))}
      {exit && <li data-exit aria-current="step">{LABELS[job.state]}</li>}
    </ol>
  );
}

const PROPOSAL = {
  APPEAL: { heading: 'Appeal letter to be sent', warning: 'Approving sends this to the payer.' },
  CORRECTED_CLAIM: { heading: 'Corrected values to be sent', warning: 'Approving sends this to the payer.' },
  WRITE_OFF: { heading: 'Write-off to be posted', warning: 'Approving writes off this amount on the clearinghouse.' },
};

const FIELD_NAMES: Record<string, string> = {
  claimId: 'claim number', status: 'status', name: 'patient name', dob: 'birth date', ssn: 'social security number',
  memberId: 'member ID', serviceDate: 'date of service', procedureCodes: 'procedure codes',
  diagnosisCodes: 'diagnosis codes', billedAmount: 'billed amount', codes: 'denial codes', remarkCodes: 'remark codes',
  remarkText: 'payer remarks', history: 'submission history',
};

function Repaired({ fields }: { fields: string[] }) {
  if (fields.length === 0) return null;
  const names = fields.map((f) => FIELD_NAMES[f] ?? f).join(', ');
  return (
    <p className="reason">
      {`The portal's pages have changed. Claude located these values, so check them on the payer's portal before approving: ${names}.`}
    </p>
  );
}

/** Shown with the proposal, because the deadline is part of what is being approved. */
function Deadline({ letter }: { letter: { deadline: string; screenshotSha256: string } }) {
  const src = `/api/screenshots/${letter.screenshotSha256}`;
  return (
    <figure className="letter-page">
      <figcaption>
        {`Appeal deadline: ${letter.deadline}. Claude read this from a picture of the denial letter, so check it against the page.`}
      </figcaption>
      <a href={src} target="_blank" rel="noreferrer"><img src={src} alt="The letter page the deadline was read from" /></a>
    </figure>
  );
}

function Proposal({ payload }: { payload: Payload }) {
  return (
    <article className="sheet">
      <h3>{PROPOSAL[payload.type].heading}</h3>
      {payload.type === 'APPEAL' && <p className="letter">{payload.letter}</p>}
      {payload.type === 'CORRECTED_CLAIM' && (
        <dl>{Object.entries(payload.fields).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      )}
      {payload.type === 'WRITE_OFF' && (
        <dl>
          <div><dt>Amount</dt><dd>{money(payload.amountCents)}</dd></div>
          <div><dt>Reason code</dt><dd>{payload.reasonCode}</dd></div>
        </dl>
      )}
    </article>
  );
}

function Gate({ approval }: { approval: NonNullable<Detail['approval']> }) {
  const { warning } = PROPOSAL[approval.payload.type];
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const busy = useRef(false); // state updates too late to stop a double click

  async function decide(decision: 'APPROVED' | 'REJECTED') {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setError(null);
    try {
      const res = await post(`/api/approvals/${approval.id}/decision`, { decision, payloadHash: approval.payloadHash });
      if (res.status === 409) setError('This proposal changed. Reload and review it again.');
      else if (!res.ok) setError('The decision was not saved. Try again.');
    } catch {
      setError('The console cannot be reached. Check that it is running, then try again.');
    } finally {
      busy.current = false;
      setSending(false);
    }
  }

  return (
    <div className="gate">
      <p>{`${warning} It cannot be withdrawn from here.`}</p>
      <button className="approve" disabled={sending} onClick={() => void decide('APPROVED')}>Approve and execute</button>
      <button disabled={sending} onClick={() => void decide('REJECTED')}>Reject</button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function SignInCode({ jobId, challengeId }: { jobId: string; challengeId: string }) {
  const [code, setCode] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const digits = code.trim();
  const complete = /^\d{6}$/.test(digits);

  async function send() {
    if (busy.current || !complete) return;
    busy.current = true;
    setError(null);
    try {
      const res = await post(`/api/jobs/${jobId}/code`, { challengeId, code: digits });
      if (res.ok) {
        setCode('');
        setStatus('Code sent. The worker is typing it in.');
      } else if (res.status === 409) setError('That sign-in is no longer waiting. Reload and look again.');
      else setError('The code was not sent. Try again.');
    } catch {
      setError('The console cannot be reached. Check that it is running, then try again.');
    } finally {
      busy.current = false;
    }
  }

  return (
    <form className="code" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <p>The payer portal sent a sign-in code. Type it here.</p>
      <label htmlFor="sign-in-code">Sign-in code</label>
      <input id="sign-in-code" inputMode="numeric" autoComplete="one-time-code" value={code}
        onChange={(e) => { setCode(e.target.value); setStatus(null); }} />
      <button type="submit" disabled={!complete}>Send code</button>
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function Facts({ detail }: { detail: Detail }) {
  const claim = detail.job.data?.claim;
  if (!claim) return null;
  const triage = detail.job.data?.triage;
  return (
    <section>
      <h3>What the payer says</h3>
      <dl>
        <div><dt>Status</dt><dd>{claim.status}</dd></div>
        <div><dt>Billed</dt><dd>{money(claim.billedAmountCents)}</dd></div>
        <div><dt>Date of service</dt><dd>{claim.serviceDate}</dd></div>
        <div><dt>Procedure</dt><dd>{claim.procedureCodes.join(', ')}</dd></div>
        <div><dt>Diagnosis</dt><dd>{claim.diagnosisCodes.join(', ')}</dd></div>
        {claim.denial && <div><dt>Denial</dt><dd>{claim.denial.codes.join(', ')}. {claim.denial.remarkText}</dd></div>}
        <div><dt>Patient</dt><dd>{claim.patient.name}, {claim.patient.memberId}</dd></div>
      </dl>
      {triage && (
        <>
          <h3>Triage</h3>
          <p>{triage.reason} Confidence {Math.round(triage.confidence * 100)}%, as estimated by the model.</p>
        </>
      )}
    </section>
  );
}

export function JobDetail({ detail }: { detail: Detail }) {
  const { job, timeline, approval } = detail;
  const shots = timeline.filter((e) => e.screenshotSha256);
  const screens = timeline.filter((e) => e.type === 'terminal_screen');
  return (
    <>
      <h2>{job.claimId}</h2>
      <Route detail={detail} />
      {job.reason && <p className="reason">{job.reason}</p>}
      {job.state === 'AWAITING_MFA' && job.data?.mfa && (
        // Starts afresh each time the worker has acted on the job.
        <SignInCode key={timeline.filter((e) => e.type === 'transition').length}
          jobId={job.id} challengeId={job.data.mfa.challengeId} />
      )}
      <Repaired fields={job.data?.repaired ?? []} />
      {approval && (
        <div className="decision">
          <Proposal payload={approval.payload} />
          {job.state === 'AWAITING_APPROVAL' && <Gate approval={approval} />}
        </div>
      )}
      {job.data?.letter && <Deadline letter={job.data.letter} />}
      <Facts detail={detail} />
      {shots.length > 0 && (
        <section>
          <h3>Portal screenshots</h3>
          <div className="shots">
            {shots.map((e) => (
              <a key={e.id} href={`/api/screenshots/${e.screenshotSha256}`} target="_blank" rel="noreferrer">
                <img src={`/api/screenshots/${e.screenshotSha256}`} alt={`Portal page read at ${new Date(e.at).toLocaleTimeString()}`} />
              </a>
            ))}
          </div>
        </section>
      )}
      {screens.length > 0 && (
        <section>
          <h3>Terminal screens</h3>
          {screens.map((e) => (
            <figure key={e.id}>
              <figcaption><time>{new Date(e.at).toLocaleTimeString()}</time></figcaption>
              <pre className="terminal" tabIndex={0}>{e.data.text}</pre>
            </figure>
          ))}
        </section>
      )}
      <section>
        <h3>Audit log</h3>
        <ol className="audit">
          {timeline.map((e) => (
            <li key={e.id}>
              <details>
                <summary><time>{new Date(e.at).toLocaleTimeString()}</time> {e.type.replaceAll('_', ' ')}</summary>
                <pre>{JSON.stringify(e.data, null, 2)}</pre>
              </details>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
