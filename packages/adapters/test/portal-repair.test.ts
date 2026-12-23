import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { recordRepairs } from '../../../scripts/record-repairs.ts';
import { buildPortal, loadSeed, type PortalOptions } from '../../../apps/mock-payer-portal/src/index.ts';
import { claimPage } from '../../../apps/mock-payer-portal/src/views.ts';
import type { ModelClient } from '../src/model/client.ts';
import { createPortalAdapter, type PortalAdapter, type PortalConfig } from '../src/portal.ts';
import { PortalChangedError, type RepairCall } from '../src/selectors/repair.ts';
import { chaosReader } from './chaos-reader.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
const faults: NonNullable<PortalOptions['faults']> = {};
const seed = loadSeed().claims;
let apps: ReturnType<typeof buildPortal>[] = [];
let posted: Record<string, string>[] = [];
/** Reshapes the served pages, to play changes the mock's variants do not. */
let rewrite: ((html: string) => string) | undefined;
let adapters: PortalAdapter[] = [];

beforeEach(() => { Object.assign(faults, { extraTable: false }); posted = []; rewrite = undefined; });
afterEach(async () => {
  await Promise.all(adapters.map((a) => a.close()));
  await Promise.all(apps.map((a) => a.close()));
  apps = [];
  adapters = [];
});

async function open(variant: PortalOptions['variant'], model?: ModelClient, claims = seed) {
  const app = buildPortal({ seed: claims, ...creds, faults, variant });
  apps.push(app);
  app.addHook('onSend', async (_req, _reply, body) => (rewrite && typeof body === 'string' ? rewrite(body) : body));
  app.addHook('preHandler', async (req) => { if (req.method === 'POST' && req.url !== '/login') posted.push(req.body as Record<string, string>); });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const config: PortalConfig = { baseUrl, ...creds, screenshotDir, model, totpRetryDelayMs: () => 0 };
  const adapter = await createPortalAdapter(config);
  adapters.push(adapter);
  return adapter;
}

test('the standard portal needs no model', async () => {
  const { client } = chaosReader();
  const run = vi.spyOn(client, 'run');
  const read = await (await open('standard', client)).readClaim('CLM-1006');
  expect(read.repaired).toEqual([]);
  expect(run).not.toHaveBeenCalled();
});

test('a chaos claim reads the same as the seed', async () => {
  const { client } = chaosReader();
  const calls: RepairCall[] = [];
  const read = await (await open('chaos', client)).readClaim('CLM-1006', (c) => { calls.push(c); });
  expect(read.claim).toEqual(seed[5]);
  expect(read.repaired).toEqual(expect.arrayContaining(['billedAmount', 'dob', 'history', 'codes']));
  expect(calls.map((c) => [c.input.page, c.accepted])).toEqual([['claim', true], ['eob', true]]);
});

test('an existing appeal is still in the history', async () => {
  const claims = structuredClone(seed);
  claims[6]!.history.push({ actionType: 'APPEAL', reference: 'MANUAL-1', submittedAt: '2026-12-01T10:00:00.000Z' });
  const read = await (await open('chaos', chaosReader().client, claims)).readClaim('CLM-1007');
  expect(read.claim.history).toEqual(claims[6]!.history);
});

test.each([
  ['swapped birth and service dates', { dob: 'Service date', serviceDate: 'Birth date' }, /dob|serviceDate/],
  ['a claim number that differs', { claimId: 'Subscriber ID', memberId: 'Claim number' }, /claimId/],
  ['an amount that is not money', { billedAmount: 'Service date' }, /billedAmount/],
  ['a name under a label that is not a name', { name: 'Claim state' }, /name/],
  ['a history column that holds something else', { historyType: 'Confirmation', historyReference: 'Kind' }, /history/],
])('%s is refused', async (_what, labels, message) => {
  const claims = structuredClone(seed);
  claims[6]!.history.push({ actionType: 'APPEAL', reference: 'MANUAL-1', submittedAt: '2026-12-01T10:00:00.000Z' });
  const adapter = await open('chaos', chaosReader(labels as Record<string, string>).client, claims);
  const failure = await adapter.readClaim('CLM-1007').then(() => null, (e: Error) => e);
  expect(failure).toBeInstanceOf(PortalChangedError);
  expect(failure!.message).toMatch(message);
});

