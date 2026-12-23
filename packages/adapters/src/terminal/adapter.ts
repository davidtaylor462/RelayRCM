import { TerminalRecordSchema, type Claim, type Payload, type TerminalRecord } from '@relayrcm/domain';
import type { ModelClient } from '../model/client.ts';
import { scrub } from '../redact.ts';
import { NotSentError, type PreparedSubmission } from '../submission.ts';
import { goTo, signOn, UnknownScreenError, type Goal, type ModelCall } from './navigate.ts';
import { isComplete, openSession, type SessionConfig, type TerminalSession } from './session.ts';

export { TerminalClaimNotFoundError, UnknownScreenError } from './navigate.ts';

export type OnScreen = (text: string, modelCall?: ModelCall) => Promise<void>;
export type WriteOff = Extract<Payload, { type: 'WRITE_OFF' }>;
export interface TerminalAdapter {
  readRecord(claim: Claim, onScreen: OnScreen): Promise<TerminalRecord>;
  prepareAdjustment(claim: Claim, payload: WriteOff, onScreen: OnScreen): Promise<PreparedSubmission>;
}

const MONEY = /^-?\d+\.\d{2}$/;
const cents = (text: string) => Math.round(Number(text) * 100);
const fieldValue = (screen: string[], label: string) =>
  screen.map((row) => row.match(new RegExp(`^\\s*${label}\\s*: ?(.*)$`))).find(Boolean)?.[1]?.trim();

/** Reads every row of the detail screen or fails: a row skipped could be an adjustment already made. */
function parseDetail(screen: string[], claimId: string): TerminalRecord {
  const unreadable = (what: string) => new UnknownScreenError(`cannot read the ${what} on the claim detail screen`);
  if (fieldValue(screen, 'CLAIM ID') !== claimId) throw new Error(`terminal shows a different claim than ${claimId}`);
  const balance = fieldValue(screen, 'BALANCE') ?? '';
  if (!MONEY.test(balance)) throw unreadable('balance');
  const header = screen.findIndex((row) => row.trim().startsWith('REFERENCE'));
  if (header < 0) throw unreadable('adjustment list');
  // By column, because a reference or a reason typed by hand may hold spaces.
  const adjustments = screen.slice(header + 1, 23).filter((row) => row !== '').map((row) => {
    const match = row.match(/^  (.{44}) (.{12})  (\S.*)$/);
    const amount = match?.[2]!.trim() ?? '';
    if (!match || !MONEY.test(amount)) throw unreadable('adjustment list');
    return { reference: match[1]!.trim(), amountCents: cents(amount), reasonCode: match[3]!.trim() };
  });
  return TerminalRecordSchema.parse({ claimId, balanceCents: cents(balance), adjustments });
}

/** Waits until the form shows exactly these values: the echo of typing can be slow to arrive. */
async function formShows(session: TerminalSession, fields: Record<string, string>) {
  const wrong = (screen: string[]) =>
    Object.entries(fields).find(([label, expected]) => fieldValue(screen, label) !== expected);
  try {
    await session.waitFor((screen) => isComplete(screen) && !wrong(screen));
  } catch (e) {
    const [label, expected] = wrong(session.screen()) ?? [];
    if (!label) throw e;
    throw new NotSentError(`the form shows ${label} "${fieldValue(session.screen(), label)}", not "${expected}"`);
  }
}

/** One SSH session per operation. */
export function createTerminalAdapter(cfg: SessionConfig & { model: ModelClient }): TerminalAdapter {
  const snapshot = (claim: Claim, screen: string[]) => scrub(screen.join('\n').trimEnd(), claim.patient);

  async function openAt(goal: Goal, claim: Claim, onScreen: OnScreen): Promise<TerminalSession> {
    const session = await openSession(cfg);
    try {
      await signOn(session, cfg.username, cfg.password);
      const screen = await goTo(session, goal, {
        claimId: claim.claimId, patient: claim.patient, model: cfg.model,
        onModelCall: (call) => onScreen(call.input.screen.join('\n'), call),
      });
      await onScreen(snapshot(claim, screen));
      return session;
    } catch (e) {
      session.close();
      throw e;
    }
  }

  return {
    async readRecord(claim, onScreen) {
      const session = await openAt('DETAIL_VIEW', claim, onScreen);
      try {
        return parseDetail(session.screen(), claim.claimId);
      } finally {
        session.close();
      }
    },

    async prepareAdjustment(claim, payload, onScreen) {
      if (payload.claimId !== claim.claimId) throw new Error('payload is for a different claim');
      const session = await openAt('ADJUSTMENT', claim, onScreen);
      const fields = {
        'CLAIM ID': payload.claimId,
        AMOUNT: (payload.amountCents / 100).toFixed(2),
        REASON: payload.reasonCode,
      };
      try {
        for (const value of Object.values(fields)) {
          session.type(value);
          session.press('TAB');
        }
        // Checked here too, so a wrong form is found before the claim is recorded as submitted.
        await formShows(session, fields);
      } catch (e) {
        session.close();
        throw e;
      }

      return {
        async send(reference) {
          let committed = false;
          try {
            session.type(reference);
            // Read back from the screen itself: what F10 commits is what is shown, not what was typed.
            await formShows(session, { ...fields, REFERENCE: reference });
            committed = true;
            session.press('F10');
            const after = await session.waitFor((s) => /ADJUSTMENT POSTED|INVALID ADJUSTMENT/.test(s.join('\n')));
            await onScreen(snapshot(claim, await session.settle()));
            if (!after.join('\n').includes('ADJUSTMENT POSTED')) throw new Error('the terminal did not accept the adjustment');
          } catch (e) {
            if (committed || e instanceof NotSentError) throw e;
            throw new NotSentError(`the form could not be filled: ${e instanceof Error ? e.message : e}`);
          }
        },
        async discard() {
          session.close();
        },
      };
    },
  };
}
