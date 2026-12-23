import type { Browser, BrowserContextOptions } from 'playwright';
import { z } from 'zod';
import { saveScreenshot } from './screenshots.ts';

export type ViewerAction =
  | { name: 'screenshot' }
  | { name: 'left_click'; coordinate: [number, number] }
  | { name: 'scroll'; scroll_direction: 'up' | 'down' | 'left' | 'right'; scroll_amount: number; coordinate?: [number, number] };

export interface Viewer {
  /** Checks an action, then does it. A screenshot returns the picture. */
  perform(name: string, input: unknown): Promise<{ ok: true; png?: Buffer } | { ok: false; problem: string }>;
  /** Everything that was asked for, refused or not. */
  readonly log: { name: string; input: unknown; problem?: string }[];
  /** The last thing looked at, saved; null if never looked. */
  lastScreenshot(): Promise<string | null>;
  close(): Promise<void>;
}

const SIZE = { width: 1024, height: 768 };
/** Clicks and scrolls. Looking changes nothing and is not counted. */
const MAX_ACTIONS = 5;

const At = z.tuple([z.number().int().min(0).max(SIZE.width - 1), z.number().int().min(0).max(SIZE.height - 1)]);
// Strict, so that a held modifier key or any other extra is refused rather than ignored.
// An optional field may arrive as null, which asks for nothing.
const unused = z.null().optional();
const INPUTS = {
  screenshot: z.strictObject({}),
  left_click: z.strictObject({ coordinate: At, text: unused }),
  scroll: z.strictObject({
    scroll_direction: z.enum(['up', 'down', 'left', 'right']),
    scroll_amount: z.number().int().min(1).max(10),
    coordinate: At.nullish(),
    text: unused,
  }),
};

/**
 * Opens one page in a browser context that can fetch nothing else, so that whatever is clicked,
 * nothing can be sent or visited. Null when there is no such page.
 */
export async function openViewer(browser: Browser, { url, session, screenshotDir }: {
  url: string; session: BrowserContextOptions['storageState']; screenshotDir: string;
}): Promise<Viewer | null> {
  const context = await browser.newContext({
    storageState: session, viewport: SIZE, deviceScaleFactor: 1, serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', (route) =>
      route.request().method() === 'GET' && route.request().url() === url ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', (socket) => socket.close());
    // WebRTC connects without going through either route, so it is taken away from every frame.
    await context.addInitScript(() => {
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
      }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const response = await page.goto(url);
    if (response?.status() === 404) {
      await context.close();
      return null;
    }
    // A redirect is followed without being routed, so where it ended up is checked.
    if (!response?.ok() || page.url() !== url) throw new Error('the letter viewer did not open');

    const log: Viewer['log'] = [];
    let actions = 0;
    let last: Buffer | null = null;

    return {
      log,
      async perform(name, input) {
        const refuse = (problem: string) => {
          log.push({ name, input, problem });
          return { ok: false as const, problem };
        };
        if (name !== 'screenshot' && name !== 'left_click' && name !== 'scroll') {
          return refuse(`${name} is not allowed here; only screenshot, left_click and scroll are`);
        }
        if (name === 'left_click' && (input as { coordinate?: unknown } | null)?.coordinate == null) {
          return refuse('coordinate is required for left_click');
        }
        const parsed = INPUTS[name].safeParse(input);
        if (!parsed.success) return refuse(`that is not a valid ${name} on a ${SIZE.width}x${SIZE.height} screen`);
        if (name === 'screenshot') {
          last = await page.screenshot();
          log.push({ name, input });
          return { ok: true, png: last };
        }
        if (actions >= MAX_ACTIONS) return refuse(`no more than ${MAX_ACTIONS} actions are allowed`);
        actions += 1;
        if (name === 'left_click') {
          const [x, y] = (parsed.data as z.infer<typeof INPUTS.left_click>).coordinate;
          await page.mouse.click(x, y);
        } else {
          const { scroll_direction, scroll_amount, coordinate } = parsed.data as z.infer<typeof INPUTS.scroll>;
          const [x, y] = coordinate ?? [SIZE.width / 2, SIZE.height / 2];
          const by = scroll_amount * 100;
          const [dx, dy] = { up: [0, -by], down: [0, by], left: [-by, 0], right: [by, 0] }[scroll_direction];
          await page.mouse.move(x, y);
          await page.mouse.wheel(dx!, dy!);
          // The wheel call returns before the page has handled it.
          await page.waitForTimeout(200);
        }
        log.push({ name, input });
        return { ok: true };
      },
      lastScreenshot: async () => (last ? saveScreenshot(last, screenshotDir) : null),
      close: () => context.close(),
    };
  } catch (e) {
    await context.close();
    throw e;
  }
}