test('a second table makes the history unreadable', async () => {
  faults.extraTable = true;
  await expect((await open('chaos', chaosReader().client)).readClaim('CLM-1007')).rejects.toThrow(/history/);
});

test.each([
  ['a refusal', { mode: 'replay', run: async () => ({ ok: false, reason: 'refusal' }) } as ModelClient],
  ['a null pick', chaosReader({ status: 'no such label' }).client],
  ['no model', undefined],
])('%s is PortalChangedError', async (_what, model) => {
  await expect((await open('chaos', model)).readClaim('CLM-1007')).rejects.toThrow(PortalChangedError);
});

test('no patient value reaches the model or the screenshot', async () => {
  const { client, inputs } = chaosReader();
  const { screenshotSha256 } = await (await open('chaos', client)).readClaim('CLM-1007');
  const claim = seed[6]!;
  const { name, dob, ssn, memberId } = claim.patient;
  for (const value of [name, dob, ssn, memberId]) expect(JSON.stringify(inputs)).not.toContain(value);

  // Sample the saved picture where each patient value sits on an identical page.
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(claimPage(claim, ['diagnosisCodes'], 'chaos'));
    const png = readFileSync(join(screenshotDir, `${screenshotSha256}.png`)).toString('base64');
    for (const value of [name, dob, ssn, memberId]) {
      const box = (await page.locator('dd', { hasText: value }).boundingBox())!;
      const pixel = await page.evaluate(async ({ png, x, y }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        [canvas.width, canvas.height] = [image.width, image.height];
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return [...context.getImageData(x, y, 1, 1).data];
      }, { png, x: Math.round(box.x + 2), y: Math.round(box.y + 2) });
      expect(pixel.slice(0, 3)).toEqual([0, 0, 0]);
    }
  } finally {
    await browser.close();
  }
});

test('records exactly the recordings replay asks for', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-repairs-'));
  const results = await recordRepairs({ client: chaosReader({}, 'live').client, dir });
  expect(results.every((r) => r.outcome === 'recorded')).toBe(true);
  const committed = fileURLToPath(new URL('../fixtures/replay/selectors', import.meta.url));
  expect(readdirSync(join(dir, 'selectors')).sort()).toEqual(readdirSync(committed).sort());
});

test('refuses to record from a replay client', async () => {
  await expect(recordRepairs({ client: chaosReader().client, dir: tmpdir() })).rejects.toThrow('live');
});

const appeal = { type: 'APPEAL' as const, claimId: 'CLM-1007', letter: 'Please review.\nThank you.' };
const history = async (adapter: PortalAdapter, claimId: string) => (await adapter.readClaim(claimId)).claim.history;

test('a chaos appeal is filed once', async () => {
  const adapter = await open('chaos', chaosReader().client);
  const calls: RepairCall[] = [];
  const prepared = await adapter.prepareSubmission(appeal, (c) => { calls.push(c); });
  await prepared.send('RLY-1');
  await prepared.discard();
  expect(calls.map((c) => c.input.page)).toEqual(['appeal_form']);
  expect(posted).toEqual([{ letter: 'Please review.\r\nThank you.', reference: 'RLY-1' }]);
});

test('a chaos corrected claim puts the code and the reference in their own fields', async () => {
  const adapter = await open('chaos', chaosReader().client);
  await adapter.submit({ type: 'CORRECTED_CLAIM', claimId: 'CLM-1006', fields: { diagnosisCodes: 'E11.65' } }, 'RLY-2');
  expect(posted).toEqual([{ diagnosisCodes: 'E11.65', reference: 'RLY-2' }]);
  expect((await history(adapter, 'CLM-1006')).map((h) => h.reference)).toEqual(['RLY-2']);
});

test('swapped form fields are refused before anything is sent', async () => {
  const model = chaosReader({ reference: 'ICD-10 codes', diagnosisInput: 'Tracking reference' }).client;
  const adapter = await open('chaos', model);
  await expect(adapter.prepareSubmission({ type: 'CORRECTED_CLAIM', claimId: 'CLM-1006', fields: { diagnosisCodes: 'E11.65' } }))
    .rejects.toThrow(PortalChangedError);
  expect(posted).toEqual([]);
});

