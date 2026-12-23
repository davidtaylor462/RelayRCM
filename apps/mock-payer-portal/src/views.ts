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

export function loginPage(error?: string): string {
  return page('Sign in', `${error ? `<p role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/login">
<label>Username <input name="username" autocomplete="off"></label>
<label>Password <input name="password" type="password"></label>
<label>Authenticator code <input name="code" inputmode="numeric" autocomplete="off"></label>
<p><button type="submit">Sign in</button></p></form>`);
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
// data-field is what the portal adapter reads; data-pii is what it masks in screenshots.
const item = (label: string, field: string, value: string, pii = false) =>
  `<dt>${label}</dt><dd data-field="${field}"${pii ? ' data-pii' : ''}>${esc(value)}</dd>`;

export function claimPage(claim: Claim, corrections: Record<string, string>): string {
  const d = claim.denial;
  const rows = claim.history
    .map((h) => `<tr><td>${h.actionType}</td><td>${esc(h.reference)}</td><td>${h.submittedAt}</td></tr>`)
    .join('');
  const fields = Object.entries(corrections)
    .map(([name, label]) => `<label>${label} <input name="${name}"></label>`)
    .join('');
  return page(`Claim ${claim.claimId}`, `<dl>
${item('Claim ID', 'claimId', claim.claimId)}
${item('Status', 'status', claim.status)}
${item('Patient name', 'name', claim.patient.name, true)}
${item('Date of birth', 'dob', claim.patient.dob, true)}
${item('SSN', 'ssn', claim.patient.ssn, true)}
${item('Member ID', 'memberId', claim.patient.memberId, true)}
${item('Date of service', 'serviceDate', claim.serviceDate)}
${item('Procedure codes', 'procedureCodes', claim.procedureCodes.join(', '))}
${item('Diagnosis codes', 'diagnosisCodes', claim.diagnosisCodes.join(', '))}
${item('Billed amount', 'billedAmount', money(claim.billedAmountCents))}
</dl>
${d ? `<p><a href="/claims/${claim.claimId}/eob">Explanation of Benefits</a></p>` : ''}
<h2>Submission history</h2>
<table id="history"><thead><tr><th>Type</th><th>Reference</th><th>Submitted</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Corrected claim</h2>
<form method="post" action="/claims/${claim.claimId}/corrections">${fields}
<label>Reference <input name="reference"></label><p><button type="submit">Submit corrected claim</button></p></form>
<h2>Appeal</h2>
<form method="post" action="/claims/${claim.claimId}/appeals">
<label>Appeal letter <textarea name="letter"></textarea></label>
<label>Reference <input name="reference"></label><p><button type="submit">Submit appeal</button></p></form>`);
}

export function eobPage(claim: Claim): string {
  const d = claim.denial!;
  return page(`EOB ${claim.claimId}`, `<dl>
${item('Adjustment codes (CARC)', 'codes', d.codes.join(', '))}
${item('Remark codes (RARC)', 'remarkCodes', d.remarkCodes.join(', '))}
${item('Payer remarks', 'remarkText', d.remarkText)}
</dl>`);
}
