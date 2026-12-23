import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { buildTerminal } from '../../../apps/mock-terminal/src/index.ts';
import type { ModelClient } from '../src/model/client.ts';
import { createReplayClient } from '../src/model/replay.ts';
import { goTo, ScreenPlanSchema, signOn, UnknownScreenError } from '../src/terminal/navigate.ts';
import { buildScreenInput, recognise } from '../src/terminal/recognise.ts';
import { openSession, type TerminalSession } from '../src/terminal/session.ts';

const replay = createReplayClient(fileURLToPath(new URL('../fixtures/replay', import.meta.url)));
const claim = loadSeed().claims[9]!; // CLM-1010
let terminal: ReturnType<typeof buildTerminal>;
let session: TerminalSession;

async function start(variant: 'standard' | 'relabelled') {
  terminal = buildTerminal({ seed: loadSeed().claims, username: 'biller', password: 'demo-pass', variant });
  const { port, fingerprint } = await terminal.listen(0);
  session = await openSession({ host: '127.0.0.1', port, username: 'biller', password: 'demo-pass', hostFingerprint: fingerprint });
  await signOn(session, 'biller', 'demo-pass');
}
afterEach(async () => { session.close(); await terminal.close(); });

const ctx = (model: ModelClient, onModelCall = vi.fn()) =>
  ({ claimId: claim.claimId, patient: claim.patient, model, onModelCall });
const silent = (): ModelClient => ({ mode: 'replay', run: vi.fn() });
const answering = (output: unknown): ModelClient =>
  ({ mode: 'replay', run: vi.fn(async () => ({ ok: true as const, output: output as never, model: 'fake' })) });

test('standard screens are recognised and need no model call', async () => {
  await start('standard');
  const model = silent();
  const screen = await goTo(session, 'DETAIL_VIEW', ctx(model));
  expect(recognise(screen)).toBe('DETAIL_VIEW');
  expect(model.run).not.toHaveBeenCalled();
});

test('a relabelled menu and search are handled by the model', async () => {
  await start('relabelled');
  const onModelCall = vi.fn();
  expect(recognise(await goTo(session, 'DETAIL_VIEW', ctx(replay, onModelCall)))).toBe('DETAIL_VIEW');
  expect(onModelCall.mock.calls.map(([c]) => c.accepted)).toEqual([true, true]);
});

test('the relabelled menu leads to the adjustment screen', async () => {
  await start('relabelled');
  expect(recognise(await goTo(session, 'ADJUSTMENT', ctx(replay)))).toBe('ADJUSTMENT');
});

test.each([
  ['extra keys', { screen: 'MENU', keys: ['1', 'ENTER', 'ENTER'] }],
  ['the wrong screen name', { screen: 'CLAIM_SEARCH', keys: ['1', 'ENTER'] }],
  ['UNKNOWN', { screen: 'UNKNOWN', keys: [] }],
  ['the adjustment key on the way to inquiry', { screen: 'MENU', keys: ['2', 'ENTER'] }],
])('a plan with %s sends nothing', async (_name, plan) => {
  await start('relabelled');
  const before = session.screen();
  await expect(goTo(session, 'DETAIL_VIEW', ctx(answering(plan)))).rejects.toThrow(UnknownScreenError);
  expect(session.screen()).toEqual(before);
});

test('ScreenPlanSchema rejects F10', () => {
  expect(ScreenPlanSchema.safeParse({ screen: 'MENU', keys: ['F10'] }).success).toBe(false);
});

test('screen input has no patient identifiers', () => {
  const p = claim.patient;
  const input = buildScreenInput([`  PATIENT : ${p.name}  ${p.ssn}  ${p.memberId}  DOB ${p.dob}`, '', ''], 'DETAIL_VIEW', p);
  const json = JSON.stringify(input);
  for (const secret of [...p.name.split(' '), p.ssn, p.memberId, p.dob]) expect(json).not.toContain(secret);
  expect(input.screen).toHaveLength(1);
});

test('after the menu, an unrecognised screen on the way to posting is never sent to the model', async () => {
  await start('standard');
  const model = silent();
  // Pretend the adjustment screen's title changed.
  const real = session.screen.bind(session);
  const disguised: TerminalSession = {
    ...session,
    settle: async () => (await session.settle()).map((r) => r.replace('POST ADJUSTMENT', 'BALANCE ENTRY')),
    screen: () => real().map((r) => r.replace('POST ADJUSTMENT', 'BALANCE ENTRY')),
  };
  await expect(goTo(disguised, 'ADJUSTMENT', ctx(model))).rejects.toThrow(UnknownScreenError);
  expect(model.run).not.toHaveBeenCalled();
});

test('an unknown claim on the terminal is reported as such', async () => {
  await start('standard');
  await expect(goTo(session, 'DETAIL_VIEW', { ...ctx(silent()), claimId: 'CLM-9999' })).rejects.toThrow(/not found/i);
});
