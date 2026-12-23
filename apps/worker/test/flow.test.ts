import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { createPortalAdapter, NotSentError, type ModelClient } from '../../../packages/adapters/src/index.ts';
import { createStore, type Store } from '../../../packages/orchestrator/src/index.ts';
import { expireLeases, freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import { loadConfig } from '../src/config.ts';
import { creds, startWorld, type World } from './harness.ts';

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
  ['CLM-1008', 'NEEDS_REVIEW'], ['CLM-1009', 'NEEDS_REVIEW'], ['CLM-1010', 'AWAITING_APPROVAL'],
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

const writeOff = { type: 'WRITE_OFF', claimId: 'CLM-1010', amountCents: 132000, reasonCode: 'CO-29' };
async function approvedWriteOff() {
  const job = await run('CLM-1010');
  await world.approve(job.id);
  return job.id;
}

test('an approved write-off posts once and completes', async () => {
  const job = await run('CLM-1010');
  expect((await store.getApproval(job.id))!.payload).toEqual(writeOff);
  await world.approve(job.id);
  await world.drive();
  expect((await store.getJob(job.id))!.state).toBe('COMPLETED');
  expect(world.adjustments('CLM-1010')).toEqual([
    { reference: expect.stringMatching(/^RLY-/), amountCents: 132000, reasonCode: 'CO-29' },
  ]);
  const screens = (await store.getTimeline(job.id)).filter((e) => e.type === 'terminal_screen');
  expect(JSON.stringify(screens)).toContain('ADJUSTMENT POSTED');
  expect(JSON.stringify(screens)).not.toContain('Murphy');
});

test('a rejected write-off posts nothing', async () => {
  const job = await run('CLM-1010');
  const approval = (await store.getApproval(job.id))!;
  await store.decide(approval.id, approval.payloadHash, 'REJECTED');
  await world.drive();
  expect(world.adjustments('CLM-1010')).toEqual([]);
});

test('balance changed after approval goes to review and posts nothing', async () => {
  const id = await approvedWriteOff();
  const terminal = {
    ...world.terminal,
    readRecord: async (...args: Parameters<typeof world.terminal.readRecord>) =>
      ({ ...(await world.terminal.readRecord(...args)), balanceCents: 100 }),
  };
  await world.drive({ terminal });
  expect(await store.getJob(id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('balance') });
  expect(world.adjustments('CLM-1010')).toEqual([]);
});

test('an existing adjustment stops the proposal', async () => {
  await world.close();
  world = await startWorld(store, { adjustments: { 'CLM-1010': [{ reference: 'OLD-1', amountCents: 500, reasonCode: 'CO-45' }] } });
  expect(await run('CLM-1010')).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('adjustment') });
});

test('PR-1 with a WRITE_OFF model answer still makes no model call', async () => {
  const model: ModelClient = { mode: 'replay', run: vi.fn(async () => ({ ok: true as const, output: { recommendation: 'WRITE_OFF', confidence: 1, reason: 'x' } as never, model: 'fake' })) };
  expect((await run('CLM-1008', { model })).state).toBe('NEEDS_REVIEW');
  expect(model.run).not.toHaveBeenCalled();
});

test('the relabelled terminal completes the write-off', async () => {
  await world.close();
  world = await startWorld(store, { variant: 'relabelled' });
  const id = await approvedWriteOff();
  await world.drive();
  expect((await store.getJob(id))!.state).toBe('COMPLETED');
  expect(world.adjustments('CLM-1010')).toHaveLength(1);
  const calls = (await store.getTimeline(id)).filter((e) => e.type === 'model_call');
  expect(JSON.stringify(calls)).toContain('"screen"');
});

test('a screen the model cannot read goes to review, not to a retry loop', async () => {
  await world.close();
  world = await startWorld(store, { variant: 'relabelled' });
  const model: ModelClient = { mode: 'replay', run: async () => ({ ok: false, reason: 'refusal' }) };
  const job = await run('CLM-1010', { model });
  expect(job).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('screen') });
  expect((await store.getTimeline(job.id)).some((e) => e.type === 'retry')).toBe(false);
});

async function postByHand(reference: string) {
  const claim = (await world.portal.readClaim('CLM-1010')).claim;
  const prepared = await world.terminal.prepareAdjustment(claim, { ...writeOff, type: 'WRITE_OFF', amountCents: 2000 }, async () => {});
  await prepared.send(reference);
  await prepared.discard();
}

test('an adjustment posted by hand with a space in it stops the proposal', async () => {
  await postByHand('MANUAL 12');
  expect(await run('CLM-1010')).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('adjustment') });
});

