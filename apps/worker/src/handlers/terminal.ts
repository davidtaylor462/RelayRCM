import { TerminalClaimNotFoundError, UnknownScreenError, type OnScreen } from '@relayrcm/adapters';
import { ClaimSchema } from '@relayrcm/domain';
import type { LeasedJob, StepHandler } from '@relayrcm/orchestrator';
import type { HandlerDeps } from './types.ts';

/** Records every terminal screen, and every time the model was asked to read one. */
export const screenAudit = ({ store, model }: HandlerDeps, job: LeasedJob): OnScreen => async (text, call) => {
  if (!call) return store.audit(job.id, 'terminal_screen', { text });
  const { input, result, accepted } = call;
  await store.audit(job.id, 'model_call', { step: 'screen', mode: model.mode, input, result, accepted });
};

/** A screen nothing could read, or a missing claim, will not be better on a second try. */
export const isForAPerson = (e: unknown): e is Error =>
  e instanceof UnknownScreenError || e instanceof TerminalClaimNotFoundError;

export const queryTerminal = (deps: HandlerDeps): StepHandler => async (job) => {
  const claim = ClaimSchema.parse(job.data.claim);
  try {
    const record = await deps.terminal.readRecord(claim, screenAudit(deps, job));
    return { kind: 'next', to: 'ANALYZE_DENIAL', data: { ...job.data, terminal: record } };
  } catch (e) {
    if (!isForAPerson(e)) throw e;
    return { kind: 'next', to: 'NEEDS_REVIEW', reason: e.message };
  }
};
