import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { buildTerminal, type TerminalOptions } from '../../../apps/mock-terminal/src/index.ts';
import type { ModelClient } from '../src/model/client.ts';
import { NotSentError } from '../src/submission.ts';
import { createTerminalAdapter, type TerminalAdapter } from '../src/terminal/adapter.ts';

const claim = loadSeed().claims[9]!; // CLM-1010
const payload = { type: 'WRITE_OFF' as const, claimId: 'CLM-1010', amountCents: 132000, reasonCode: 'CO-29' };
const faults: NonNullable<TerminalOptions['faults']> = {};
const model: ModelClient = { mode: 'replay', run: async () => { throw new Error('no model expected'); } };
let terminal: ReturnType<typeof buildTerminal>;
let adapter: TerminalAdapter;
let snapshots: string[];
const onScreen = async (text: string) => { snapshots.push(text); };

beforeEach(async () => {
  snapshots = [];
  Object.assign(faults, { dropAfterCommit: false, showClaimId: undefined, latencyMs: undefined, pauseAfter: undefined });
  terminal = buildTerminal({
    seed: loadSeed().claims, username: 'biller', password: 'demo-pass', faults,
    adjustments: {
      'CLM-1009': [{ reference: 'OLD-1', amountCents: 500, reasonCode: 'CO-45' }],
      'CLM-1008': [{ reference: 'WIDE', amountCents: 100_000_000_000_000, reasonCode: 'CO-45' }],
    },
  });
  const { port, fingerprint } = await terminal.listen(0);
  adapter = createTerminalAdapter({ host: '127.0.0.1', port, username: 'biller', password: 'demo-pass', hostFingerprint: fingerprint, model, timeoutMs: 3000 });
});
afterEach(() => terminal.close());

async function send(reference: string) {
  const prepared = await adapter.prepareAdjustment(claim, payload, onScreen);
  try { await prepared.send(reference); } finally { await prepared.discard(); }
}

test('reads balance and adjustments', async () => {
  expect(await adapter.readRecord(claim, onScreen)).toEqual({ claimId: 'CLM-1010', balanceCents: 132000, adjustments: [] });
  expect(await adapter.readRecord(loadSeed().claims[8]!, onScreen)).toEqual({
    claimId: 'CLM-1009', balanceCents: 27000, adjustments: [{ reference: 'OLD-1', amountCents: 500, reasonCode: 'CO-45' }],
  });
});

test('posts one adjustment with the reference', async () => {
  const reference = 'RLY-123e4567-e89b-12d3-a456-426614174000';
  await send(reference);
  expect(terminal.adjustments('CLM-1010')).toEqual([{ reference, amountCents: 132000, reasonCode: 'CO-29' }]);
  expect((await adapter.readRecord(claim, onScreen)).adjustments[0]!.reference).toBe(reference);
});

test('a reference too long for the field is NotSentError and posts nothing', async () => {
  await expect(send('R'.repeat(45))).rejects.toThrow(NotSentError);
  expect(terminal.adjustments('CLM-1010')).toEqual([]);
});

test('a form that shows another claim id is NotSentError', async () => {
  faults.showClaimId = 'CLM-1001';
  await expect(send('RLY-1')).rejects.toThrow(NotSentError);
  expect(terminal.adjustments('CLM-1010')).toEqual([]);
});

test('a connection dropped after F10 is not NotSentError, and posted once', async () => {
  faults.dropAfterCommit = true;
  const failure = await send('RLY-1').then(() => null, (e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(NotSentError);
  expect(terminal.adjustments('CLM-1010')).toHaveLength(1);
});

test('snapshots contain no patient name', async () => {
  await adapter.readRecord(claim, onScreen);
  expect(snapshots.join('\n')).toContain('CLAIM DETAIL');
  expect(snapshots.join('\n')).not.toContain('Murphy');
});

const ninth = loadSeed().claims[8]!; // CLM-1009
const old = { reference: 'OLD-1', amountCents: 500, reasonCode: 'CO-45' };

test('an adjustment typed by hand with spaces is still read', async () => {
  const prepared = await adapter.prepareAdjustment(claim, { ...payload, amountCents: 2000, reasonCode: 'CO 45' }, onScreen);
  await prepared.send('MANUAL 12');
  await prepared.discard();
  expect((await adapter.readRecord(claim, onScreen)).adjustments).toEqual([
    { reference: 'MANUAL 12', amountCents: 2000, reasonCode: 'CO 45' },
  ]);
});

test('an adjustment row it cannot read is an error, never skipped', async () => {
  // CLM-1008 is seeded with an amount too wide for its column.
  await expect(adapter.readRecord(loadSeed().claims[7]!, onScreen)).rejects.toThrow(/cannot read/);
});

test.each(['REASON', 'BALANCE  : ', 'CLAIM DETAIL'])('a pause after %s does not cut the record short', async (text) => {
  faults.pauseAfter = { text, ms: 500 };
  expect(await adapter.readRecord(ninth, onScreen)).toEqual({ claimId: 'CLM-1009', balanceCents: 27000, adjustments: [old] });
});

test('a slow link still posts once', async () => {
  faults.latencyMs = 450;
  await send('RLY-1');
  expect(terminal.adjustments('CLM-1010')).toHaveLength(1);
}, 30_000);

test('a screen that never finishes is reported without the patient on it', async () => {
  faults.pauseAfter = { text: 'BALANCE  : ', ms: 4000 };
  const failure = await adapter.readRecord(claim, onScreen).then(() => null, (e: Error) => e);
  expect(failure!.message).toMatch(/CLAIM DETAIL/);
  expect(failure!.message).not.toContain('Murphy');
}, 30_000);
