import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createStore, type Store } from '../../../packages/orchestrator/src/index.ts';
import { freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import { buildApi } from '../server/api.ts';

let url: string;
let store: Store;
let app: ReturnType<typeof buildApi>;
const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-api-'));
const sha = 'a'.repeat(64);

beforeAll(async () => {
  url = await freshDatabase('relay_api_test');
  store = createStore(url);
  await store.migrate();
  writeFileSync(join(screenshotDir, `${sha}.png`), 'png-bytes');
  app = buildApi({ store, mode: 'replay', screenshotDir, claimIds: ['CLM-1007'], allowedHosts: ['localhost:3000'] });
});
beforeEach(() => truncate(url));
afterAll(async () => { await app.close(); await store.close(); });

const headers = { host: 'localhost:3000' };
const get = (path: string) => app.inject({ url: path, headers });
const post = (path: string, payload: object, extra: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: path, payload, headers: { ...headers, ...extra } });

async function awaitingApproval() {
  const job = await store.createJob('CLM-1007');
  await store.transition((await store.leaseNext(1000))!, 'QUERY_PORTAL');
  await store.transition((await store.leaseNext(1000))!, 'QUERY_TERMINAL');
  await store.transition((await store.leaseNext(1000))!, 'ANALYZE_DENIAL');
  await store.requestApproval((await store.leaseNext(1000))!,
    { payload: { type: 'APPEAL', claimId: 'CLM-1007', letter: 'x' }, claimHash: 'h' });
  return { job, approval: (await store.getApproval(job.id))! };
}

test('meta reports the mode and claim ids', async () => {
  expect((await get('/api/meta')).json()).toEqual({ mode: 'replay', claimIds: ['CLM-1007'] });
});

test('create, list and fetch a job', async () => {
  const created = await post('/api/jobs', { claimId: 'CLM-1007' });
  expect(created.statusCode).toBe(201);
  const [listed] = (await get('/api/jobs')).json();
  expect(listed).toMatchObject({ claimId: 'CLM-1007', state: 'QUEUED' });
  expect(listed).not.toHaveProperty('data');
  const detail = (await get(`/api/jobs/${listed.id}`)).json();
  expect(detail).toMatchObject({ job: { id: listed.id }, approval: null });
  expect(detail.timeline[0].type).toBe('created');
});

test('unknown claim is 400, second open job is 409, unknown job is 404', async () => {
  expect((await post('/api/jobs', { claimId: 'CLM-1' })).statusCode).toBe(400);
  await post('/api/jobs', { claimId: 'CLM-1007' });
  expect((await post('/api/jobs', { claimId: 'CLM-1007' })).statusCode).toBe(409);
  expect((await get('/api/jobs/00000000-0000-0000-0000-000000000000')).statusCode).toBe(404);
  expect((await get('/api/jobs/nope')).statusCode).toBe(400);
});

test('stale payload hash gives 409, the right one 204', async () => {
  const { approval } = await awaitingApproval();
  const path = `/api/approvals/${approval.id}/decision`;
  expect((await post(path, { decision: 'APPROVED', payloadHash: 'old' })).statusCode).toBe(409);
  expect((await post(path, { decision: 'APPROVED', payloadHash: approval.payloadHash })).statusCode).toBe(204);
  expect((await post(path, { decision: 'APPROVED', payloadHash: approval.payloadHash })).statusCode).toBe(409);
});

test('foreign Host, foreign Origin and form-encoded POST are refused', async () => {
  const body = { claimId: 'CLM-1007' };
  expect((await app.inject({ url: '/api/jobs', headers: { host: 'evil.test' } })).statusCode).toBe(403);
  expect((await post('/api/jobs', body, { origin: 'http://evil.test' })).statusCode).toBe(403);
  expect((await post('/api/jobs', body, { origin: 'null' })).statusCode).toBe(403);
  const form = await app.inject({
    method: 'POST', url: '/api/jobs', payload: 'claimId=CLM-1007',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
  });
  expect(form.statusCode).toBe(415);
  const plain = await app.inject({
    method: 'POST', url: '/api/jobs', payload: JSON.stringify(body), headers: { ...headers, 'content-type': 'text/plain' },
  });
  expect(plain.statusCode).toBe(415);
  expect(await store.listJobs()).toHaveLength(0);
  expect((await post('/api/jobs', body, { origin: 'http://localhost:3000' })).statusCode).toBe(201);
});

test('screenshots are served by hash only', async () => {
  const ok = await get(`/api/screenshots/${sha}`);
  expect(ok.statusCode).toBe(200);
  expect(ok.headers['content-type']).toBe('image/png');
  expect((await get('/api/screenshots/..%2F..%2Fetc%2Fpasswd')).statusCode).toBe(400);
  expect((await get(`/api/screenshots/${'b'.repeat(64)}`)).statusCode).toBe(404);
});

async function awaitingCode() {
  const job = await store.createJob('CLM-1007');
  await store.transition((await store.leaseNext(1000))!, 'QUERY_PORTAL');
  await store.transition((await store.leaseNext(1000))!, 'AWAITING_MFA',
    { data: { mfa: { challengeId: 'ch-1', resume: 'QUERY_PORTAL' } } });
  return job.id;
}

test('a six-digit code is passed on once, and never returned', async () => {
  const id = await awaitingCode();
  const send = () => post(`/api/jobs/${id}/code`, { challengeId: 'ch-1', code: '482913' });
  expect((await send()).statusCode).toBe(204);
  expect((await send()).statusCode).toBe(409);
  expect((await get(`/api/jobs/${id}`)).body).not.toContain('"482913"');
  expect(await store.takeCode((await store.leaseNext(1000))!)).toBe('482913');
});

test.each(['12345', '1234567', 'abcdef', ''])('the code %j is refused', async (code) => {
  const id = await awaitingCode();
  expect((await post(`/api/jobs/${id}/code`, { challengeId: 'ch-1', code })).statusCode).toBe(400);
  expect(await store.leaseNext(1000)).toBeNull();
});

test('a code from another origin is refused', async () => {
  const id = await awaitingCode();
  const res = await post(`/api/jobs/${id}/code`, { challengeId: 'ch-1', code: '482913' }, { origin: 'http://evil.test' });
  expect(res.statusCode).toBe(403);
});
