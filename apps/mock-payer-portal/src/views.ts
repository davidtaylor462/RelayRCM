import type { Claim } from '@relayrcm/domain';

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} - Northbridge Health Plan</title>
<style>body{font-family:Verdana,sans-serif;font-size:13px;margin:24px;background:#eef}table{border-collapse:collapse}
td,th{border:1px solid #889;padding:3px 8px}label{display:block;margin-top:8px}textarea{width:520px;height:160px}
dt{font-weight:bold}header{background:#235;color:#fff;padding:6px 10px}</style></head>
<body><header>Northbridge Health Plan · Provider Portal (demo, fake data)</header><h1>${esc(title)}</h1>${body}</body></html>`;
}

const alert = (error?: string) => (error ? `<p role="alert">${esc(error)}</p>` : '');

/** With emailed codes the code is asked for on its own page, after the password. */
export function loginPage(error?: string, mfa: 'totp' | 'code' = 'totp'): string {
  const totp = mfa === 'totp' ? '\n<label>Authenticator code <input name="code" inputmode="numeric" autocomplete="off"></label>' : '';
  return page('Sign in', `${alert(error)}
<form method="post" action="/login">
<label>Username <input name="username" autocomplete="off"></label>
<label>Password <input name="password" type="password"></label>${totp}
<p><button type="submit">Sign in</button></p></form>`);
}

export function verifyPage(error?: string): string {
  return page('Check your email', `${alert(error)}<p>We emailed you a six-digit code.</p>
<form method="post" action="/verify">
<label>Emailed code <input name="code" inputmode="numeric" autocomplete="off"></label>
<p><button type="submit">Verify</button></p></form>`);
}

/** Stands in for the email inbox. A demo only: a real portal has no such page. */
export function outboxPage(codes: string[]): string {
  const items = codes.map((code) => `<li>Your sign-in code is <strong data-code>${code}</strong></li>`).join('');
  return page('Outbox (demo stand-in for email)', `<ul>${items}</ul>`);
}

export type Variant = 'standard' | 'chaos' | 'chaos-buttons';

/** [standard label, chaos label] */
const LABELS = {
  claimId: ['Claim ID', 'Claim number'],
  status: ['Status', 'Claim state'],
  name: ['Patient name', 'Member name'],
  dob: ['Date of birth', 'Birth date'],
  ssn: ['SSN', 'Social security no.'],
  memberId: ['Member ID', 'Subscriber ID'],
  serviceDate: ['Date of service', 'Service date'],
  procedureCodes: ['Procedure codes', 'CPT codes'],
  diagnosisCodes: ['Diagnosis codes', 'ICD-10 codes'],
  billedAmount: ['Billed amount', 'Total charges'],
  codes: ['Adjustment codes (CARC)', 'Reason codes'],
  remarkCodes: ['Remark codes (RARC)', 'Supplemental codes'],
  remarkText: ['Payer remarks', 'Payer notes'],
  historyType: ['Type', 'Kind'],
  historyReference: ['Reference', 'Confirmation'],
  historySubmitted: ['Submitted', 'Received'],
  letter: ['Appeal letter', 'Letter of appeal'],
  reference: ['Reference', 'Tracking reference'],
} as const;
type LabelKey = keyof typeof LABELS;
const labelFor = (variant: Variant) => (key: LabelKey) => LABELS[key][variant === 'standard' ? 0 : 1];

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** data-field is what the portal adapter reads and data-pii what it masks. Chaos pages have neither. */
const items = (variant: Variant) => (field: LabelKey, value: string, pii = false) => {
  const hooks = variant === 'standard' ? ` data-field="${field}"${pii ? ' data-pii' : ''}` : '';
  return `<dt>${labelFor(variant)(field)}</dt><dd${hooks}>${esc(value)}</dd>`;
};

/** `corrections` names the inputs of the correction form. */
export function claimPage(claim: Claim, corrections: 'diagnosisCodes'[], variant: Variant = 'standard'): string {
  const [t, item] = [labelFor(variant), items(variant)];
  const d = claim.denial;
  const rows = claim.history
    .map((h) => `<tr><td>${h.actionType}</td><td>${esc(h.reference)}</td><td>${h.submittedAt}</td></tr>`)
    .join('');
  const fields = corrections.map((name) => `<label>${t(name)} <input name="${name}"></label>`).join('');
  const [send, correct] = variant === 'chaos-buttons'
    ? ['Send appeal', 'Send correction']
    : ['Submit appeal', 'Submit corrected claim'];
  return page(`Claim ${claim.claimId}`, `<dl>
${item('claimId', claim.claimId)}
${item('status', claim.status)}
${item('name', claim.patient.name, true)}
${item('dob', claim.patient.dob, true)}
${item('ssn', claim.patient.ssn, true)}
${item('memberId', claim.patient.memberId, true)}
${item('serviceDate', claim.serviceDate)}
${item('procedureCodes', claim.procedureCodes.join(', '))}
${item('diagnosisCodes', claim.diagnosisCodes.join(', '))}
${item('billedAmount', money(claim.billedAmountCents))}
</dl>
${d ? `<p><a href="/claims/${claim.claimId}/eob">Explanation of Benefits</a></p>` : ''}
<h2>Submission history</h2>
<table${variant === 'standard' ? ' id="history"' : ''}><thead><tr><th>${t('historyType')}</th><th>${t('historyReference')}</th><th>${t('historySubmitted')}</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Corrected claim</h2>
<form method="post" action="/claims/${claim.claimId}/corrections">${fields}
<label>${t('reference')} <input name="reference"></label><p><button type="submit">${correct}</button></p></form>
<h2>Appeal</h2>
<form method="post" action="/claims/${claim.claimId}/appeals">
<label>${t('letter')} <textarea name="letter"></textarea></label>
<label>${t('reference')} <input name="reference"></label><p><button type="submit">${send}</button></p></form>`);
}

export function eobPage(claim: Claim, variant: Variant = 'standard'): string {
  const item = items(variant);
  const d = claim.denial!;
  return page(`EOB ${claim.claimId}`, `<dl>
${item('codes', d.codes.join(', '))}
${item('remarkCodes', d.remarkCodes.join(', '))}
${item('remarkText', d.remarkText)}
</dl>`);
}
