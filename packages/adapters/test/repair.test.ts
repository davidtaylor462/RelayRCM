import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { claimPage } from '../../../apps/mock-payer-portal/src/views.ts';
import type { ModelClient } from '../src/model/client.ts';
import { outline } from '../src/selectors/outline.ts';
import {
  buildRepairInput, checkRepair, PortalChangedError, repair, type Kind, type Wanted,
} from '../src/selectors/repair.ts';

let browser: Browser;
let page: Page;
beforeAll(async () => { browser = await chromium.launch(); page = await browser.newPage(); });
afterAll(() => browser.close());

const claim = loadSeed().claims[6]!; // CLM-1007

test('an outline holds labels, and each points at its value or control', async () => {
  await page.setContent(claimPage(claim, ['diagnosisCodes'], 'chaos'));
  const found = await outline(page);
  const by = (label: string, kind: Kind) => found.find((f) => f.label === label && f.kind === kind)!;
  expect(await by('Birth date', 'value').locator.innerText()).toBe(claim.patient.dob);
  expect(by('Confirmation', 'column')).toBeTruthy();
  expect(await by('Letter of appeal', 'textarea').locator.getAttribute('name')).toBe('letter');
  expect(await by('ICD-10 codes', 'input').locator.getAttribute('name')).toBe('diagnosisCodes');
});

test('an input holds labels only', async () => {
  await page.setContent(claimPage(claim, ['diagnosisCodes'], 'chaos'));
  const text = JSON.stringify(buildRepairInput('claim', [], await outline(page)));
  const { name, dob, ssn, memberId } = claim.patient;
  for (const value of [name, dob, ssn, memberId, String(claim.billedAmountCents / 100)]) expect(text).not.toContain(value);
  expect(text).toContain('Total charges');
});

test('long labels and labels with digit runs are left out', () => {
  const input = buildRepairInput('claim', [], [
    { kind: 'value', label: 'Status' }, { kind: 'value', label: 'x'.repeat(41) },
    { kind: 'value', label: 'Member 123456789' }, { kind: 'value', label: '' },
  ]);
  expect(input.candidates).toEqual([{ index: 0, kind: 'value', label: 'Status' }]);
});

const wanted: Wanted[] = [
  { field: 'dob', kind: 'value', meaning: 'birth date' },
  { field: 'letter', kind: 'textarea', meaning: 'appeal letter' },
];
const input = buildRepairInput('claim', wanted, [
  { kind: 'value', label: 'Birth date' }, { kind: 'textarea', label: 'Letter' }, { kind: 'value', label: 'Status' },
]);
const good = [{ field: 'dob', index: 0 }, { field: 'letter', index: 1 }];

test('checkRepair accepts one entry of the right kind per field', () => {
  expect(checkRepair(input, good)).toEqual({ ok: true, chosen: new Map([['dob', 0], ['letter', 1]]) });
});

test.each([
  ['a missing field', [good[0]!]],
  ['an unknown field', [...good, { field: 'ssn', index: 2 }]],
  ['a field answered twice', [...good, { field: 'dob', index: 2 }]],
  ['an index out of range', [good[0]!, { field: 'letter', index: 9 }]],
  ['the wrong kind', [good[0]!, { field: 'letter', index: 2 }]],
  ['a null pick', [good[0]!, { field: 'letter', index: null }]],
])('checkRepair rejects %s', (_what, picks) => {
  expect(checkRepair(input, picks)).toMatchObject({ ok: false });
});

test('checkRepair rejects the same entry twice', () => {
  const two = buildRepairInput('claim', [wanted[0]!, { field: 'serviceDate', kind: 'value', meaning: 'x' }], input.candidates);
  expect(checkRepair(two, [{ field: 'dob', index: 0 }, { field: 'serviceDate', index: 0 }])).toMatchObject({ ok: false });
});

const answering = (result: unknown): ModelClient => ({ mode: 'replay', run: vi.fn(async () => result as never) });

test('repair returns the checked choice and reports the call', async () => {
  const calls: unknown[] = [];
  const model = answering({ ok: true, output: { picks: good }, model: 'fake' });
  expect(await repair(input, model, (c) => { calls.push(c); })).toEqual(new Map([['dob', 0], ['letter', 1]]));
  expect(model.run).toHaveBeenCalledTimes(1);
  expect(calls).toMatchObject([{ accepted: true }]);
});

test.each([
  ['a refusal', { ok: false, reason: 'refusal' }],
  ['a bad answer', { ok: true, output: { picks: [] }, model: 'fake' }],
])('repair turns %s into PortalChangedError, after reporting it', async (_what, result) => {
  const calls: unknown[] = [];
  await expect(repair(input, answering(result), (c) => { calls.push(c); })).rejects.toThrow(PortalChangedError);
  expect(calls).toMatchObject([{ accepted: false }]);
});

test('repair without a model is PortalChangedError', async () => {
  await expect(repair(input, undefined, () => {})).rejects.toThrow(PortalChangedError);
});
