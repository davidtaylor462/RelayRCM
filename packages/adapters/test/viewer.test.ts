import { createSocket } from 'node:dgram';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as OTPAuth from 'otpauth';
import { chromium } from 'playwright';
import { afterEach, expect, test } from 'vitest';
import { buildPortal, loadSeed, type PortalOptions } from '../../../apps/mock-payer-portal/src/index.ts';
import { createPortalAdapter, MfaRequiredError, type PortalAdapter } from '../src/portal.ts';
import type { Viewer } from '../src/viewer.ts';

const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
let app: ReturnType<typeof buildPortal>;
let adapter: PortalAdapter;
let viewer: Viewer | null = null;
let requests: string[];
let baseUrl: string;
afterEach(async () => { await viewer?.close(); viewer = null; await adapter.close(); await app.close(); });

async function start(options: Partial<PortalOptions> = {}, extraScript = '') {
  requests = [];
  app = buildPortal({ seed: loadSeed().claims, ...creds, ...options });
  app.addHook('onRequest', async (req) => { requests.push(`${req.method} ${req.url}`); });
  // Stands in for a letter that carries hostile script.
  app.addHook('onSend', async (req, _reply, body) =>
    req.url.endsWith('/letters') ? String(body).replace('</body>', `<script>${extraScript}</script></body>`) : body);
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  adapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir });
}
const open = async () => (viewer = (await adapter.openLetter('CLM-1007'))!);
const look = async () => {
  const seen = await viewer!.perform('screenshot', {});
  if (!seen.ok) throw new Error(seen.problem);
  return seen.png!;
};
const next = { coordinate: [940, 730] };

/** What page 2 looks like, rendered without the driver. */
async function pageTwo() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1 });
  await page.goto(`${baseUrl}/login`);
  await page.getByLabel('Username').fill(creds.username);
  await page.getByLabel('Password').fill(creds.password);
  await page.getByLabel('Authenticator code').fill(new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(creds.totpSecret) }).generate());
  await Promise.all([page.waitForNavigation(), page.getByRole('button', { name: 'Sign in' }).click()]);
  await page.goto(`${baseUrl}/claims/CLM-1007/letters`);
  await page.mouse.click(940, 730);
  const png = await page.screenshot();
  await browser.close();
  return png;
}

test('look, click Next, look: the second picture is page 2', async () => {
  await start();
  await open();
  const first = await look();
  expect(await viewer!.perform('left_click', next)).toEqual({ ok: true });
  const second = await look();
  expect(second.equals(first)).toBe(false);
  expect(second.equals(await pageTwo())).toBe(true);
  expect(readFileSync(join(screenshotDir, `${await viewer!.lastScreenshot()}.png`)).equals(second)).toBe(true);
});

test('scrolling turns the page too', async () => {
  await start();
  await open();
  const first = await look();
  await viewer!.perform('scroll', { scroll_direction: 'down', scroll_amount: 3 });
  expect((await look()).equals(first)).toBe(false);
});

test('nothing seen yet means no screenshot to show', async () => {
  await start();
  expect(await (await open()).lastScreenshot()).toBeNull();
});

test.each(['type', 'key', 'right_click', 'left_click_drag', 'zoom'])('%s is refused', async (name) => {
  await start();
  const result = await (await open()).perform(name, { text: 'x' });
  expect(result).toMatchObject({ ok: false, problem: expect.stringContaining(name) });
  expect(viewer!.log).toEqual([{ name, input: { text: 'x' }, problem: expect.any(String) }]);
});

test('a sixth action is refused and does nothing; screenshots do not count', async () => {
  await start();
  await open();
  for (let i = 0; i < 4; i++) await viewer!.perform('left_click', { coordinate: [500, 400] });
  await look();
  await look();
  expect(await viewer!.perform('left_click', { coordinate: [500, 400] })).toEqual({ ok: true });
  const before = await look();
  expect(await viewer!.perform('left_click', next)).toMatchObject({ ok: false });
  expect((await look()).equals(before)).toBe(true);
});

test.each([[-1, 10], [1024, 10], [10, 768]])('a click at %i,%i is refused', async (x, y) => {
  await start();
  expect(await (await open()).perform('left_click', { coordinate: [x, y] })).toMatchObject({ ok: false });
});

test('a click held with a modifier key is refused', async () => {
  await start();
  expect(await (await open()).perform('left_click', { ...next, text: 'ctrl' })).toMatchObject({ ok: false });
});

test('nothing but the viewer page can be requested', async () => {
  await start({}, `
    fetch('/claims/CLM-1006').catch(() => {});
    fetch('/claims/CLM-1007/appeals', { method: 'POST' }).catch(() => {});
    new Image().src = '/outbox?leak';
    addEventListener('click', () => { location.href = '/claims/CLM-1007/letters?leak'; });`);
  await open();
  await viewer!.perform('left_click', next);
  await new Promise((r) => setTimeout(r, 300));
  const opened = requests.indexOf('GET /claims/CLM-1007/letters');
  expect(opened).toBeGreaterThan(-1);
  expect(requests.slice(opened + 1)).toEqual([]);
});

test('a claim without a letter gives null', async () => {
  await start();
  expect(await adapter.openLetter('CLM-1006')).toBeNull();
});

test('in code mode it stops at the code', async () => {
  await start({ mfa: 'code' });
  await expect(adapter.openLetter('CLM-1007')).rejects.toThrow(MfaRequiredError);
});

test('script in the letter cannot reach out over WebRTC, directly or through a new frame', async () => {
  let heard = 0;
  const udp = createSocket('udp4').on('message', () => { heard += 1; });
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const tcp = createServer((socket) => { heard += 1; socket.destroy(); });
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  const ice = JSON.stringify([
    { urls: `stun:127.0.0.1:${udp.address().port}` },
    { urls: `turn:127.0.0.1:${(tcp.address() as AddressInfo).port}?transport=tcp`, username: 'leak', credential: 'x' },
  ]);
  try {
    await start({}, `
      const frame = document.body.appendChild(document.createElement('iframe'));
      for (const w of [window, frame.contentWindow]) {
        try {
          const peer = new (w.RTCPeerConnection || w.webkitRTCPeerConnection)({ iceServers: ${ice} });
          peer.createDataChannel('out');
          peer.createOffer().then((offer) => peer.setLocalDescription(offer));
        } catch {}
      }`);
    await open();
    await new Promise((r) => setTimeout(r, 1500));
    expect(heard).toBe(0);
  } finally {
    udp.close();
    tcp.close();
  }
});

test('nulls for unused fields are accepted', async () => {
  await start();
  await open();
  expect(await viewer!.perform('left_click', { ...next, text: null })).toEqual({ ok: true });
  expect(await viewer!.perform('scroll', { scroll_direction: 'up', scroll_amount: 1, coordinate: null, text: null }))
    .toEqual({ ok: true });
});

test('a click without a coordinate says what is missing', async () => {
  await start();
  expect(await (await open()).perform('left_click', {}))
    .toEqual({ ok: false, problem: expect.stringContaining('coordinate is required') });
});
