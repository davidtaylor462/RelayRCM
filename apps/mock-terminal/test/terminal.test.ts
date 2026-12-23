import { afterEach, expect, test } from 'vitest';
import { loadSeed } from '../../mock-payer-portal/src/index.ts';
import { buildTerminal } from '../src/index.ts';
import { connect, ENTER, F10, F3, TAB } from './client.ts';

let terminal: ReturnType<typeof buildTerminal>;
let port: number;
async function start(variant: 'standard' | 'relabelled' = 'standard') {
  terminal = buildTerminal({ seed: loadSeed().claims, username: 'biller', password: 'demo-pass', variant });
  ({ port } = await terminal.listen(0));
}
afterEach(() => terminal.close());

async function signedOn() {
  const session = await connect(port);
  await session.send('');
  await session.send(`biller${TAB}demo-pass${ENTER}`);
  return session;
}

test('wrong password is refused', async () => {
  await start();
  await expect(connect(port, 'nope')).rejects.toThrow(/authentication/i);
});

test('sign on, inquiry and detail show the seeded claim', async () => {
  await start();
  const session = await connect(port);
  const signOn = await session.send('');
  expect(signOn).toContain('EDI-3270 SIGN ON');
  const menu = await session.send(`biller${TAB}demo-pass${ENTER}`);
  expect(menu).toContain('MAIN MENU');
  expect(menu).toContain('1. Claim Inquiry');
  expect(await session.send(`1${ENTER}`)).toContain('CLAIM INQUIRY');
  const detail = await session.send(`CLM-1010${ENTER}`);
  expect(detail).toContain('CLAIM DETAIL');
  expect(detail).toContain('CLAIM ID : CLM-1010');
  expect(detail).toContain('BALANCE  : 1320.00');
  expect(detail).toContain('Declan Murphy');
  expect(await session.send(F3)).toContain('CLAIM INQUIRY');
  session.close();
});

test('an unknown claim id says so and stays on the inquiry screen', async () => {
  await start();
  const session = await signedOn();
  await session.send(`1${ENTER}`);
  const out = await session.send(`CLM-9999${ENTER}`);
  expect(out).toContain('CLAIM NOT FOUND');
  expect(out).toContain('CLAIM INQUIRY');
  session.close();
});

test('F10 posts an adjustment with its reference and lowers the balance', async () => {
  await start();
  const session = await signedOn();
  expect(await session.send(`2${ENTER}`)).toContain('POST ADJUSTMENT');
  await session.send(`CLM-1010${TAB}1320.00${TAB}CO-29${TAB}RLY-abc`);
  expect(terminal.adjustments('CLM-1010')).toHaveLength(0);
  expect(await session.send(F10)).toContain('ADJUSTMENT POSTED');
  expect(terminal.adjustments('CLM-1010')).toMatchObject([{ reference: 'RLY-abc', amountCents: 132000, reasonCode: 'CO-29' }]);
  await session.send(F3);
  await session.send(`1${ENTER}`);
  const detail = await session.send(`CLM-1010${ENTER}`);
  expect(detail).toContain('BALANCE  : 0.00');
  expect(detail).toContain('RLY-abc');
  session.close();
});

test('the relabelled variant changes the menu and inquiry only', async () => {
  await start('relabelled');
  const session = await connect(port);
  expect(await session.send('')).toContain('EDI-3270 SIGN ON');
  expect(await session.send(`biller${TAB}demo-pass${ENTER}`)).toContain('SELECT FUNCTION');
  expect(await session.send(`1${ENTER}`)).toContain('CLM LOOKUP');
  expect(await session.send(`CLM-1010${ENTER}`)).toContain('CLAIM DETAIL');
  session.close();
});
