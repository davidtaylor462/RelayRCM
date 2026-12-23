import { randomUUID } from 'node:crypto';
import { ActionTypeSchema, ClaimSchema, type Claim, type Payload } from '@relayrcm/domain';
import * as OTPAuth from 'otpauth';
import { chromium, type Locator, type Page } from 'playwright';
import type { ModelClient } from './model/client.ts';
import { saveMaskedScreenshot } from './screenshots.ts';
import { checkValue } from './selectors/checks.ts';
import { PortalChangedError, type OnRepair } from './selectors/repair.ts';
import { resolve, type Found, type Need } from './selectors/resolve.ts';
import { NotSentError, type PreparedSubmission } from './submission.ts';
import { openViewer, type Viewer } from './viewer.ts';

export class ClaimNotFoundError extends Error {}
/** The portal emailed a sign-in code. A person has to read it and pass it to completeSignIn. */
export class MfaRequiredError extends Error {
  readonly challengeId: string;
  constructor(challengeId: string) {
    super('the portal sent a sign-in code');
    this.challengeId = challengeId;
  }
}
/** pending: waiting for the code. gone: unknown, expired, or lost with a restart. */
export type SignInStatus = 'pending' | 'signed_in' | 'locked' | 'gone';
export type PortalConfig = {
  baseUrl: string; username: string; password: string; totpSecret: string; screenshotDir: string;
  /** How long to wait before the second login attempt. Defaults to the next TOTP window. */
  totpRetryDelayMs?: () => number;
  /** Locates fields when a page changes. Without it, a changed page is an error. */
  model?: ModelClient;
};
export interface PortalAdapter {
  /** `repaired` names what had to be located by the model. */
  readClaim(claimId: string, onRepair?: OnRepair): Promise<{ claim: Claim; screenshotSha256: string; repaired: string[] }>;
  /** Signs in and fills the form, so that little can fail between recording a submission and sending it. */
  prepareSubmission(payload: Payload, onRepair?: OnRepair): Promise<PreparedSubmission>;
  /** prepareSubmission and send in one call. */
  submit(payload: Payload, reference: string): Promise<void>;
  /** The claim's denial letter in a viewer that can only be looked at, clicked and scrolled. Null if it has none. */
  openLetter(claimId: string): Promise<Viewer | null>;
  signInStatus(challengeId: string): SignInStatus;
  /** Types an emailed code into the sign-in that is being held open. */
  completeSignIn(challengeId: string, code: string): Promise<'signed_in' | 'wrong' | 'locked' | 'gone'>;
  close(): Promise<void>;
}

// Labels and roles only. Self-healing (slice 3) replaces these one by one.
const ui = {
  username: (p: Page) => p.getByLabel('Username'),
  password: (p: Page) => p.getByLabel('Password'),
  code: (p: Page) => p.getByLabel('Authenticator code'),
  signIn: (p: Page) => p.getByRole('button', { name: 'Sign in' }),
  emailedCode: (p: Page) => p.getByLabel('Emailed code'),
  verify: (p: Page) => p.getByRole('button', { name: 'Verify' }),
};
/** A form is known by its button, which is never repaired. */
const FORMS = {
  APPEAL: { page: 'appeal_form', button: 'Submit appeal' },
  CORRECTED_CLAIM: { page: 'correction_form', button: 'Submit corrected claim' },
} as const;
type FormField = { field: string; kind: 'input' | 'textarea'; meaning: string; label: string; value: string };
const REFERENCE = {
  field: 'reference', kind: 'input', meaning: 'the input for our own reference for this submission', label: 'Reference',
} as const;
const CORRECTIONS: Record<string, Omit<FormField, 'value'>> = {
  diagnosisCodes: { field: 'diagnosisInput', kind: 'input', meaning: 'the input for the corrected diagnosis codes', label: 'Diagnosis codes' },
};