test('an adjustment posted after approval stops the write-off', async () => {
  const id = await approvedWriteOff();
  await postByHand('MANUAL 12');
  await world.drive();
  expect(await store.getJob(id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('adjustment') });
  expect(world.adjustments('CLM-1010')).toHaveLength(1);
});

async function chaos(portalVariant: 'chaos' | 'chaos-buttons' = 'chaos') {
  await world.close();
  world = await startWorld(store, { portalVariant });
}
const repairs = async (id: string) =>
  (await store.getTimeline(id)).filter((e) => e.type === 'model_call' && (e.data as { step: string }).step === 'selectors');

test.each(['CLM-1006', 'CLM-1007', 'CLM-1010'])('%s completes on a chaos portal', async (claimId) => {
  await chaos();
  const job = await run(claimId);
  expect(job.state).toBe('AWAITING_APPROVAL');
  expect(job.data.repaired).toEqual(expect.arrayContaining(['billedAmount', 'history']));
  await world.approve(job.id);
  await world.drive();
  expect((await store.getJob(job.id))!.state).toBe('COMPLETED');
  const submissions = claimId === 'CLM-1010' ? world.adjustments(claimId) : await world.history(claimId);
  expect(submissions).toHaveLength(1);
  expect((await repairs(job.id)).length).toBeGreaterThan(2);
});

test('a repaired amount that disagrees with the clearinghouse goes to review', async () => {
  const portal = {
    ...world.portal,
    readClaim: async (id: string) => {
      const read = await world.portal.readClaim(id);
      return { ...read, repaired: ['billedAmount'], claim: { ...read.claim, billedAmountCents: 1 } };
    },
  };
  const job = await run('CLM-1007', { portal });
  expect(job).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('billed amount') });
});

test('a changed portal that cannot be repaired goes to review, not to a retry loop', async () => {
  await chaos();
  const model: ModelClient = { mode: 'replay', run: async () => ({ ok: false, reason: 'refusal' }) };
  const portal = await createPortalAdapter({ baseUrl: world.baseUrl, ...creds, screenshotDir: world.screenshotDir, model });
  try {
    const job = await run('CLM-1007', { portal });
    expect(job).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('repaired') });
    expect((await store.getTimeline(job.id)).some((e) => e.type === 'retry')).toBe(false);
    expect(await repairs(job.id)).toHaveLength(1);
  } finally {
    await portal.close();
  }
});

test('a renamed button ends in review with nothing recorded or sent', async () => {
  await chaos('chaos-buttons');
  const job = await run('CLM-1007');
  await world.approve(job.id);
  await world.drive();
  expect(await store.getJob(job.id)).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringContaining('Submit appeal') });
  expect(await store.getSubmission('CLM-1007')).toBeNull();
  expect(await world.history('CLM-1007')).toEqual([]);
  expect((await store.getTimeline(job.id)).some((e) => e.type === 'retry')).toBe(false);
});

test.each([[1, 'NEEDS_REVIEW'], [184000, 'AWAITING_APPROVAL']] as const)(
  'with an adjustment on file, a repaired amount of %i cents ends %s', async (billed, state) => {
    await world.close();
    world = await startWorld(store, { adjustments: { 'CLM-1007': [{ reference: 'OLD-1', amountCents: 500, reasonCode: 'CO-45' }] } });
    const portal = {
      ...world.portal,
      readClaim: async (id: string) => {
        const read = await world.portal.readClaim(id);
        return { ...read, repaired: ['billedAmount'], claim: { ...read.claim, billedAmountCents: billed } };
      },
    };
    expect((await run('CLM-1007', { portal })).state).toBe(state);
  });

test('a refused repair while preparing records nothing, so a later job can submit', async () => {
  await chaos();
  const model: ModelClient = {
    mode: 'replay',
    run: async (request) => (request.input as { page?: string }).page === 'appeal_form'
      ? { ok: false, reason: 'refusal' } : world.model.run(request),
  };
  const portal = await createPortalAdapter({ baseUrl: world.baseUrl, ...creds, screenshotDir: world.screenshotDir, model });
  try {
    const first = await run('CLM-1007', { portal });
    await world.approve(first.id);
    await world.drive({ portal });
    expect((await store.getJob(first.id))!.state).toBe('NEEDS_REVIEW');
    expect(await store.getSubmission('CLM-1007')).toBeNull();
  } finally {
    await portal.close();
  }
  const second = await run('CLM-1007');
  await world.approve(second.id);
  await world.drive();
  expect((await store.getJob(second.id))!.state).toBe('COMPLETED');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});
