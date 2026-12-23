import * as OTPAuth from 'otpauth';
import { afterEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../src/index.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
let app: ReturnType<typeof buildPortal>;
afterEach(() => app.close());

const start = (options: Partial<PortalOptions> = {}) =>
  (app = buildPortal({ seed: loadSeed().claims, ...creds, mfa: 'code', ...options }));
const post = (url: string, payload: Record<string, string>, cookies: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload, cookies });
const jar = (res: { cookies: { name: string; value: string }[] }) =>
  Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
const codes = async () =>
  [...(await app.inject('/outbox')).body.matchAll(/data-code>(\d+)</g)].map((m) => m[1]!);
const password = () => post('/login', { username: 'biller', password: 'demo-pass' });
const other = (code: string) => (code === '000000' ? '111111' : '000000');

test('totp mode is unchanged', async () => {
  start({ mfa: undefined });
  expect((await app.inject('/login')).body).toContain('Authenticator code');
  const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(creds.totpSecret) }).generate();
  const res = await post('/login', { username: 'biller', password: 'demo-pass', code });
  expect(res.headers.location).toBe('/welcome');
  expect((await password()).statusCode).toBe(401);
  expect((await app.inject('/outbox')).statusCode).toBe(404);
  expect((await app.inject('/verify')).statusCode).toBe(404);
});

test('a password alone sends a code and gives no session', async () => {
  start();
  expect((await app.inject('/login')).body).not.toContain('Authenticator code');
  const res = await password();
  expect(res.headers.location).toBe('/verify');
  expect((await codes())[0]).toMatch(/^\d{6}$/);
  const claim = await app.inject({ url: '/claims/CLM-1006', cookies: jar(res) });
  expect(claim.headers.location).toBe('/login');
  const form = (await app.inject({ url: '/verify', cookies: jar(res) })).body;
  expect(form).toContain('Emailed code');
  expect(form).toContain('>Verify</button>');
  expect(form).not.toContain((await codes())[0]);
});

test('a wrong password sends nothing', async () => {
  start();
  expect((await post('/login', { username: 'biller', password: 'nope' })).statusCode).toBe(401);
  expect(await codes()).toHaveLength(0);
});

test('the right code signs in', async () => {
  start();
  const pending = jar(await password());
  const res = await post('/verify', { code: (await codes())[0]! }, pending);
  expect(res.headers.location).toBe('/welcome');
  expect((await app.inject({ url: '/claims/CLM-1006', cookies: jar(res) })).statusCode).toBe(200);
});

test('the outbox lists the newest code first', async () => {
  start();
  await password();
  const first = (await codes())[0];
  await password();
  expect((await codes())[1]).toBe(first);
});

test('a wrong code is refused, and the third ends the challenge', async () => {
  start();
  const pending = jar(await password());
  const code = (await codes())[0]!;
  for (let i = 0; i < 2; i++) {
    const refused = await post('/verify', { code: other(code) }, pending);
    expect(refused.statusCode).toBe(401);
    expect(refused.body).toContain('That code was not accepted');
  }
  expect((await post('/verify', { code: other(code) }, pending)).headers.location).toBe('/login?locked=1');
  expect((await post('/verify', { code }, pending)).headers.location).toBe('/login');
});

test('an expired code is refused', async () => {
  start({ codeTtlMs: 0 });
  const pending = jar(await password());
  const res = await post('/verify', { code: (await codes())[0]! }, pending);
  expect(res.headers.location).toBe('/login');
  expect(jar(res).nhp_session).toBeUndefined();
});
