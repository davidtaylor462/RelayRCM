import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { NotSentError, type ModelClient } from '../../../packages/adapters/src/index.ts';
import { createStore, type Store } from '../../../packages/orchestrator/src/index.ts';
import { expireLeases, freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import { loadConfig } from '../src/config.ts';
import { startWorld, type World } from './harness.ts';

let url: string;
let store: Store;
let world: World;
beforeAll(async () => {
  url = await freshDatabase('relay_flow_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(async () => { await truncate(url); world = await startWorld(store); });
afterEach(() => world.close());
afterAll(() => store.close());

const run = async (claimId: string, deps = {}) => {
  const { id } = await store.createJob(claimId);
  await world.drive(deps);
  return (await store.getJob(id))!;
};

test.each([
  ['CLM-1001', 'COMPLETED'], ['CLM-1002', 'COMPLETED'], ['CLM-1003', 'COMPLETED'],
  ['CLM-1004', 'COMPLETED'], ['CLM-1005', 'COMPLETED'],
  ['CLM-1006', 'AWAITING_APPROVAL'], ['CLM-1007', 'AWAITING_APPROVAL'],
  ['CLM-1008', 'NEEDS_REVIEW'], ['CLM-1009', 'NEEDS_REVIEW'], ['CLM-1010', 'NEEDS_REVIEW'],
])('%s ends as %s', async (claimId, state) => {
  expect((await run(claimId)).state).toBe(state);
});

test('PR-1 makes no model call', async () => {
  const model: ModelClient = { mode: 'replay', run: vi.fn() };
  expect((await run('CLM-1008', { model })).reason).toMatch(/patient responsibility/i);
  expect(model.run).not.toHaveBeenCalled();
});

const answering = (output: unknown): ModelClient =>
  ({ mode: 'replay', run: async () => ({ ok: true, output: output as never, model: 'fake' }) });

test('confidence 0.69 goes to NEEDS_REVIEW', async () => {
  const model = answering({ recommendation: 'RESUBMIT_CORRECTED', confidence: 0.69, reason: 'unsure' });
  expect(await run('CLM-1006', { model })).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('0.69') });
});

test('a refusal goes to NEEDS_REVIEW', async () => {
  const model: ModelClient = { mode: 'replay', run: async () => ({ ok: false, reason: 'refusal' }) };
  expect((await run('CLM-1006', { model })).state).toBe('NEEDS_REVIEW');
});

test('the approval carries the filled letter, and the audit log holds only redacted input', async () => {
  const job = await run('CLM-1007');
  const approval = (await store.getApproval(job.id))!;
  const patient = (await world.portal.readClaim('CLM-1007')).claim.patient;
  expect(approval.payload).toMatchObject({ type: 'APPEAL', letter: expect.stringContaining(patient.name) });
  const timeline = await store.getTimeline(job.id);
  const sent = JSON.stringify(timeline.filter((e) => e.type === 'model_call'));
  for (const secret of [patient.name, patient.dob, patient.ssn, patient.memberId]) expect(sent).not.toContain(secret);
  expect(timeline.some((e) => e.screenshotSha256)).toBe(true);
});

test('a saved draft is reused, not requested again', async () => {
  const { id } = await store.createJob('CLM-1007');
  const calls = vi.spyOn(world.model, 'run');
  const blip = vi.spyOn(store, 'requestApproval').mockRejectedValueOnce(new Error('database blip'));
  await expect(world.drive()).rejects.toThrow('database blip');
  blip.mockRestore();
  await expireLeases(url);
  await world.drive();
  expect((await store.getJob(id))!.state).toBe('AWAITING_APPROVAL');
  expect(calls.mock.calls.filter(([r]) => r.step === 'appeal_letter')).toHaveLength(1);
});

test('claim changed after approval goes to NEEDS_REVIEW and submits nothing', async () => {
  const job = await run('CLM-1006');
  await world.approve(job.id);
  const portal = {
    ...world.portal,
    readClaim: async (id: string) => {
      const read = await world.portal.readClaim(id);
      return { ...read, claim: { ...read.claim, billedAmountCents: 1 } };
    },
  };
  await world.drive({ portal });
  expect((await store.getJob(job.id))!.state).toBe('NEEDS_REVIEW');
  expect(await world.history('CLM-1006')).toHaveLength(0);
});

test('an action already in the payer history is not repeated', async () => {
  const job = await run('CLM-1007');
  await world.approve(job.id);
  await world.portal.submit({ type: 'APPEAL', claimId: 'CLM-1007', letter: 'by hand' }, 'MANUAL-1');
  await world.drive();
  expect((await store.getJob(job.id))!.state).toBe('NEEDS_REVIEW');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

test('rejection leaves the portal history empty', async () => {
  const job = await run('CLM-1007');
  const approval = (await store.getApproval(job.id))!;
  await store.decide(approval.id, approval.payloadHash, 'REJECTED');
  await world.drive();
  expect(await world.history('CLM-1007')).toHaveLength(0);
});

test('unknown claim id ends FAILED after one attempt', async () => {
  const job = await run('CLM-9999');
  expect(job).toMatchObject({ state: 'FAILED', reason: expect.stringContaining('not found') });
  expect((await store.getTimeline(job.id)).some((e) => e.type === 'retry')).toBe(false);
});

test('model mode follows the key unless MODEL_MODE says otherwise', () => {
  const base = { DATABASE_URL: 'postgres://x', PORTAL_URL: 'http://x' };
  expect(loadConfig(base).modelMode).toBe('replay');
  expect(loadConfig({ ...base, ANTHROPIC_API_KEY: '' }).modelMode).toBe('replay');
  expect(loadConfig({ ...base, ANTHROPIC_API_KEY: 'k' }).modelMode).toBe('live');
  expect(loadConfig({ ...base, ANTHROPIC_API_KEY: 'k', MODEL_MODE: 'replay' }).modelMode).toBe('replay');
  expect(loadConfig({ ...base, MODEL_MODE: '' }).modelMode).toBe('replay');
});

test('a portal outage while preparing is retried and leaves no submission behind', async () => {
  const job = await run('CLM-1007');
  await world.approve(job.id);
  const down = vi.spyOn(world.portal, 'prepareSubmission').mockRejectedValueOnce(new Error('portal down'));
  await world.drive();
  down.mockRestore();
  expect((await store.getJob(job.id))!.state).toBe('COMPLETED');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

test('a send the portal turned away says nothing was sent', async () => {
  const job = await run('CLM-1007');
  await world.approve(job.id);
  const prepare = world.portal.prepareSubmission;
  const portal = {
    ...world.portal,
    prepareSubmission: async (...args: Parameters<typeof prepare>) => {
      const prepared = await prepare(...args);
      return { ...prepared, send: async () => { throw new NotSentError('the portal asked to sign in'); } };
    },
  };
  await world.drive({ portal });
  expect(await store.getJob(job.id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('was not sent') });
});