test('a renamed submit button is never clicked', async () => {
  const adapter = await open('chaos-buttons', chaosReader().client);
  await expect(adapter.prepareSubmission(appeal)).rejects.toThrow(/Submit appeal/);
  expect(posted).toEqual([]);
});

const withAppeal = () => {
  const claims = structuredClone(seed);
  claims[6]!.history.push({ actionType: 'APPEAL', reference: 'MANUAL-1', submittedAt: '2026-12-01T10:00:00.000Z' });
  return claims;
};
const table = (a: string, b: string, c: string, extra = '') =>
  `<table><thead><tr><th>${a}</th><th>${b}</th><th>${c}</th></tr></thead><tbody></tbody>${extra}</table>`;

test.each([
  ['another table under its own heading', `<ul><li>MANUAL-1</li></ul><h2>Attachments</h2>${table('Kind', 'Confirmation', 'Received')}`, {}],
  ['another table where the history was', table('Type', 'File ref', 'Uploaded'),
    { historyType: 'Type', historyReference: 'File ref', historySubmittedAt: 'Uploaded' }],
  ['a table with more rows elsewhere', table('Kind', 'Confirmation', 'Received', '<tfoot><tr><td>0 of 1</td></tr></tfoot>'), {}],
])('%s is not read as an empty history', async (_what, replacement, labels) => {
  rewrite = (html) => html.replace(/<table>[\s\S]*<\/table>/, replacement);
  const adapter = await open('chaos', chaosReader(labels as Record<string, string>).client, withAppeal());
  await expect(adapter.readClaim('CLM-1007')).rejects.toThrow(/history/);
});

const extraValue = (label: string, value: string) => (html: string) =>
  html.replace('</dl>', `<dt>${label}</dt><dd>${value}</dd></dl>`);

test.each([
  ['name', 'Subscriber name', 'John Smith'],
  ['dob', 'Coverage start', '2020-01-01'],
  ['billedAmount', 'Allowed amount', '$1.00'],
  ['codes', 'Line codes', 'CO-45'],
])('a neighbour of the same format is not taken for %s', async (field, label, value) => {
  rewrite = extraValue(label, value);
  await expect((await open('chaos', chaosReader({ [field]: label }).client)).readClaim('CLM-1007'))
    .rejects.toThrow(PortalChangedError);
});

test('two labels that could both be the field are refused', async () => {
  rewrite = extraValue('Patient name', 'John Smith');
  await expect((await open('chaos', chaosReader().client)).readClaim('CLM-1007')).rejects.toThrow(/more than one/);
});

test.each([
  ['reference', 'Referring provider', '<input name="referringProvider">', 'corrections'],
  ['diagnosisInput', 'ICD-10 procedure codes', '<input name="procedureCodes">', 'corrections'],
  ['letter', 'Appeal withdrawal reason', '<textarea name="withdraw"></textarea>', 'appeals'],
])('the %s is not typed into "%s"', async (field, label, control, form) => {
  rewrite = (html) => html.replace(new RegExp(`(action="[^"]*/${form}">)`), `$1<label>${label} ${control}</label>`);
  const adapter = await open('chaos', chaosReader({ [field]: label }).client);
  const payload = form === 'appeals' ? appeal
    : { type: 'CORRECTED_CLAIM' as const, claimId: 'CLM-1006', fields: { diagnosisCodes: 'E11.65' } };
  await expect(adapter.prepareSubmission(payload)).rejects.toThrow(PortalChangedError);
});

test('a heading cell that spans the table is not sent as a label', async () => {
  rewrite = (html) => html.replace('<thead>', '<thead><tr><th colspan="3">History for Nora Lindqvist</th></tr>');
  const { client, inputs } = chaosReader();
  await (await open('chaos', client, withAppeal())).readClaim('CLM-1007');
  expect(JSON.stringify(inputs)).not.toContain('Nora');
});

test('a birth date after the date of service is refused', async () => {
  rewrite = (html) => html.replace(seed[6]!.patient.dob, '2030-01-01');
  await expect((await open('chaos', chaosReader().client)).readClaim('CLM-1007')).rejects.toThrow(/is not before the date of service/);
});
