import * as OTPAuth from 'otpauth';
import { afterEach, expect, test } from 'vitest';
import seed from '../../../seed/claims.json' with { type: 'json' };
import { SeedSchema } from '../../../packages/domain/src/index.ts';
import { buildPortal } from '../src/server.ts';

const totpSecret = 'JBSWY3DPEHPK3PXP';
const opts = { seed: SeedSchema.parse(seed).claims, username: 'biller', password: 'demo-pass', totpSecret };
let app = buildPortal(opts);
afterEach(async () => { await app.close(); app = buildPortal(opts); });

const code = () => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(totpSecret) }).generate();
const form = (body: Record<string, string>) => ({
  payload: new URLSearchParams(body).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});
async function login() {
  const res = await app.inject({ method: 'POST', url: '/login', ...form({ username: 'biller', password: 'demo-pass', code: code() }) });
  const c = res.cookies[0]!;
  return { [c.name]: c.value };
}
const appeal = (cookies: Record<string, string>, reference: string) =>
  app.inject({ method: 'POST', url: '/claims/CLM-1007/appeals', cookies, ...form({ letter: 'Please review.', reference }) });

test('claim page without a session redirects to /login', async () => {
  const res = await app.inject('/claims/CLM-1006');
  expect(res.statusCode).toBe(302);
  expect(res.headers.location).toBe('/login');
});

test('wrong TOTP code is refused', async () => {
  const wrong = code() === '000000' ? '111111' : '000000';
  const res = await app.inject({ method: 'POST', url: '/login', ...form({ username: 'biller', password: 'demo-pass', code: wrong }) });
  expect(res.statusCode).toBe(401);
  expect(res.cookies).toHaveLength(0);
});

test('valid login then claim page shows status and history', async () => {
  const cookies = await login();
  const res = await app.inject({ url: '/claims/CLM-1006', cookies });
  expect(res.statusCode).toBe(200);
  expect(res.body).toContain('DENIED');
  expect(res.body).toContain('Submission history');
  const eob = await app.inject({ url: '/claims/CLM-1006/eob', cookies });
  expect(eob.body).toContain('CO-16');
});

test('unknown claim is a 404', async () => {
  const res = await app.inject({ url: '/claims/CLM-9999', cookies: await login() });
  expect(res.statusCode).toBe(404);
  expect(res.body).toContain('Claim not found');
});

test('appeal appears in history with its reference, escaped', async () => {
  const cookies = await login();
  await appeal(cookies, 'RLY-<b>1');
  const res = await app.inject({ url: '/claims/CLM-1007', cookies });
  expect(res.body).toContain('RLY-&lt;b&gt;1');
});

test('a second identical appeal is also recorded', async () => {
  const cookies = await login();
  await appeal(cookies, 'RLY-same');
  await appeal(cookies, 'RLY-same');
  const res = await app.inject({ url: '/claims/CLM-1007', cookies });
  expect(res.body.match(/RLY-same/g)).toHaveLength(2);
});
