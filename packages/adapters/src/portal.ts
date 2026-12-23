import { ClaimSchema, type Claim, type Payload } from '@relayrcm/domain';
import * as OTPAuth from 'otpauth';
import { chromium, type Page } from 'playwright';
import { saveMaskedScreenshot } from './screenshots.ts';

export class ClaimNotFoundError extends Error {}
/** The payer certainly did not get the submission. */
export class NotSentError extends Error {}

export interface PreparedSubmission {
  /**
   * Sends once. Never repeats it: NotSentError means nothing reached the payer,
   * any other error means the outcome is unknown.
   */
  send(reference: string): Promise<void>;
  discard(): Promise<void>;
}

export type PortalConfig = {
  baseUrl: string; username: string; password: string; totpSecret: string; screenshotDir: string;
  /** How long to wait before the second login attempt. Defaults to the next TOTP window. */
  totpRetryDelayMs?: () => number;
};
export interface PortalAdapter {
  readClaim(claimId: string): Promise<{ claim: Claim; screenshotSha256: string }>;
  /** Signs in and fills the form, so that little can fail between recording a submission and sending it. */
  prepareSubmission(payload: Payload): Promise<PreparedSubmission>;
  /** prepareSubmission and send in one call. */
  submit(payload: Payload, reference: string): Promise<void>;
  close(): Promise<void>;
}

// Labels and roles only. Self-healing (slice 3) replaces these one by one.
const ui = {
  username: (p: Page) => p.getByLabel('Username'),
  password: (p: Page) => p.getByLabel('Password'),
  code: (p: Page) => p.getByLabel('Authenticator code'),
  signIn: (p: Page) => p.getByRole('button', { name: 'Sign in' }),
  letter: (p: Page) => p.getByLabel('Appeal letter'),
  appealForm: (p: Page) => p.locator('form', { has: p.getByRole('button', { name: 'Submit appeal' }) }),
  correctionForm: (p: Page) => p.locator('form', { has: p.getByRole('button', { name: 'Submit corrected claim' }) }),
};
const CORRECTION_LABELS: Record<string, string> = { diagnosisCodes: 'Diagnosis codes' };

const list = (text: string) => text.split(',').map((s) => s.trim()).filter(Boolean);
const field = async (page: Page, name: string) => (await page.locator(`[data-field="${name}"]`).innerText()).trim();

