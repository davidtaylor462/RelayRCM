import { buildModelInput, draftLetter, fillLetter, triage, type ModelInput, type ModelResult } from '@relayrcm/adapters';
import { claimHash, ClaimSchema, PayloadSchema, type Payload } from '@relayrcm/domain';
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
  if (recommendation === 'WRITE_OFF') return review(`proposed write-off needs a person for now: ${reason}`);

  let payload: Payload;
  if (recommendation === 'RESUBMIT_CORRECTED') {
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
