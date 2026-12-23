import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../../../apps/mock-payer-portal/src/index.ts';
import { createPortalAdapter, MfaRequiredError, type PortalAdapter } from '../src/portal.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
let app: ReturnType<typeof buildPortal>;
let adapter: PortalAdapter;
let requests: string[];
afterEach(async () => { await adapter.close(); await app.close(); });

async function start(options: Partial<PortalOptions> = {}) {
  requests = [];
  app = buildPortal({ seed: loadSeed().claims, ...creds, mfa: 'code', ...options });
  app.addHook('onRequest', async (req) => { requests.push(`${req.method} ${req.url}`); });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  adapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir });
}
const codes = async () =>
  [...(await app.inject('/outbox')).body.matchAll(/data-code>(\d+)</g)].map((m) => m[1]!);
const other = (code: string) => (code === '000000' ? '111111' : '000000');
/** The challenge a call stops at. */
const stopped = (work: Promise<unknown>) => work.then(
  () => { throw new Error('it did not ask for a code'); },
  (e) => { if (e instanceof MfaRequiredError) return e.challengeId; throw e; });
const read = () => adapter.readClaim('CLM-1006');

test('a read in code mode throws MfaRequiredError and sends one code', async () => {
  await start();
  const id = await stopped(read());
  expect(await codes()).toHaveLength(1);
  expect(adapter.signInStatus(id)).toBe('pending');
});

test('a second read reuses the challenge and touches nothing', async () => {
  await start();
  const id = await stopped(read());
  const before = requests.length;
  expect(await stopped(read())).toBe(id);
  expect(requests).toHaveLength(before);
});

test('two reads at once send one code', async () => {
  await start();
  const [a, b] = await Promise.all([stopped(read()), stopped(read())]);
  expect(a).toBe(b);
  expect(await codes()).toHaveLength(1);
});

test('the right code signs in and the read then works', async () => {
  await start();
  const id = await stopped(read());
  expect(await adapter.completeSignIn(id, (await codes())[0]!)).toBe('signed_in');
  expect(adapter.signInStatus(id)).toBe('signed_in');
  expect((await read()).claim.claimId).toBe('CLM-1006');
});

test('wrong codes: wrong, wrong, locked, and the status stays locked', async () => {
  await start();
  const id = await stopped(read());
  const wrong = other((await codes())[0]!);
  expect(await adapter.completeSignIn(id, wrong)).toBe('wrong');
  expect(adapter.signInStatus(id)).toBe('pending');
  expect(await adapter.completeSignIn(id, wrong)).toBe('wrong');
  expect(await adapter.completeSignIn(id, wrong)).toBe('locked');
  expect(adapter.signInStatus(id)).toBe('locked');
  expect(await adapter.completeSignIn(id, wrong)).toBe('locked');
  expect(await codes()).toHaveLength(1);
});

test('an expired challenge is gone, and the next read sends a new code', async () => {
  await start({ codeTtlMs: 0 });
  const id = await stopped(read());
  expect(await adapter.completeSignIn(id, (await codes())[0]!)).toBe('gone');
  expect(adapter.signInStatus(id)).toBe('gone');
  expect(await stopped(read())).not.toBe(id);
  expect(await codes()).toHaveLength(2);
});

test('an unknown challenge is gone and nothing is typed', async () => {
  await start();
  expect(adapter.signInStatus('nope')).toBe('gone');
  expect(await adapter.completeSignIn('nope', '123456')).toBe('gone');
  expect(requests).toHaveLength(0);
});

test('prepareSubmission stops at the code before any form is touched', async () => {
  await start();
  await stopped(adapter.prepareSubmission({ type: 'APPEAL', claimId: 'CLM-1007', letter: 'x' }));
  expect(requests.filter((r) => r.includes('appeals'))).toHaveLength(0);
});

test('a failure while typing does not carry the code, and drops the challenge', async () => {
  await start();
  const id = await stopped(read());
  await app.close();
  const error = await adapter.completeSignIn(id, '482913').then(() => null, (e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect(`${error!.message}\n${error!.stack}`).not.toContain('482913');
  expect((error as Error & { cause?: unknown }).cause).toBeUndefined();
  expect(adapter.signInStatus(id)).toBe('gone');
});
