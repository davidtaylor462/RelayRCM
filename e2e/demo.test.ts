// Runs against the compose stack with an empty database: docker compose up -d --build --wait
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createPortalAdapter, type PortalAdapter } from '../packages/adapters/src/portal.ts';
import { createReplayClient } from '../packages/adapters/src/model/replay.ts';
import { createTerminalAdapter } from '../packages/adapters/src/terminal/adapter.ts';
import { loadSeed } from '../apps/mock-payer-portal/src/seed.ts';

let browser: Browser;
let page: Page;
let portal: PortalAdapter;
const shots = process.env.E2E_SHOTS ?? mkdtempSync(join(tmpdir(), 'relay-e2e-'));

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(60_000);
  await page.goto('http://127.0.0.1:3000');
  portal = await createPortalAdapter({
    baseUrl: 'http://127.0.0.1:3001', username: 'biller', password: 'demo-pass',
    totpSecret: 'JBSWY3DPEHPK3PXP', screenshotDir: shots,
    // Reads the portal in either variant: a changed page is located from the recordings.
    model: createReplayClient(fileURLToPath(new URL('../packages/adapters/fixtures/replay', import.meta.url))),
  });
});
afterAll(async () => { await portal?.close(); await browser?.close(); });

async function startJob(claimId: string) {
  await page.getByLabel('Claim').selectOption(claimId);
  await page.getByRole('button', { name: 'Start job' }).click();
  await page.getByRole('heading', { name: claimId }).waitFor();
  await page.getByRole('button', { name: 'Approve and execute' }).waitFor();
}
const history = async (claimId: string) => (await portal.readClaim(claimId)).claim.history;
const current = () => page.locator('[aria-current="step"]').innerText();

test('CLM-1007: start, approve, completed, one appeal in the portal', async () => {
  await startJob('CLM-1007');
  const warned = await page.getByText('Claude located these values').count();
  expect(warned).toBe(process.env.PORTAL_VARIANT === 'chaos' ? 1 : 0);
  await page.screenshot({ path: join(shots, 'approval.png'), fullPage: true });
  expect(await history('CLM-1007')).toHaveLength(0);
  await page.getByRole('button', { name: 'Approve and execute' }).click();
  await expect.poll(current, { timeout: 60_000 }).toBe('Completed');
  await page.screenshot({ path: join(shots, 'completed.png'), fullPage: true });
  expect((await history('CLM-1007')).map((h) => h.actionType)).toEqual(['APPEAL']);
});

test('CLM-1006: reject leaves portal history empty', async () => {
  await startJob('CLM-1006');
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect.poll(current, { timeout: 30_000 }).toBe('Rejected');
  expect(await history('CLM-1006')).toHaveLength(0);
});

test('CLM-1010: approve the write-off, completed, one adjustment on the terminal', async () => {
  const terminal = createTerminalAdapter({
    host: '127.0.0.1', port: 2222, username: 'biller', password: 'demo-pass', insecureHostKey: true,
    // Reading a claim on the standard screens needs no model; the relabelled ones are replayed.
    model: createReplayClient(fileURLToPath(new URL('../packages/adapters/fixtures/replay', import.meta.url))),
  });
  const claim = loadSeed().claims.find((c) => c.claimId === 'CLM-1010')!;
  const adjustments = async () => (await terminal.readRecord(claim, async () => {})).adjustments;

  await startJob('CLM-1010');
  await page.screenshot({ path: join(shots, 'write-off.png'), fullPage: true });
  expect(await adjustments()).toHaveLength(0);
  await page.getByRole('button', { name: 'Approve and execute' }).click();
  await expect.poll(current, { timeout: 60_000 }).toBe('Completed');
  await page.screenshot({ path: join(shots, 'write-off-completed.png'), fullPage: true });
  expect((await adjustments()).map((a) => [a.amountCents, a.reasonCode])).toEqual([[132000, 'CO-29']]);
});
