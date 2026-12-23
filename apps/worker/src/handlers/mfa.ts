import { MfaRequiredError } from '@relayrcm/adapters';
import { unconfirmedNote, type StepHandler, type StepResult } from '@relayrcm/orchestrator';
import type { HandlerDeps } from './types.ts';

type Pause = { challengeId: string; resume: 'QUERY_PORTAL' | 'ANALYZE_DENIAL' | 'EXECUTE_COMMIT' };

/** Turns a step that was asked for a sign-in code into a pause that remembers where to return. */
export const pausing = (resume: Pause['resume'], step: StepHandler): StepHandler => async (job) => {
  try {
    const result = await step(job);
    // Once a step gets through, an earlier lost sign-in explains nothing.
    if (job.data.signInLost !== true || result.kind !== 'next') return result;
    return { ...result, data: { ...result.data, signInLost: false } };
  } catch (e) {
    if (!(e instanceof MfaRequiredError)) throw e;
    const reason = job.data.signInLost === true
      ? 'that sign-in expired or the worker restarted; the portal sent a new sign-in code'
      : 'the portal sent a sign-in code';
    const mfa: Pause = { challengeId: e.challengeId, resume };
    return { kind: 'next', to: 'AWAITING_MFA', reason, data: { mfa, signInLost: false } };
  }
};

/** A paused job is only run once a code was typed, or another job settled the sign-in. */
export const awaitCode = ({ store, portal }: HandlerDeps): StepHandler => async (job): Promise<StepResult> => {
  const { challengeId, resume } = job.data.mfa as Pause;
  const code = await store.takeCode(job);
  const stay = (reason: string): StepResult => ({ kind: 'next', to: 'AWAITING_MFA', reason });

  let outcome: Awaited<ReturnType<typeof portal.completeSignIn>> | 'pending' = portal.signInStatus(challengeId);
  if (outcome === 'pending') {
    if (!code) return stay(job.reason ?? 'the portal sent a sign-in code');
    // A sign-in the code could not be typed into is as lost as an expired one.
    outcome = await portal.completeSignIn(challengeId, code).catch(() => 'gone' as const);
  }
  if (outcome === 'wrong') return stay('that code was not accepted');

  // The sign-in is over one way or another, so every job waiting on it has to look.
  await store.wakeWaiting(challengeId);
  if (outcome === 'locked') {
    const reason = `the portal refused the sign-in code three times${await unconfirmedNote(store, job)}`;
    return { kind: 'next', to: 'NEEDS_REVIEW', reason };
  }
  if (outcome === 'gone') return { kind: 'next', to: resume, data: { signInLost: true } };
  return { kind: 'next', to: resume };
};
