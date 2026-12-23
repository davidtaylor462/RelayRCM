import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { createPortalAdapter } from '../../../packages/adapters/src/index.ts';
import { createStore, type Store } from '../../../packages/orchestrator/src/index.ts';
import { freshDatabase, sqlOn, truncate } from '../../../packages/orchestrator/test/db.ts';
import type { FaultPoint } from '../src/handlers/index.ts';
import { creds, startWorld, type World } from './harness.ts';

let url: string;
let store: Store;
let world: World;
beforeAll(async () => {
  url = await freshDatabase('relay_mfa_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(async () => { await truncate(url); world = await startWorld(store, { portalMfa: 'code' }); });
afterEach(() => world.close());
afterAll(() => store.close());

const get = async (id: string) => (await store.getJob(id))!;
const challenge = async (id: string) => ((await get(id)).data.mfa as { challengeId: string }).challengeId;
const other = (code: string) => (code === '000000' ? '111111' : '000000');
/** Types a code into a waiting job, the newest emailed one unless given, and lets the worker run. */
async function enter(id: string, code?: string, deps = {}) {
  await store.submitCode(id, await challenge(id), code ?? (await world.codes())[0]!);
  await world.drive(deps);
}
async function start(claimId = 'CLM-1007', deps = {}) {
  const { id } = await store.createJob(claimId);
  await world.drive(deps);
  return id;
}
/** A second worker process's view of the portal: no session, and no sign-in in progress. */
const restarted = () => createPortalAdapter({ baseUrl: world.baseUrl, ...creds, screenshotDir: world.screenshotDir });
/** Ends the portal session at a chosen point of the submission. */
const expireAt = (at: FaultPoint) => ({
  fault: (point: FaultPoint) => { if (point === at) world.faults.expireSessions = true; },
});

test('a job pauses, takes the code and reaches approval', async () => {
  const id = await start();
  expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', reason: 'the portal sent a sign-in code' });
  await enter(id);
  expect((await get(id)).state).toBe('AWAITING_APPROVAL');
});

test('a wrong code keeps the job waiting and says so; the right one then works', async () => {
  const id = await start();
  await enter(id, other((await world.codes())[0]!));
  expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', reason: 'that code was not accepted' });
  await enter(id);
  expect((await get(id)).state).toBe('AWAITING_APPROVAL');
});

test('a session lost before submitting pauses, then submits once', async () => {
  const id = await start();
  await enter(id);
  await world.approve(id);
  world.faults.expireSessions = true;
  await world.drive();
  expect((await get(id)).state).toBe('AWAITING_MFA');
  expect(await store.getSubmission('CLM-1007')).toBeNull();
  await enter(id);
  expect((await get(id)).state).toBe('COMPLETED');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

test('a pause while checking a submission never sends again', async () => {
  const id = await start();
  await enter(id);
  await world.approve(id);
  await world.drive(expireAt('after_submit'));
  expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', data: { mfa: { resume: 'EXECUTE_COMMIT' } } });
  await enter(id);
  expect((await get(id)).state).toBe('COMPLETED');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

test('two jobs share one code', async () => {
  const a = await start('CLM-1006');
  const b = await start('CLM-1007');
  expect(await challenge(b)).toBe(await challenge(a));
  expect(await world.codes()).toHaveLength(1);
  await enter(a);
  expect([(await get(a)).state, (await get(b)).state]).toEqual(['AWAITING_APPROVAL', 'AWAITING_APPROVAL']);
});

test('after a restart a new code is asked for, once, and every waiting job moves to it', async () => {
  const a = await start('CLM-1006');
  const b = await start('CLM-1007');
  const old = await challenge(a);
  const portal = await restarted();
  try {
    await enter(a, undefined, { portal });
    for (const id of [a, b]) {
      expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', reason: expect.stringContaining('restarted') });
    }
    expect(await challenge(a)).not.toBe(old);
    expect(await challenge(b)).toBe(await challenge(a));
    expect(await world.codes()).toHaveLength(2);
    await enter(b, undefined, { portal });
    expect([(await get(a)).state, (await get(b)).state]).toEqual(['AWAITING_APPROVAL', 'AWAITING_APPROVAL']);
  } finally {
    await portal.close();
  }
});

test('three wrong codes end every waiting job in review, with one code sent', async () => {
  const a = await start('CLM-1006');
  const b = await start('CLM-1007');
  const wrong = other((await world.codes())[0]!);
  for (let i = 0; i < 3; i++) await enter(a, wrong);
  for (const id of [a, b]) {
    expect(await get(id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('three times') });
  }
  expect(await world.codes()).toHaveLength(1);
});

test('a browser failure while typing asks for a new code', async () => {
  const id = await start();
  const portal = {
    ...world.portal,
    completeSignIn: async () => { throw new Error('the sign-in code could not be typed into the portal'); },
  };
  await store.submitCode(id, await challenge(id), '123456');
  await world.drive({ portal });
  // The real adapter drops the sign-in when typing fails, so the step it returns to asks for a new one.
  expect((await get(id)).state).toBe('AWAITING_MFA');
  expect((await store.getTimeline(id)).map((e) => (e.data as { to?: string }).to)).toContain('QUERY_PORTAL');
});

test('the code is in no job, approval, audit row or step', async () => {
  const id = await start();
  const code = (await world.codes())[0]!;
  await enter(id, other(code));
  await enter(id, code);
  for (const table of ['jobs', 'audit_logs', 'job_steps', 'approval_requests']) {
    const text = JSON.stringify((await sqlOn(url, `SELECT * FROM ${table}`)).rows);
    expect(text).not.toContain(`"${code}"`);
    expect(text).not.toContain(` ${code}`);
  }
  expect((await sqlOn(url, 'SELECT mfa_code FROM jobs')).rows).toEqual([{ mfa_code: null }]);
});

test('a lost sign-in is not blamed for a later pause', async () => {
  const id = await start();
  // Another sign-in has happened since, so the step the job returns to needs no code.
  const portal = await restarted();
  try {
    const pending = (await portal.readClaim('CLM-1007').catch((e) => e.challengeId)) as string;
    await portal.completeSignIn(pending, (await world.codes())[0]!);
    await enter(id, undefined, { portal });
    await world.approve(id);
    world.faults.expireSessions = true;
    await world.drive({ portal });
    expect(await get(id)).toMatchObject({ state: 'AWAITING_MFA', reason: 'the portal sent a sign-in code' });
  } finally {
    await portal.close();
  }
});

test('a lockout while checking a submission names it, so nobody files it again', async () => {
  const id = await start();
  await enter(id);
  await world.approve(id);
  await world.drive(expireAt('after_submit'));
  const wrong = other((await world.codes())[0]!);
  for (let i = 0; i < 3; i++) await enter(id, wrong);
  const { reference } = (await store.getSubmission('CLM-1007'))!;
  const job = await get(id);
  expect(job.state).toBe('NEEDS_REVIEW');
  expect(job.reason).toContain('three times');
  expect(job.reason).toContain(reference);
  expect(job.reason).toMatch(/check the payer's history/);
});