export async function createPortalAdapter(cfg: PortalConfig): Promise<PortalAdapter> {
  const browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: cfg.baseUrl });
  context.setDefaultTimeout(15_000);
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(cfg.totpSecret) });
  const retryDelay = cfg.totpRetryDelayMs ?? (() => 30_000 - (Date.now() % 30_000) + 500);

  async function withPage<T>(work: (page: Page) => Promise<T>): Promise<T> {
    const page = await context.newPage();
    try {
      return await work(page);
    } finally {
      await page.close();
    }
  }

  /**
   * Chromium silently resends a POST when a kept-alive connection drops before any reply,
   * which would file a claim twice. So the POST is taken out of the browser and sent here,
   * where nothing retries it, and any further POST from this page is blocked.
   */
  async function sendOnce(page: Page) {
    let sent = false;
    let answeredBy: string | undefined;
    await page.route('**/*', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (sent) return route.abort();
      sent = true;
      try {
        const response = await route.fetch({ maxRetries: 0, timeout: 15_000 });
        // route.fetch follows redirects, so the page URL would not show a bounce to sign in.
        answeredBy = new URL(response.url()).pathname;
        await route.fulfill({ response });
      } catch {
        await route.abort('failed');
      }
    });
    return { wasSent: () => sent, turnedAway: () => answeredBy === '/login' };
  }

  const onLoginPage = (page: Page) => new URL(page.url()).pathname === '/login';

  async function login(page: Page) {
    for (let attempt = 1; ; attempt++) {
      await page.goto('/login');
      await ui.username(page).fill(cfg.username);
      await ui.password(page).fill(cfg.password);
      await ui.code(page).fill(totp.generate());
      await Promise.all([page.waitForNavigation(), ui.signIn(page).click()]);
      if (!onLoginPage(page)) return;
      if (attempt === 2) throw new Error('portal sign in failed twice');
      await new Promise((r) => setTimeout(r, retryDelay()));
    }
  }

  async function visit(page: Page, path: string) {
    let response = await page.goto(path);
    if (onLoginPage(page)) {
      await login(page);
      response = await page.goto(path);
    }
    return response;
  }

  async function openClaim(page: Page, claimId: string) {
    const path = `/claims/${encodeURIComponent(claimId)}`;
    const response = await visit(page, path);
    if (response?.status() === 404) throw new ClaimNotFoundError(claimId);
    if (!response?.ok()) throw new Error(`portal returned ${response?.status()} for ${path}`);
  }

  async function prepareSubmission(payload: Payload): Promise<PreparedSubmission> {
    const page = await context.newPage();
    try {
      await openClaim(page, payload.claimId);
      const form = payload.type === 'APPEAL' ? ui.appealForm(page) : ui.correctionForm(page);
      if (payload.type === 'APPEAL') {
        await ui.letter(page).fill(payload.letter);
      } else {
        for (const [name, value] of Object.entries(payload.fields)) {
          const label = CORRECTION_LABELS[name];
          if (!label) throw new Error(`no portal field for ${name}`);
          await form.getByLabel(label).fill(value);
        }
      }
      // Fail here, before anything is recorded, if the form is not as expected.
      await form.getByLabel('Reference').waitFor();
      await form.getByRole('button').waitFor();

      return {
        async send(reference) {
          let post: Awaited<ReturnType<typeof sendOnce>> | undefined;
          try {
            await form.getByLabel('Reference').fill(reference);
            post = await sendOnce(page);
            const [response] = await Promise.all([page.waitForNavigation(), form.getByRole('button').click()]);
            if (post.turnedAway()) throw new NotSentError('the portal asked to sign in');
            if (!response?.ok()) throw new Error('submission was not confirmed by the portal');
          } catch (e) {
            if (e instanceof NotSentError || post?.wasSent()) throw e;
            throw new NotSentError(`the form could not be sent: ${e instanceof Error ? e.message : e}`);
          }
        },
        discard: () => page.close(),
      };
    } catch (e) {
      await page.close();
      throw e;
    }
  }

  return {
    readClaim: (claimId) =>
      withPage(async (page) => {
        await openClaim(page, claimId);
        const screenshotSha256 = await saveMaskedScreenshot(page, cfg.screenshotDir);
        const history = [];
        for (const row of await page.locator('#history tbody tr').all()) {
          const [actionType, reference, submittedAt] = await row.locator('td').allInnerTexts();
          history.push({ actionType, reference, submittedAt });
        }
        const claim = {
          claimId: await field(page, 'claimId'),
          status: await field(page, 'status'),
          patient: {
            name: await field(page, 'name'), dob: await field(page, 'dob'),
            ssn: await field(page, 'ssn'), memberId: await field(page, 'memberId'),
          },
          serviceDate: await field(page, 'serviceDate'),
          procedureCodes: list(await field(page, 'procedureCodes')),
          diagnosisCodes: list(await field(page, 'diagnosisCodes')),
          billedAmountCents: Math.round(Number((await field(page, 'billedAmount')).replace(/[$,]/g, '')) * 100),
          denial: null as unknown,
          history,
        };
        if (claim.status === 'DENIED') {
          const eob = await visit(page, `/claims/${encodeURIComponent(claimId)}/eob`);
          if (!eob?.ok()) throw new Error(`portal returned ${eob?.status()} for the EOB of ${claimId}`);
          claim.denial = {
            codes: list(await field(page, 'codes')),
            remarkCodes: list(await field(page, 'remarkCodes')),
            remarkText: await field(page, 'remarkText'),
          };
        }
        return { claim: ClaimSchema.parse(claim), screenshotSha256 };
      }),

    prepareSubmission,

    async submit(payload, reference) {
      const prepared = await prepareSubmission(payload);
      try {
        await prepared.send(reference);
      } finally {
        await prepared.discard();
      }
    },

    close: () => browser.close(),
  };
}
