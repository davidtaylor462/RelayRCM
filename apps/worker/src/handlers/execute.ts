import { NotSentError, type PreparedSubmission } from '@relayrcm/adapters';
import { claimHash, ClaimSchema, hashOf, type ActionType } from '@relayrcm/domain';
import { AlreadySubmittedError, type LeasedJob, type StepHandler, type StepResult } from '@relayrcm/orchestrator';
import { isForAPerson, repairAudit, screenAudit } from './terminal.ts';
import type { Letter } from './analyze.ts';
import { today, type HandlerDeps } from './types.ts';

const review = (reason: string): StepResult => ({ kind: 'next', to: 'NEEDS_REVIEW', reason });

export const executeCommit = (deps: HandlerDeps): StepHandler => {
  const { store, portal, terminal, fault = () => {} } = deps;

  /** Looks for our reference in the system the action was sent to. Never submits. */
  async function reconcile(job: LeasedJob, reference: string, actionType: ActionType): Promise<StepResult> {
    let found: boolean;
    let screenshot: string | undefined;
    if (actionType === 'WRITE_OFF') {
      const record = await terminal.readRecord(ClaimSchema.parse(job.data.claim), screenAudit(deps, job));
      found = record.adjustments.some((a) => a.reference === reference);
    } else {
      const { claim, screenshotSha256 } = await portal.readClaim(job.claimId, repairAudit(deps, job));
      found = claim.history.some((h) => h.reference === reference);
      screenshot = screenshotSha256;
    }
    await store.audit(job.id, 'reconcile', { reference, found }, screenshot);
    const where = actionType === 'WRITE_OFF' ? 'clearinghouse adjustments' : 'payer history';
    if (!found) return review(`submission ${reference} is not in the ${where}; check before doing anything`);
    await store.confirmSubmission(reference);
    fault('after_confirm');
    return { kind: 'next', to: 'COMPLETED', reason: `submitted as ${reference}` };
  }

  async function recordAndSend(job: LeasedJob, prepared: PreparedSubmission, actionType: ActionType) {
    fault('before_record');
    let reference: string;
    try {
      ({ reference } = await store.recordSubmission(job, actionType));
    } catch (e) {
      if (e instanceof AlreadySubmittedError) return review('a submission for this claim is already on record');
      throw e;
    }
    fault('after_record');
    try {
      await prepared.send(reference);
    } catch (e) {
      await store.audit(job.id, 'submit_error', { reference, error: String(e) });
      if (e instanceof NotSentError) {
        return review(`submission ${reference} was not sent (${e.message}); a person has to file it`);
      }
      // The other system may or may not have it. Only reading it back can say.
    }
    fault('after_submit');
    return reconcile(job, reference, actionType);
  }

  async function execute(job: LeasedJob): Promise<StepResult> {
    const existing = await store.getSubmission(job.claimId);
    if (existing) {
      if (existing.jobId !== job.id) return review('an earlier job already submitted for this claim');
      return reconcile(job, existing.reference, existing.actionType);
    }

    const approval = await store.getApproval(job.id);
    if (!approval || approval.status !== 'APPROVED') return review('no approval on record');
    if (hashOf(approval.payload) !== approval.payloadHash) return review('payload does not match what was approved');

    // Approval can come long after the letter was read.
    const letter = job.data.letter as Letter | undefined;
    if (approval.payload.type === 'APPEAL' && letter && letter.deadline < today(deps)) {
      return review(`the appeal deadline ${letter.deadline} has passed; nothing was sent`);
    }

    const { claim } = await portal.readClaim(job.claimId, repairAudit(deps, job));
    const actionType: ActionType = approval.payload.type;
    if (claimHash(claim) !== approval.claimHash) return review('claim changed after it was approved');
    if (claim.history.some((h) => h.actionType === actionType)) {
      return review(`the payer already shows a ${actionType} for this claim`);
    }

    let prepare: () => Promise<PreparedSubmission>;
    const { payload } = approval;
    if (payload.type === 'WRITE_OFF') {
      const record = await terminal.readRecord(claim, screenAudit(deps, job));
      if (record.adjustments.length > 0) return review('the clearinghouse already shows an adjustment on this claim');
      if (record.balanceCents !== payload.amountCents) return review('the balance changed after this write-off was approved');
      prepare = () => terminal.prepareAdjustment(claim, payload, screenAudit(deps, job));
    } else {
      prepare = () => portal.prepareSubmission(payload, repairAudit(deps, job));
    }

    // Everything that can fail without sending happens before the claim is marked as submitted.
    const prepared = await prepare();
    try {
      return await recordAndSend(job, prepared, actionType);
    } finally {
      await prepared.discard().catch(() => {});
    }
  }

  return async (job) => {
    try {
      return await execute(job);
    } catch (e) {
      if (isForAPerson(e)) return review(e.message);
      throw e;
    }
  };
};
