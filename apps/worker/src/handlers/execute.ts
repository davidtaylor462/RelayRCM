import { NotSentError, type PreparedSubmission } from '@relayrcm/adapters';
import { claimHash, hashOf, type ActionType } from '@relayrcm/domain';
import { AlreadySubmittedError, type LeasedJob, type StepHandler, type StepResult } from '@relayrcm/orchestrator';
import type { HandlerDeps } from './types.ts';

const review = (reason: string): StepResult => ({ kind: 'next', to: 'NEEDS_REVIEW', reason });

export const executeCommit = ({ store, portal, fault = () => {} }: HandlerDeps): StepHandler => {
  /** Looks for our reference at the payer. Never submits. */
  async function reconcile(job: LeasedJob, reference: string): Promise<StepResult> {
    const { claim, screenshotSha256 } = await portal.readClaim(job.claimId);
    const found = claim.history.some((h) => h.reference === reference);
    await store.audit(job.id, 'reconcile', { reference, found }, screenshotSha256);
    if (!found) return review(`submission ${reference} is not in the payer history; check before doing anything`);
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
      // The payer may or may not have it. Only its history can say.
    }
    fault('after_submit');
    return reconcile(job, reference);
  }

  return async (job) => {
    const existing = await store.getSubmission(job.claimId);
    if (existing) {
      if (existing.jobId !== job.id) return review('an earlier job already submitted for this claim');
      return reconcile(job, existing.reference);
    }

    const approval = await store.getApproval(job.id);
    if (!approval || approval.status !== 'APPROVED') return review('no approval on record');
    if (hashOf(approval.payload) !== approval.payloadHash) return review('payload does not match what was approved');

    const { claim } = await portal.readClaim(job.claimId);
    const actionType: ActionType = approval.payload.type;
    if (claimHash(claim) !== approval.claimHash) return review('claim changed after it was approved');
    if (claim.history.some((h) => h.actionType === actionType)) {
      return review(`the payer already shows a ${actionType} for this claim`);
    }

    // Everything that can fail without sending happens before the claim is marked as submitted.
    const prepared = await portal.prepareSubmission(approval.payload);
    try {
      return await recordAndSend(job, prepared, actionType);
    } finally {
      await prepared.discard().catch(() => {});
    }
  };
};
