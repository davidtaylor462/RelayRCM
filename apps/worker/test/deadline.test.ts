import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { ModelClient, Viewer } from '../../../packages/adapters/src/index.ts';
import { createStore, type Store } from '../../../packages/orchestrator/src/index.ts';
import { expireLeases, freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import { startWorld, type World } from './harness.ts';

let url: string;
let store: Store;
let world: World;
beforeAll(async () => {
  url = await freshDatabase('relay_deadline_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(async () => { await truncate(url); world = await startWorld(store); });
afterEach(() => world.close());
afterAll(() => store.close());

const get = async (id: string) => (await store.getJob(id))!;
const run = async (claimId = 'CLM-1007', deps = {}) => {
  const { id } = await store.createJob(claimId);
  await world.drive(deps);
  return id;
};
const later = { today: () => '2030-07-01' };
/** The real replay model, with something done around each call. */
const around = (before: (step: string) => void, after: (step: string) => void = () => {}): ModelClient => ({
  mode: 'replay',
  run: async (request) => {
    before(request.step);
    const result = await world.model.run(request);
    after(request.step);
    return result;
  },
});

test('an appeal reaches approval with the deadline and its page', async () => {
  const id = await run();
  expect(await get(id)).toMatchObject({
    state: 'AWAITING_APPROVAL', data: { letter: { deadline: '2030-06-30', screenshotSha256: expect.any(String) } },
  });
  const read = (await store.getTimeline(id)).find((e) => e.type === 'letter_read')!;
  expect(read.data).toMatchObject({ mode: 'replay', deadline: '2030-06-30' });
  expect((read.data as { actions: unknown[] }).actions).toHaveLength(3);
  expect(read.screenshotSha256).toBe((await get(id)).data.letter && ((await get(id)).data.letter as { screenshotSha256: string }).screenshotSha256);
});

test('a deadline on the day itself has not passed', async () => {
  expect((await get(await run('CLM-1007', { today: () => '2030-06-30' }))).state).toBe('AWAITING_APPROVAL');
});

test('a passed deadline goes to review, and no letter is drafted', async () => {
  const calls = vi.spyOn(world.model, 'run');
  const id = await run('CLM-1007', later);
  expect(await get(id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: 'the appeal deadline 2030-06-30 has passed' });
  expect(calls.mock.calls.map(([r]) => r.step)).toEqual(['triage']);
});

test('a claim with no letter goes to review', async () => {
  await world.close();
  world = await startWorld(store, { letters: [] });
  expect(await get(await run())).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('no denial letter') });
});

test('a reading code cannot accept goes to review, with what was done on record', async () => {
  const viewerModel = {
    mode: 'replay' as const,
    readLetter: async () => ({ ok: false as const, reason: 'invalid' as const }),
  };
  const id = await run('CLM-1007', { viewerModel });
  expect((await get(id)).state).toBe('NEEDS_REVIEW');
  expect((await store.getTimeline(id)).some((e) => e.type === 'letter_read')).toBe(true);
});

test.each(['CLM-1006', 'CLM-1010'])('%s, not an appeal, never opens the viewer', async (claimId) => {
  const open = vi.spyOn(world.portal, 'openLetter');
  expect((await get(await run(claimId))).state).toBe('AWAITING_APPROVAL');
  expect(open).not.toHaveBeenCalled();
});

test('a saved deadline is not read again', async () => {
  const open = vi.spyOn(world.portal, 'openLetter');
  let failed = false;
  const model = around((step) => {
    if (step === 'appeal_letter' && !failed) { failed = true; throw new Error('model down'); }
  });
  expect((await get(await run('CLM-1007', { model }))).state).toBe('AWAITING_APPROVAL');
  expect(open).toHaveBeenCalledTimes(1);
});

test('a code asked for while reading pauses, and triage is not repeated', async () => {
  await world.close();
  world = await startWorld(store, { portalMfa: 'code' });
  const steps: string[] = [];
  const model = around((step) => steps.push(step), (step) => {
    if (step === 'triage') world.faults.expireSessions = true;
  });
  const { id } = await store.createJob('CLM-1007');
  const enter = async () => {
    const { challengeId } = (await get(id)).data.mfa as { challengeId: string };
    await store.submitCode(id, challengeId, (await world.codes())[0]!);
    await world.drive({ model });
  };
  await world.drive({ model });
  await enter();
  expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', data: { mfa: { resume: 'ANALYZE_DENIAL' } } });
  await enter();
  expect((await get(id)).state).toBe('AWAITING_APPROVAL');
  expect(steps).toEqual(['triage', 'appeal_letter']);
});

test('a deadline that passes before approval sends nothing', async () => {
  const id = await run();
  await world.approve(id);
  await world.drive(later);
  expect(await get(id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('passed') });
  expect(await store.getSubmission('CLM-1007')).toBeNull();
  expect(await world.history('CLM-1007')).toHaveLength(0);
});

test('a read that fails part way leaves what was done on record, without its message', async () => {
  const viewerModel = {
    mode: 'replay' as const,
    readLetter: async (_claimId: string, viewer: Viewer) => {
      await viewer.perform('screenshot', {});
      throw new TypeError('the line dropped for Nora');
    },
  };
  const id = await run('CLM-1007', { viewerModel });
  expect((await get(id)).state).toBe('FAILED');
  const read = (await store.getTimeline(id)).find((e) => e.type === 'letter_read')!;
  expect(read.data).toMatchObject({ actions: [{ name: 'screenshot' }], problem: 'TypeError' });
  expect(read.screenshotSha256).toEqual(expect.any(String));
  expect(JSON.stringify(read.data)).not.toContain('Nora');
});
