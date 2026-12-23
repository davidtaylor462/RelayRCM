import { createStore, OpenJobExistsError, type Store } from '@relayrcm/orchestrator';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import { sweep } from '../src/sweep.ts';

let url: string;
let store: Store;
beforeAll(async () => {
  url = await freshDatabase('relay_sweep_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(() => truncate(url));
afterAll(() => store.close());

const claimsWithJobs = async () => (await store.listJobs()).map((j) => j.claimId).sort();

test('claims with no job are queued', async () => {
  expect(await sweep(store, ['CLM-1', 'CLM-2'])).toEqual(['CLM-1', 'CLM-2']);
  expect(await claimsWithJobs()).toEqual(['CLM-1', 'CLM-2']);
});

test('a claim with a finished job is left alone', async () => {
  await store.createJob('CLM-1');
  const job = (await store.leaseNext(30_000))!;
  await store.transition(job, 'FAILED', { reason: 'no' });
  expect(await sweep(store, ['CLM-1', 'CLM-2'])).toEqual(['CLM-2']);
  expect(await claimsWithJobs()).toEqual(['CLM-1', 'CLM-2']);
});

test('running twice queues nothing new', async () => {
  await sweep(store, ['CLM-1', 'CLM-2']);
  expect(await sweep(store, ['CLM-1', 'CLM-2'])).toEqual([]);
  expect(await claimsWithJobs()).toEqual(['CLM-1', 'CLM-2']);
});

test('a job created meanwhile is skipped', async () => {
  const racing: Store = {
    ...store,
    createJob: async (claimId) => {
      if (claimId === 'CLM-1') throw new OpenJobExistsError(claimId);
      return store.createJob(claimId);
    },
  };
  expect(await sweep(racing, ['CLM-1', 'CLM-2'])).toEqual(['CLM-2']);
});
