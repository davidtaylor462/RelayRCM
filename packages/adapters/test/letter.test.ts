import { expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { loadBillingRecord } from '../src/billing.ts';
import { fillLetter } from '../src/letter.ts';
import { buildModelInput } from '../src/redact.ts';

const claim = loadSeed().claims[6]!;
const input = buildModelInput(claim, loadBillingRecord(claim.claimId));
const good = 'Re: {{PATIENT_NAME}}, member {{MEMBER_ID}}, born {{DATE_OF_BIRTH}}. Claim CLM-1007, CPT 72148, ' +
  'diagnosis M54.50, service 2026-07-16, billed $1,840.00, denied CO-50.';

test('fills the three placeholders', () => {
  const result = fillLetter(good, claim.patient, input);
  expect(result).toEqual({ ok: true, letter: expect.stringContaining(
    `Re: ${claim.patient.name}, member ${claim.patient.memberId}, born ${claim.patient.dob}.`) });
});

test.each([
  '{{ADDRESS}}', 'left {{ open', 'CLM-9999', 'CO-97', 'E11.9', 'CPT 99999', 'CPT codes 72148 and 99999',
  '$1.00', '2020-01-01', 'March 3, 2026', '3 March 2026', '03/03/2026',
])('rejects %s', (bad) => {
  expect(fillLetter(`${good} ${bad}`, claim.patient, input)).toEqual({ ok: false, problem: expect.any(String) });
});
