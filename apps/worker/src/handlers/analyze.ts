import { buildModelInput, draftLetter, fillLetter, triage, type ModelInput, type ModelResult } from '@relayrcm/adapters';
import { claimHash, ClaimSchema, PayloadSchema, TerminalRecordSchema, type Payload } from '@relayrcm/domain';
import type { LeasedJob, StepHandler, StepResult } from '@relayrcm/orchestrator';
import type { HandlerDeps } from './types.ts';

const MIN_CONFIDENCE = 0.7;
const review = (reason: string): StepResult => ({ kind: 'next', to: 'NEEDS_REVIEW', reason });

export const analyzeDenial = ({ store, model, billing }: HandlerDeps): StepHandler => async (job) => {
  const claim = ClaimSchema.parse(job.data.claim);
  const approval = (payload: Payload): StepResult =>
    ({ kind: 'approval', payload, claimHash: claimHash(claim), data: { payload } });
  if (job.data.payload) return approval(PayloadSchema.parse(job.data.payload));

  if (claim.denial?.codes.some((c) => c.startsWith('PR-'))) {
    return review('patient responsibility (PR code): bill the patient, never write off');
  }
  // An amount located by a repair has a second source to agree with: the balance plus what was adjusted off it.
  const terminal = TerminalRecordSchema.safeParse(job.data.terminal);
  const repaired = (job.data.repaired ?? []) as string[];
  const billedThere = terminal.success
    ? terminal.data.adjustments.reduce((sum, a) => sum + a.amountCents, terminal.data.balanceCents)
    : null;
  if (repaired.includes('billedAmount') && billedThere !== null && billedThere !== claim.billedAmountCents) {
    return review('the billed amount read from the changed portal does not match the clearinghouse balance');
  }
  const record = billing(claim.claimId);
  const input = buildModelInput(claim, record);

  const logCall = <T>(job: LeasedJob, step: string, sent: ModelInput, result: ModelResult<T>) =>
    store.audit(job.id, 'model_call', { step, mode: model.mode, input: sent, result });

  const verdict = await triage(model, input);
  await logCall(job, 'triage', input, verdict);
  if (!verdict.ok) return review(`triage gave no usable answer (${verdict.reason})`);
  const { recommendation, confidence, reason } = verdict.output;
  await store.saveData(job, { triage: verdict.output });
  if (confidence < MIN_CONFIDENCE) return review(`triage confidence ${confidence} is below ${MIN_CONFIDENCE}: ${reason}`);

  let payload: Payload;
  if (recommendation === 'WRITE_OFF') {
    const read = TerminalRecordSchema.safeParse(job.data.terminal);
    if (!read.success) return review('no terminal record to write off against');
    const { balanceCents, adjustments } = read.data;
    if (adjustments.length > 0) return review('the clearinghouse already shows an adjustment on this claim');
    if (balanceCents <= 0) return review('the clearinghouse shows no balance to write off');
    // The amount comes from the clearinghouse and the code from the payer, never from the model.
    payload = { type: 'WRITE_OFF', claimId: claim.claimId, amountCents: balanceCents, reasonCode: claim.denial!.codes[0]! };
  } else if (recommendation === 'RESUBMIT_CORRECTED') {
    if (!record?.correctedFields) return review('billing record has no corrected values for this claim');
    payload = { type: 'CORRECTED_CLAIM', claimId: claim.claimId, fields: record.correctedFields };
  } else {
    if (!record?.clinicalSummary) return review('billing record has no clinical summary for an appeal');
    const draft = await draftLetter(model, input);
    await logCall(job, 'appeal_letter', input, draft);
    if (!draft.ok) return review(`letter draft gave no usable answer (${draft.reason})`);
    const filled = fillLetter(draft.output.letter, claim.patient, input);
    if (!filled.ok) return review(filled.problem);
    payload = { type: 'APPEAL', claimId: claim.claimId, letter: filled.letter };
  }
  await store.saveData(job, { payload });
  return approval(payload);
};