/** What is typed, and into which field. */
function formFields(payload: Exclude<Payload, { type: 'WRITE_OFF' }>): FormField[] {
  if (payload.type === 'APPEAL') {
    // A textarea holds bare newlines, so that is what it will read back.
    const value = payload.letter.replace(/\r\n?/g, '\n');
    return [{ field: 'letter', kind: 'textarea', meaning: 'the text of the appeal letter', label: 'Appeal letter', value }];
  }
  return Object.entries(payload.fields).map(([name, value]) => {
    const known = CORRECTIONS[name];
    if (!known) throw new Error(`no portal field for ${name}`);
    return { ...known, value };
  });
}

const list = (text: string) => text.split(',').map((s) => s.trim()).filter(Boolean);

const CLAIM_FIELDS = {
  claimId: 'the claim number', status: 'whether the claim is paid, pending or denied', name: "the patient's name",
  dob: "the patient's birth date", ssn: "the patient's social security number", memberId: "the patient's member ID",
  serviceDate: 'the date of service', procedureCodes: 'the procedure codes', diagnosisCodes: 'the diagnosis codes',
  billedAmount: 'the amount billed for the claim',
};
const EOB_FIELDS = {
  codes: 'the claim adjustment reason codes (CARC)', remarkCodes: 'the remittance remark codes (RARC)',
  remarkText: "the payer's explanation in words",
};
const HISTORY_COLUMNS = {
  historyType: 'the column naming the kind of submission', historyReference: 'the column with the submission reference',
  historySubmittedAt: 'the column with the time it was submitted',
};
const PATIENT_FIELDS = ['name', 'dob', 'ssn', 'memberId'];

const needs = (page: Page, fields: Record<string, string>): Need[] =>
  Object.entries(fields).map(([field, meaning]) =>
    ({ field, meaning, kind: 'value', known: page.locator(`[data-field="${field}"]`) }));

/** Reads each located field. A field found by a repair is checked before it is believed. */
async function values(at: Map<string, Found>, fields: Record<string, string>, repaired: string[], claimId?: string) {
  const out: Record<string, string> = {};
  for (const field of Object.keys(fields)) {
    const found = at.get(field)!;
    out[field] = (await found.locator.innerText()).trim();
    if (!found.repaired) continue;
    checkValue(field, out[field]);
    if (field === 'claimId' && out[field] !== claimId) {
      throw new PortalChangedError('what was found for claimId is not the claim that was asked for');
    }
    repaired.push(field);
  }
  return out;
}

