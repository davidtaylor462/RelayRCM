import {
  buildModelInput, draftLetter, fillLetter, readDeadline, triage, type ModelInput, type ModelResult, type Triage,
} from '@relayrcm/adapters';
import { claimHash, ClaimSchema, PayloadSchema, TerminalRecordSchema, type Claim, type Payload } from '@relayrcm/domain';
import type { LeasedJob, StepHandler, StepResult } from '@relayrcm/orchestrator';
import { today, type HandlerDeps } from './types.ts';

const MIN_CONFIDENCE = 0.7;
const review = (reason: string): StepResult => ({ kind: 'next', to: 'NEEDS_REVIEW', reason });

export type Letter = { deadline: string; screenshotSha256: string };

/** Reads the appeal deadline off the denial letter. Returns what is wrong, if it cannot be appealed. */
async function checkDeadline(deps: HandlerDeps, job: LeasedJob, claim: Claim): Promise<StepResult | null> {
  const { store, portal, viewerModel } = deps;
  let letter = job.data.letter as Letter | undefined;
  if (!letter) {
    const viewer = await portal.openLetter(claim.claimId);
    if (!viewer) return review('the portal has no denial letter to take the appeal deadline from');
    try {
      const record = async (outcome: object, shown: string | null) => {
        await store.audit(job.id, 'letter_read',
          { mode: viewerModel.mode, actions: viewer.log, ...outcome }, shown ?? undefined);
      };
      const read = await readDeadline(viewerModel, viewer, claim).catch(async (e) => {
        // What was clicked stays on record. The message could quote anything, so only the kind is kept.
        await record({ problem: (e as Error).constructor.name }, await viewer.lastScreenshot().catch(() => null));
        throw e;
      });
      const shown = read.ok ? read.screenshotSha256 : await viewer.lastScreenshot();
      await record(read.ok ? { deadline: read.deadline } : { problem: read.problem }, shown);
      if (!read.ok) return review(read.problem);
      letter = { deadline: read.deadline, screenshotSha256: read.screenshotSha256 };
      await store.saveData(job, { letter });
    } finally {
      await viewer.close().catch(() => {});
    }
  }
  return letter.deadline < today(deps) ? review(`the appeal deadline ${letter.deadline} has passed`) : null;
}

export const analyzeDenial = (deps: HandlerDeps): StepHandler => async (job) => {
  const { store, model, billing } = deps;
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

  // Kept from an earlier run of this step, which a sign-in code can interrupt.
  let triaged = job.data.triage as Triage | undefined;
  if (!triaged) {
    const verdict = await triage(model, input);
    await logCall(job, 'triage', input, verdict);
    if (!verdict.ok) return review(`triage gave no usable answer (${verdict.reason})`);
    triaged = verdict.output;
    await store.saveData(job, { triage: triaged });
  }
  const { recommendation, confidence, reason } = triaged;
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
    const tooLate = await checkDeadline(deps, job, claim);
    if (tooLate) return tooLate;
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
