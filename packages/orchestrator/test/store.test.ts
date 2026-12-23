import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { hashOf } from '../../domain/src/index.ts';
import {
  AlreadySubmittedError, createStore, IllegalTransitionError, LeaseLostError, OpenJobExistsError,
  StaleApprovalError, type LeasedJob, type Store,
} from '../src/index.ts';
import { expireLeases, freshDatabase, sqlOn, truncate } from './db.ts';

let url: string;
let store: Store;
beforeAll(async () => {
  url = await freshDatabase('relay_store_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(() => truncate(url));
afterAll(() => store.close());

const payload = { type: 'APPEAL' as const, claimId: 'CLM-1', letter: 'x' };
const lease = async (ms = 30_000) => (await store.leaseNext(ms))!;

/** Drives a new job to AWAITING_APPROVAL. */
async function awaiting(claimId = 'CLM-1') {
  const job = await store.createJob(claimId);
  await store.transition(await lease(), 'QUERY_PORTAL');
  await store.transition(await lease(), 'QUERY_TERMINAL');
  await store.transition(await lease(), 'ANALYZE_DENIAL');
  await store.requestApproval(await lease(), { payload, claimHash: 'h' });
  return { job, approval: (await store.getApproval(job.id))! };
}
async function approved(claimId = 'CLM-1'): Promise<LeasedJob> {
  const { approval } = await awaiting(claimId);
  await store.decide(approval.id, approval.payloadHash, 'APPROVED');
  return lease();
}

test('second open job for a claim is refused', async () => {
  await store.createJob('CLM-1');
  await expect(store.createJob('CLM-1')).rejects.toThrow(OpenJobExistsError);
});

test('a closed job does not block a new one', async () => {
  await store.createJob('CLM-1');
  await store.transition(await lease(), 'FAILED', { reason: 'x' });
  await expect(store.createJob('CLM-1')).resolves.toMatchObject({ state: 'QUEUED' });
});

test('20 parallel leaseNext calls over 5 jobs yield 5 distinct jobs', async () => {
  for (let i = 0; i < 5; i++) await store.createJob(`CLM-${i}`);
  const got = (await Promise.all(Array.from({ length: 20 }, () => store.leaseNext(30_000)))).filter(Boolean);
  expect(got).toHaveLength(5);
  expect(new Set(got.map((j) => j!.id)).size).toBe(5);
});

test('expired lease can be re-leased and the old token is rejected', async () => {
  await store.createJob('CLM-1');
  const first = await lease();
  await expireLeases(url);
  const second = await lease();
  expect(second.attempts).toBe(2);
  await expect(store.transition(first, 'QUERY_PORTAL')).rejects.toThrow(LeaseLostError);
  await expect(store.retryLater(first, 0, 'e')).rejects.toThrow(LeaseLostError);
  expect(await store.renewLease(first, 1000)).toBe(false);
  await store.transition(second, 'QUERY_PORTAL');
  expect(await store.getJob(second.id)).toMatchObject({ state: 'QUERY_PORTAL', attempts: 0 });
});

test('retryLater hides the job until the delay passes', async () => {
  await store.createJob('CLM-1');
  await store.retryLater(await lease(), 60_000, 'boom');
  expect(await store.leaseNext(1000)).toBeNull();
});

test('AWAITING_APPROVAL jobs are never leased', async () => {
  await awaiting();
  expect(await store.leaseNext(1000)).toBeNull();
});

test('decide with a wrong payload hash throws StaleApprovalError', async () => {
  const { job, approval } = await awaiting();
  expect(approval.payloadHash).toBe(hashOf(payload));
  await expect(store.decide(approval.id, 'nope', 'APPROVED')).rejects.toThrow(StaleApprovalError);
  expect((await store.getJob(job.id))!.state).toBe('AWAITING_APPROVAL');
});

test('two concurrent approvals: one succeeds, one StaleApprovalError', async () => {
  const { approval } = await awaiting();
  const results = await Promise.allSettled([
    store.decide(approval.id, approval.payloadHash, 'APPROVED'),
    store.decide(approval.id, approval.payloadHash, 'APPROVED'),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(StaleApprovalError);
});

test('rejecting moves the job to REJECTED', async () => {
  const { job, approval } = await awaiting();
  await store.decide(approval.id, approval.payloadHash, 'REJECTED');
  expect((await store.getJob(job.id))!.state).toBe('REJECTED');
});

test('second submission for a claim throws AlreadySubmittedError, from any job or action type', async () => {
  const job = await approved();
  const { reference } = await store.recordSubmission(job, 'APPEAL');
  expect(reference).toMatch(/^RLY-/);
  await expect(store.recordSubmission(job, 'CORRECTED_CLAIM')).rejects.toThrow(AlreadySubmittedError);
  await store.transition(job, 'COMPLETED');
  const later = await approved();
  await expect(store.recordSubmission(later, 'APPEAL')).rejects.toThrow(AlreadySubmittedError);
  await store.confirmSubmission(reference);
  expect((await store.getSubmission('CLM-1'))!.confirmedAt).toBeInstanceOf(Date);
});

test('a stale token cannot record a submission', async () => {
  const first = await approved();
  await expireLeases(url);
  await lease();
  await expect(store.recordSubmission(first, 'APPEAL')).rejects.toThrow(LeaseLostError);
});

test('audit rows cannot be updated or deleted', async () => {
  const job = await store.createJob('CLM-1');
  await store.audit(job.id, 'note', { a: 1 }, 'f'.repeat(64));
  await expect(sqlOn(url, 'UPDATE audit_logs SET type = $1', ['x'])).rejects.toThrow(/append-only/);
  await expect(sqlOn(url, 'DELETE FROM audit_logs')).rejects.toThrow(/append-only/);
  expect((await store.getTimeline(job.id)).map((r) => r.type)).toContain('note');
});

test('illegal transition QUEUED -> EXECUTE_COMMIT is refused', async () => {
  await store.createJob('CLM-1');
  await expect(store.transition(await lease(), 'EXECUTE_COMMIT')).rejects.toThrow(IllegalTransitionError);
});

test('only decide can leave AWAITING_APPROVAL, and EXECUTE_COMMIT cannot FAIL', async () => {
  const job = await approved();
  await expect(store.transition(job, 'FAILED')).rejects.toThrow(IllegalTransitionError);
});

test('saveData merges under the lease and is refused without it', async () => {
  const job = await store.createJob('CLM-1');
  const first = await lease();
  await store.saveData(first, { letter: 'draft' });
  await expireLeases(url);
  const second = await lease();
  expect(second.data).toEqual({ letter: 'draft' });
  await expect(store.saveData(first, { letter: 'other' })).rejects.toThrow(LeaseLostError);
  expect((await store.getJob(job.id))!.data).toEqual({ letter: 'draft' });
});

test('a job in QUERY_TERMINAL is leased and blocks a second job for the claim', async () => {
  await store.createJob('CLM-1');
  await store.transition(await lease(), 'QUERY_PORTAL');
  await store.transition(await lease(), 'QUERY_TERMINAL');
  await expect(store.createJob('CLM-1')).rejects.toThrow(OpenJobExistsError);
  expect((await lease()).state).toBe('QUERY_TERMINAL');
});

test('the portal step cannot skip the terminal', async () => {
  await store.createJob('CLM-1');
  await store.transition(await lease(), 'QUERY_PORTAL');
  await expect(store.transition(await lease(), 'ANALYZE_DENIAL')).rejects.toThrow(IllegalTransitionError);
});
