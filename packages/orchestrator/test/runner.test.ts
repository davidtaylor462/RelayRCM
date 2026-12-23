import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createStore, runOnce, SimulatedCrash, type StepHandler, type Store, type StepState } from '../src/index.ts';
import { expireLeases, freshDatabase, sqlOn, truncate } from './db.ts';

let url: string;
let store: Store;
beforeAll(async () => {
  url = await freshDatabase('relay_runner_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(() => truncate(url));
afterAll(() => store.close());

const handlers = (h: StepHandler): Record<StepState, StepHandler> =>
  ({ QUEUED: h, QUERY_PORTAL: h, QUERY_TERMINAL: h, ANALYZE_DENIAL: h, EXECUTE_COMMIT: h });
const fail: StepHandler = async () => { throw new Error('portal down'); };
const next: StepHandler = async () => ({ kind: 'next', to: 'QUERY_PORTAL', data: { seen: true } });
const opts = { backoffMs: [0, 0, 0] };
const state = async (id: string) => (await store.getJob(id))!;

test('returns false with nothing to do', async () => {
  expect(await runOnce(store, handlers(next))).toBe(false);
});

test('applies the handler result and records the step', async () => {
  const job = await store.createJob('CLM-1');
  expect(await runOnce(store, handlers(next))).toBe(true);
  expect(await state(job.id)).toMatchObject({ state: 'QUERY_PORTAL', data: { seen: true } });
  const steps = await sqlOn(url, 'SELECT state, attempt, outcome FROM job_steps');
  expect(steps.rows).toEqual([{ state: 'QUEUED', attempt: 1, outcome: 'ok' }]);
});

test('a throwing handler is retried, then FAILED after 3 attempts', async () => {
  const job = await store.createJob('CLM-1');
  await runOnce(store, handlers(fail), opts);
  await runOnce(store, handlers(fail), opts);
  expect((await state(job.id)).state).toBe('QUEUED');
  await runOnce(store, handlers(fail), opts);
  expect(await state(job.id)).toMatchObject({ state: 'FAILED', reason: expect.stringContaining('portal down') });
});

async function toCommit() {
  const job = await store.createJob('CLM-1');
  await sqlOn(url, "UPDATE jobs SET state = 'EXECUTE_COMMIT' WHERE id = $1", [job.id]);
  return job;
}

test('exhausted EXECUTE_COMMIT goes to NEEDS_REVIEW', async () => {
  const job = await toCommit();
  for (let i = 0; i < 3; i++) await runOnce(store, handlers(fail), opts);
  expect((await state(job.id)).state).toBe('NEEDS_REVIEW');
});

test('a handler over the timeout counts as a failed attempt', async () => {
  const job = await store.createJob('CLM-1');
  await runOnce(store, handlers(() => new Promise(() => {})), { ...opts, timeoutMs: 50 });
  expect(await state(job.id)).toMatchObject({ state: 'QUEUED', attempts: 1 });
  const steps = await sqlOn(url, 'SELECT outcome, error FROM job_steps');
  expect(steps.rows[0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('timed out') });
});

test('SimulatedCrash leaves the job leased and unchanged', async () => {
  const job = await store.createJob('CLM-1');
  await expect(runOnce(store, handlers(async () => { throw new SimulatedCrash(); }))).rejects.toThrow(SimulatedCrash);
  expect((await state(job.id)).state).toBe('QUEUED');
  expect(await store.leaseNext(1000)).toBeNull();
});

test('a job at attempt 4 is closed without calling the handler', async () => {
  const job = await store.createJob('CLM-1');
  let calls = 0;
  const crash: StepHandler = async () => { calls++; throw new SimulatedCrash(); };
  for (let i = 0; i < 3; i++) {
    await runOnce(store, handlers(crash)).catch(() => {});
    await expireLeases(url);
  }
  await runOnce(store, handlers(crash));
  expect(calls).toBe(3);
  expect((await state(job.id)).state).toBe('FAILED');
});

test('a lost lease abandons the job quietly', async () => {
  const job = await store.createJob('CLM-1');
  const stolen: StepHandler = async () => {
    await expireLeases(url);
    await store.leaseNext(30_000);
    return { kind: 'next', to: 'QUERY_PORTAL' };
  };
  await expect(runOnce(store, handlers(stolen))).resolves.toBe(true);
  expect((await state(job.id)).state).toBe('QUEUED');
});