async function readHistory(page: Page, at: Map<string, Found>, repaired: string[]) {
  const columns = Object.keys(HISTORY_COLUMNS).map((field) => at.get(field)!);
  if (columns.every((column) => !column.repaired)) {
    const rows = await page.locator('#history tbody tr').all();
    return Promise.all(rows.map(async (row) => {
      const [actionType, reference, submittedAt] = await row.locator('td').allInnerTexts();
      return { actionType, reference, submittedAt };
    }));
  }
  // An empty history cannot be checked by its contents, so there must be no other table to mistake it for.
  if ((await page.locator('table').count()) !== 1) {
    throw new PortalChangedError('the submission history cannot be told apart from another table');
  }
  // Nor may it be some other list: it has to stand under the history's heading, and show all of its rows.
  const { title, footer } = await columns[0]!.locator.evaluate((th) => {
    const table = th.closest('table')!;
    const before = table.previousElementSibling;
    const heading = before && /^H[1-6]$/.test(before.tagName) ? before.textContent : '';
    return { title: table.caption?.textContent ?? heading ?? '', footer: table.tFoot !== null };
  });
  if (!/history|submission/i.test(title) || footer) {
    throw new PortalChangedError('the submission history cannot be identified with certainty');
  }
  const positions = await Promise.all(columns.map(({ locator }) =>
    locator.evaluate((th) => (th as HTMLTableCellElement).cellIndex)));
  const rows = await page.locator('table tbody tr').all();
  repaired.push('history');
  return Promise.all(rows.map(async (row) => {
    const cells = await row.locator('td').allInnerTexts();
    const [actionType = '', reference, submittedAt = ''] = positions.map((i) => cells[i]?.trim());
    if (!ActionTypeSchema.safeParse(actionType).success || reference === undefined || !/^\d{4}-\d{2}-\d{2}T/.test(submittedAt)) {
      throw new PortalChangedError('the columns found for the submission history do not hold one');
    }
    return { actionType, reference, submittedAt };
  }));
}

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

  /** The sign-in waiting for its code, held open on a page of its own. */
  let pending: { id: string; page: Page } | null = null;
  const ended = new Map<string, 'signed_in' | 'locked'>();
  let signingIn: Promise<void> | null = null;

  async function login(page: Page): Promise<'signed_in' | 'code_sent'> {
    for (let attempt = 1; ; attempt++) {
      await page.goto('/login');
      await ui.username(page).fill(cfg.username);
      await ui.password(page).fill(cfg.password);
      // A portal that emails codes asks for none here.
      if ((await ui.code(page).count()) > 0) await ui.code(page).fill(totp.generate());
      await Promise.all([page.waitForNavigation(), ui.signIn(page).click()]);
      if (new URL(page.url()).pathname === '/verify') return 'code_sent';
      if (!onLoginPage(page)) return 'signed_in';
      if (attempt === 2) throw new Error('portal sign in failed twice');
      await new Promise((r) => setTimeout(r, retryDelay()));
    }
  }

  /** One sign-in at a time, so that one code is sent however many calls need the session. */
  function signIn(): Promise<void> {
    signingIn ??= (async () => {
      if (pending) throw new MfaRequiredError(pending.id);
      const page = await context.newPage();
      try {
        if ((await login(page)) === 'code_sent') {
          pending = { id: randomUUID(), page };
          throw new MfaRequiredError(pending.id);
        }
      } finally {
        if (pending?.page !== page) await page.close();
      }
    })().finally(() => { signingIn = null; });
    return signingIn;
  }

  async function endChallenge() {
    const page = pending?.page;
    pending = null;
    await page?.close().catch(() => {});
  }

  async function completeSignIn(challengeId: string, code: string) {
    if (pending?.id !== challengeId) return ended.get(challengeId) ?? 'gone';
    const { page } = pending;
    let status: number | undefined;
    let after: URL;
    try {
      await ui.emailedCode(page).fill(code);
      const [response] = await Promise.all([page.waitForNavigation(), ui.verify(page).click()]);
      status = response?.status();
      after = new URL(page.url());
      const refused = after.pathname === '/verify' && status === 401;
      if (!refused && !response?.ok()) throw new Error('unexpected answer');
    } catch {
      // The browser's own message would quote what was typed, so none of it is passed on.
      await endChallenge();
      throw new Error('the sign-in code could not be typed into the portal');
    }
    if (status === 401) return 'wrong';
    const outcome = after.pathname !== '/login' ? 'signed_in' : after.searchParams.has('locked') ? 'locked' : null;
    if (outcome) ended.set(challengeId, outcome);
    await endChallenge();
    return outcome ?? 'gone';
  }

  async function visit(page: Page, path: string) {
    if (pending) throw new MfaRequiredError(pending.id);
    let response = await page.goto(path);
    if (onLoginPage(page)) {
      await signIn();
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

  async function prepareSubmission(payload: Payload, onRepair: OnRepair = () => {}): Promise<PreparedSubmission> {
    if (payload.type === 'WRITE_OFF') throw new Error('write-offs are posted on the terminal, not the portal');
    const wanted = formFields(payload);
    const page = await context.newPage();
    try {
      await openClaim(page, payload.claimId);
      const { page: formName, button } = FORMS[payload.type];
      const submitButton = page.getByRole('button', { name: button, exact: true });
      const form = page.locator('form', { has: submitButton });
      if ((await form.count()) !== 1) throw new PortalChangedError(`the "${button}" button is not on the page`);

      const at = await resolve(form, formName, [...wanted, REFERENCE].map(({ field, kind, meaning, label }) =>
        ({ field, kind, meaning, known: form.getByLabel(label, { exact: true }) })), cfg.model, onRepair);

      const referenceInput = at.get('reference')!.locator;
      for (const { field, value } of wanted) await at.get(field)!.locator.fill(value);

      /** What the click sends is what the form holds, not what was meant to be typed. */
      async function readBack(expected: [Locator, string][]) {
        for (const [input, value] of expected) {
          if ((await input.inputValue()) !== value) throw new NotSentError('the form does not hold what was typed');
        }
      }
      const filled = wanted.map(({ field, value }): [Locator, string] => [at.get(field)!.locator, value]);
      // Fail here, before anything is recorded, if the form is not as expected.
      await readBack(filled);

      return {
        async send(value) {
          let post: Awaited<ReturnType<typeof sendOnce>> | undefined;
          try {
            await referenceInput.fill(value);
            await readBack([...filled, [referenceInput, value]]);
            post = await sendOnce(page);
            const [response] = await Promise.all([page.waitForNavigation(), submitButton.click()]);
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
    readClaim: (claimId, onRepair = () => {}) =>
      withPage(async (page) => {
        await openClaim(page, claimId);
        const repaired: string[] = [];
        const headers = page.locator('#history thead th');
        const onClaimPage = await resolve(page, 'claim', [
          ...needs(page, CLAIM_FIELDS),
          ...Object.entries(HISTORY_COLUMNS).map(([field, meaning], i): Need =>
            ({ field, meaning, kind: 'column', known: headers.nth(i) })),
        ], cfg.model, onRepair);
        const read = await values(onClaimPage, CLAIM_FIELDS, repaired, claimId);
        if ((repaired.includes('dob') || repaired.includes('serviceDate')) && !(read.dob! < read.serviceDate!)) {
          throw new PortalChangedError('the birth date found is not before the date of service');
        }
        // Taken once the patient fields are known, so that they can be blacked out.
        const screenshotSha256 = await saveMaskedScreenshot(
          page, cfg.screenshotDir, PATIENT_FIELDS.map((field) => onClaimPage.get(field)!.locator));
        const history = await readHistory(page, onClaimPage, repaired);
        const claim = {
          claimId: read.claimId,
          status: read.status,
          patient: { name: read.name, dob: read.dob, ssn: read.ssn, memberId: read.memberId },
          serviceDate: read.serviceDate,
          procedureCodes: list(read.procedureCodes!),
          diagnosisCodes: list(read.diagnosisCodes!),
          billedAmountCents: Math.round(Number(read.billedAmount!.replace(/[$,]/g, '')) * 100),
          denial: null as unknown,
          history,
        };
        if (claim.status === 'DENIED') {
          const eob = await visit(page, `/claims/${encodeURIComponent(claimId)}/eob`);
          if (!eob?.ok()) throw new Error(`portal returned ${eob?.status()} for the EOB of ${claimId}`);
          const found = await resolve(page, 'eob', needs(page, EOB_FIELDS), cfg.model, onRepair);
          const denial = await values(found, EOB_FIELDS, repaired);
          claim.denial = {
            codes: list(denial.codes!),
            remarkCodes: list(denial.remarkCodes!),
            remarkText: denial.remarkText,
          };
        }
        return { claim: ClaimSchema.parse(claim), screenshotSha256, repaired };
      }),

    prepareSubmission,
    async openLetter(claimId) {
      // Signs in the usual way. The letter itself is only ever rendered in the locked-down context.
      await withPage((page) => openClaim(page, claimId));
      const url = new URL(`/claims/${encodeURIComponent(claimId)}/letters`, cfg.baseUrl).href;
      return openViewer(browser, { url, session: await context.storageState(), screenshotDir: cfg.screenshotDir });
    },
    completeSignIn,
    signInStatus: (challengeId) => (pending?.id === challengeId ? 'pending' : ended.get(challengeId) ?? 'gone'),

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
