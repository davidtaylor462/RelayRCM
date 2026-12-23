import * as OTPAuth from 'otpauth';
import { afterEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../src/index.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
let app: ReturnType<typeof buildPortal>;
afterEach(() => app.close());

async function portal(options: Partial<PortalOptions> = {}) {
  app = buildPortal({ seed: loadSeed().claims, ...creds, ...options });
  const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(creds.totpSecret) }).generate();
  const login = await app.inject({ method: 'POST', url: '/login', payload: { ...creds, code } });
  const cookies = { nhp_session: login.cookies[0]!.value };
  return (url: string) => app.inject({ url, cookies });
}

test('the viewer needs a session', async () => {
  await portal();
  expect((await app.inject('/claims/CLM-1007/letters')).headers.location).toBe('/login');
});

test('a claim without a letter is 404', async () => {
  const get = await portal();
  expect((await get('/claims/CLM-1006/letters')).statusCode).toBe(404);
});

test('the page is a canvas with the letter only: no links, no patient details', async () => {
  const body = (await (await portal())('/claims/CLM-1007/letters')).body;
  expect(body).toContain('<canvas width="1024" height="768"');
  expect(body).toContain('2030-06-30');
  expect(body).not.toMatch(/<a |<header|<form/);
  const { patient } = loadSeed().claims.find((c) => c.claimId === 'CLM-1007')!;
  for (const secret of Object.values(patient)) expect(body).not.toContain(secret);
});

test('the letters option overrides the seed', async () => {
  const get = await portal({ letters: [{ claimId: 'CLM-1007', appealDeadline: '2020-01-02' }] });
  expect((await get('/claims/CLM-1007/letters')).body).toContain('2020-01-02');
});

test('the claim page does not mention the viewer', async () => {
  expect((await (await portal())('/claims/CLM-1007')).body).not.toContain('letters');
});
