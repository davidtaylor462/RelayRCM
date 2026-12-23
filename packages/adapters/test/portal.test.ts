import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../../../apps/mock-payer-portal/src/index.ts';
import { ClaimNotFoundError, createPortalAdapter, type PortalAdapter } from '../src/portal.ts';
import { NotSentError } from '../src/submission.ts';

const faults: NonNullable<PortalOptions['faults']> = {};
const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
let baseUrl: string;
let app: ReturnType<typeof buildPortal>;
let adapter: PortalAdapter;

beforeAll(async () => {
  app = buildPortal({ seed: loadSeed().claims, ...creds, faults });
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});
beforeEach(async () => {
  Object.assign(faults, { dropSubmitResponse: false, expireSessions: false, rejectLogins: 0, expireOn: undefined });
  await adapter?.close();
  adapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir, totpRetryDelayMs: () => 0 });
});
afterAll(async () => { await adapter.close(); await app.close(); });

const appeal = (claimId: string) => ({ type: 'APPEAL' as const, claimId, letter: 'Please review.' });
const references = async (claimId: string) => (await adapter.readClaim(claimId)).claim.history.map((h) => h.reference);

test('reads CLM-1006 with denial CO-16, patient fields and a screenshot', async () => {
  const { claim, screenshotSha256 } = await adapter.readClaim('CLM-1006');
  expect(claim).toEqual(loadSeed().claims[5]);
  expect(readFileSync(join(screenshotDir, `${screenshotSha256}.png`)).subarray(1, 4).toString()).toBe('PNG');
});

test('a paid claim has no denial', async () => {
  expect((await adapter.readClaim('CLM-1001')).claim.denial).toBeNull();
});

test('unknown claim throws ClaimNotFoundError', async () => {
  await expect(adapter.readClaim('CLM-9999')).rejects.toThrow(ClaimNotFoundError);
});

test('re-logs in once when the session has expired', async () => {
  await adapter.readClaim('CLM-1001');
  faults.expireSessions = true;
  expect((await adapter.readClaim('CLM-1002')).claim.claimId).toBe('CLM-1002');
});

test('a rejected TOTP code is retried with the next code', async () => {
  faults.rejectLogins = 1;
  expect((await adapter.readClaim('CLM-1001')).claim.claimId).toBe('CLM-1001');
});

test('two rejected codes are an error, not a loop', async () => {
  faults.rejectLogins = 2;
  await expect(adapter.readClaim('CLM-1001')).rejects.toThrow(/sign in/i);
});

test('submit records exactly one history entry with the reference', async () => {
  await adapter.submit(appeal('CLM-1007'), 'RLY-one');
  expect((await references('CLM-1007')).filter((r) => r === 'RLY-one')).toHaveLength(1);
});

test('submit sends corrected fields', async () => {
  await adapter.submit({ type: 'CORRECTED_CLAIM', claimId: 'CLM-1006', fields: { diagnosisCodes: 'E11.65' } }, 'RLY-fix');
  expect(await references('CLM-1006')).toContain('RLY-fix');
});

test('submit with a dropped response throws and still sends only once', async () => {
  await adapter.readClaim('CLM-1010');
  faults.dropSubmitResponse = true;
  await expect(adapter.submit(appeal('CLM-1010'), 'RLY-drop')).rejects.toThrow();
  faults.dropSubmitResponse = false;
  expect((await references('CLM-1010')).filter((r) => r === 'RLY-drop')).toHaveLength(1);
});

test('a session that expires before the send is reported as not sent', async () => {
  const prepared = await adapter.prepareSubmission(appeal('CLM-1005'));
  faults.expireSessions = true;
  await expect(prepared.send('RLY-late')).rejects.toThrow(NotSentError);
  await prepared.discard();
  expect(await references('CLM-1005')).not.toContain('RLY-late');
});

test('a session that expires before the EOB page is renewed', async () => {
  await adapter.readClaim('CLM-1001');
  faults.expireOn = '/eob';
  expect((await adapter.readClaim('CLM-1006')).claim.denial!.codes).toEqual(['CO-16']);
});
