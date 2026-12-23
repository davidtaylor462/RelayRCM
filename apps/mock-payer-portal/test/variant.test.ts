import * as OTPAuth from 'otpauth';
import { afterEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../src/index.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
let app: ReturnType<typeof buildPortal>;
afterEach(() => app.close());

async function portal(variant?: PortalOptions['variant']) {
  app = buildPortal({ seed: loadSeed().claims, ...creds, variant });
  const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(creds.totpSecret) }).generate();
  const login = await app.inject({ method: 'POST', url: '/login', payload: { ...creds, code } });
  const cookies = { nhp_session: login.cookies[0]!.value };
  return {
    get: async (url: string) => (await app.inject({ url, cookies })).body,
    post: (url: string, payload: Record<string, string>) => app.inject({ method: 'POST', url, cookies, payload }),
  };
}

test('standard pages keep their hooks', async () => {
  const body = await (await portal()).get('/claims/CLM-1007');
  expect(body).toContain('data-field="billedAmount"');
  expect(body).toContain('id="history"');
});

test('chaos removes hooks and renames labels', async () => {
  const site = await portal('chaos');
  const claim = await site.get('/claims/CLM-1007');
  expect(claim).not.toMatch(/data-field|data-pii|id="history"/);
  for (const label of ['Claim number', 'Claim state', 'Member name', 'Birth date', 'Total charges', 'Confirmation',
    'Letter of appeal', 'Tracking reference', 'ICD-10 codes']) expect(claim).toContain(label);
  expect(claim).toContain('name="reference"');
  const eob = await site.get('/claims/CLM-1007/eob');
  for (const label of ['Reason codes', 'Supplemental codes', 'Payer notes']) expect(eob).toContain(label);
  expect(await site.get('/login')).toContain('Authenticator code');
});

test('chaos keeps the buttons; chaos-buttons renames them', async () => {
  const chaos = await (await portal('chaos')).get('/claims/CLM-1007');
  expect(chaos).toContain('>Submit appeal</button>');
  await app.close();
  const renamed = await (await portal('chaos-buttons')).get('/claims/CLM-1007');
  expect(renamed).toContain('>Send appeal</button>');
  expect(renamed).toContain('>Send correction</button>');
  expect(renamed).toContain('Total charges');
});

test('a chaos submission is still recorded', async () => {
  const site = await portal('chaos');
  await site.post('/claims/CLM-1007/appeals', { letter: 'x', reference: 'RLY-chaos' });
  expect(await site.get('/claims/CLM-1007')).toContain('RLY-chaos');
});
