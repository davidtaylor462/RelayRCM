// Runs against the compose stack with an empty database: docker compose up -d --build --wait
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createPortalAdapter, type PortalAdapter } from '../packages/adapters/src/portal.ts';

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
