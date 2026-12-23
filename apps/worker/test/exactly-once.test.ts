import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { createStore, SimulatedCrash, type Store } from '../../../packages/orchestrator/src/index.ts';
import { expireLeases, freshDatabase, truncate } from '../../../packages/orchestrator/test/db.ts';
import type { FaultPoint } from '../src/handlers/index.ts';
import { creds, startWorld, type World } from './harness.ts';

let url: string;
let store: Store;
let world: World;
beforeAll(async () => {
  url = await freshDatabase('relay_once_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(async () => { await truncate(url); world = await startWorld(store); });
afterEach(() => world.close());
afterAll(() => store.close());

async function approvedJob(claimId = 'CLM-1007') {
  const { id } = await store.createJob(claimId);
  await world.drive();
  await world.approve(id);
  return id;
}
const state = async (id: string) => (await store.getJob(id))!.state;

test.each([
  ['before_record', 'COMPLETED', 1],
  ['after_record', 'NEEDS_REVIEW', 0],
  ['after_submit', 'COMPLETED', 1],
  ['after_confirm', 'COMPLETED', 1],
] as const)('crash %s ends %s with %i submissions', async (point, end, count) => {
  const id = await approvedJob();
  const fault = (p: FaultPoint) => { if (p === point) throw new SimulatedCrash(); };
  await expect(world.drive({ fault })).rejects.toThrow(SimulatedCrash);
  await expireLeases(url);
  await world.drive();
  expect(await state(id)).toBe(end);
  expect(await world.history('CLM-1007')).toHaveLength(count);
});

test('dropped submit response is confirmed, not resent', async () => {
  const id = await approvedJob();
  world.faults.dropSubmitResponse = true;
  await world.drive();
  expect(await state(id)).toBe('COMPLETED');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

test('a second job after completion submits nothing', async () => {
  await approvedJob();
  await world.drive();
  const { id } = await store.createJob('CLM-1007');
  await world.drive();
  await world.approve(id);
  await world.drive();
  expect(await state(id)).toBe('NEEDS_REVIEW');
  expect(await world.history('CLM-1007')).toHaveLength(1);
});

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const worker = (env: Record<string, string>) =>
  spawn(process.execPath, ['--import', 'tsx', main], {
    env: {
      ...process.env, DATABASE_URL: url, PORTAL_URL: world.baseUrl, PORTAL_USERNAME: creds.username,
      PORTAL_PASSWORD: creds.password, PORTAL_TOTP_SECRET: creds.totpSecret,
      SCREENSHOT_DIR: world.screenshotDir, MODEL_MODE: 'replay',
      TERMINAL_HOST: '127.0.0.1', TERMINAL_PORT: String(world.terminalPort), TERMINAL_USERNAME: creds.username,
      TERMINAL_PASSWORD: creds.password, TERMINAL_HOST_FINGERPRINT: world.terminalFingerprint, ...env,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
const exited = (child: ReturnType<typeof worker>) =>
  new Promise<NodeJS.Signals | number | null>((resolve) => child.on('exit', (code, signal) => resolve(signal ?? code)));

test('a real SIGKILL at after_submit still yields one submission', async () => {
  const id = await approvedJob();
  expect(await exited(worker({ CRASH_AT: 'after_submit' }))).toBe('SIGKILL');
  expect(await state(id)).toBe('EXECUTE_COMMIT');
  await expireLeases(url);
  const second = worker({});
  const done = exited(second);
  try {
    await expect.poll(() => state(id), { timeout: 30_000 }).toBe('COMPLETED');
  } finally {
    second.kill('SIGTERM');
  }
  expect(await done).toBe(0);
  expect(await world.history('CLM-1007')).toHaveLength(1);
}, 60_000);

test.each([
  ['before_record', 'COMPLETED', 1],
  ['after_record', 'NEEDS_REVIEW', 0],
  ['after_submit', 'COMPLETED', 1],
  ['after_confirm', 'COMPLETED', 1],
] as const)('write-off: crash %s ends %s with %i adjustments', async (point, end, count) => {
  const id = await approvedJob('CLM-1010');
  const fault = (p: FaultPoint) => { if (p === point) throw new SimulatedCrash(); };
  await expect(world.drive({ fault })).rejects.toThrow(SimulatedCrash);
  await expireLeases(url);
  await world.drive();
  expect(await state(id)).toBe(end);
  expect(world.adjustments('CLM-1010')).toHaveLength(count);
});

test('dropped after F10 is confirmed, not reposted', async () => {
  const id = await approvedJob('CLM-1010');
  world.terminalFaults.dropAfterCommit = true;
  await world.drive();
  expect(await state(id)).toBe('COMPLETED');
  expect(world.adjustments('CLM-1010')).toHaveLength(1);
});

test.each([
  ['after_record', 'NEEDS_REVIEW', 0],
  ['after_submit', 'COMPLETED', 1],
] as const)('chaos portal: crash %s ends %s with %i submissions', async (point, end, count) => {
  await world.close();
  world = await startWorld(store, { portalVariant: 'chaos' });
  const id = await approvedJob();
  const fault = (p: FaultPoint) => { if (p === point) throw new SimulatedCrash(); };
  await expect(world.drive({ fault })).rejects.toThrow(SimulatedCrash);
  await expireLeases(url);
  await world.drive();
  expect(await state(id)).toBe(end);
  expect(await world.history('CLM-1007')).toHaveLength(count);
});
