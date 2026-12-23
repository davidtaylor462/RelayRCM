import { expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { loadBillingRecord } from '../src/billing.ts';
import { buildModelInput, scrub } from '../src/redact.ts';

const patient = { name: 'Jane Doe', dob: '1961-03-14', ssn: '900-50-4100', memberId: 'NHP800100' };

test.each([
  'DOE, JANE', 'jane doe', 'Ms Doe', '03/14/1961', '3/14/1961', '1961-03-14', '900504100', '900-50-4100', 'nhp800100',
])('scrub removes %s', (secret) => {
  const out = scrub(`Note for ${secret}.`, patient);
  expect(out).toContain('[REDACTED]');
  expect(out.toLowerCase()).not.toContain(secret.toLowerCase());
});

test('scrub leaves words that only contain a name part', () => {
  expect(scrub('Doesn’t apply; janeway', patient)).toBe('Doesn’t apply; janeway');
});

test('no seeded name, dob, ssn or member id appears in any model input', () => {
  for (const claim of loadSeed().claims) {
    const p = claim.patient;
    const dirty = claim.denial && {
      ...claim,
      denial: { ...claim.denial, remarkText: `${p.name} ${p.dob} ${p.ssn} ${p.memberId}` },
    };
    const json = JSON.stringify(buildModelInput(dirty ?? claim, loadBillingRecord(claim.claimId)));
    for (const secret of [...p.name.split(' '), p.dob, p.ssn, p.ssn.replaceAll('-', ''), p.memberId]) {
      expect(json).not.toContain(secret);
    }
  }
});

test('billing record is found by claim id', () => {
  expect(loadBillingRecord('CLM-1006')!.correctedFields).toEqual({ diagnosisCodes: 'E11.65' });
  expect(loadBillingRecord('CLM-1001')).toBeNull();
});

test.each([
  '03/14/61', '3/14/61', '03-14-1961', '03.14.1961', '19610314', '03141961', 'March 14, 1961', 'Mar 14 1961',
  '14 March 1961', '14-Mar-61', '1961/03/14', '900 50 4100', '900.50.4100', 'NHP 800100', 'NHP-800100',
])('scrub removes the identifier written as %s', (secret) => {
  expect(scrub(`Note: ${secret}.`, patient)).toBe('Note: [REDACTED].');
});

test.each(['LI,BO', 'Li Bo', 'Bo Li', 'Mr Li', 'patient Li'])('scrub removes the short name in %s', (text) => {
  expect(scrub(`Seen: ${text}.`, { ...patient, name: 'Bo Li' })).toContain('[REDACTED]');
  expect(scrub(`Seen: ${text}.`, { ...patient, name: 'Bo Li' })).not.toMatch(/\bLi\b/i);
});

test.each(["MARY ANN ONEIL", 'ONeil', "O'Neil", 'O’Neil', 'Mary-Ann', 'Mary Ann'])(
  'scrub removes the punctuation variant %s', (secret) => {
    expect(scrub(`Seen: ${secret}.`, { ...patient, name: "Mary-Ann O'Neil" })).toBe('Seen: [REDACTED].');
  });

test('scrub removes any SSN-shaped number and any date labelled as a birth date', () => {
  expect(scrub('Subscriber 123-45-6789', patient)).toBe('Subscriber [REDACTED]');
  expect(scrub('DOB: 02/02/1999', patient)).toBe('DOB: [REDACTED]');
});

test('scrub keeps clinical text and other dates', () => {
  const text = 'Service 2026-07-16 for 14 weeks, L4-L5, CPT 72148, $1,961.00, ankle dorsiflexion.';
  expect(scrub(text, patient)).toBe(text);
});
