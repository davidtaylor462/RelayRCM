import { afterEach, expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { buildTerminal } from '../../../apps/mock-terminal/src/index.ts';
import { openSession, ScreenTimeoutError, type TerminalSession } from '../src/terminal/session.ts';

const faults: { chunkBytes?: number; delayMs?: number } = {};
let terminal: ReturnType<typeof buildTerminal>;
let session: TerminalSession | undefined;

async function start() {
  terminal = buildTerminal({ seed: loadSeed().claims, username: 'biller', password: 'demo-pass', faults });
  const { port, fingerprint } = await terminal.listen(0);
  return { host: '127.0.0.1', port, username: 'biller', password: 'demo-pass', hostFingerprint: fingerprint };
}
afterEach(async () => {
  session?.close(); session = undefined;
  Object.assign(faults, { chunkBytes: undefined, delayMs: undefined });
  await terminal.close();
});
const has = (text: string) => (screen: string[]) => screen.join('\n').includes(text);

test('renders the sign-on screen as 24 rows', async () => {
  session = await openSession(await start());
  const screen = await session.waitFor(has('SIGN ON'));
  expect(screen).toHaveLength(24);
  expect(screen[0]).toBe('  EDI-3270 SIGN ON');
  expect(screen[23]).toBe('  ENTER=Sign on');
});

test('typing and keys drive the screen', async () => {
  session = await openSession(await start());
  await session.waitFor(has('SIGN ON'));
  session.type('biller'); session.press('TAB'); session.type('demo-pass'); session.press('ENTER');
  expect((await session.waitFor(has('MAIN MENU')))[0]).toBe('  MAIN MENU');
});

test('a screen split into small chunks with delays is read only when complete', async () => {
  Object.assign(faults, { chunkBytes: 7, delayMs: 20 });
  session = await openSession(await start());
  const screen = await session.settle();
  expect(screen[0]).toBe('  EDI-3270 SIGN ON');
  expect(screen[23]).toBe('  ENTER=Sign on');
});

test('waitFor times out with the last screen in the message', async () => {
  session = await openSession({ ...(await start()), timeoutMs: 500 });
  await session.waitFor(has('SIGN ON'));
  const failure = session.waitFor(has('NEVER'));
  await expect(failure).rejects.toThrow(ScreenTimeoutError);
  await expect(failure).rejects.toThrow('EDI-3270 SIGN ON');
});

test('a wrong host fingerprint is refused, and so is no setting at all', async () => {
  const cfg = await start();
  await expect(openSession({ ...cfg, hostFingerprint: 'wrong' })).rejects.toThrow(/host/i);
  await expect(openSession({ ...cfg, hostFingerprint: undefined })).rejects.toThrow(/fingerprint/i);
  session = await openSession({ ...cfg, hostFingerprint: undefined, insecureHostKey: true });
});
