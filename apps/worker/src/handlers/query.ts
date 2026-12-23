import { ClaimNotFoundError } from '@relayrcm/adapters';
import type { StepHandler } from '@relayrcm/orchestrator';
import { isForAPerson, repairAudit } from './terminal.ts';
import type { HandlerDeps } from './types.ts';

export const queryPortal = (deps: HandlerDeps): StepHandler => async (job) => {
  const { store, portal } = deps;
  let read;
  try {
    read = await portal.readClaim(job.claimId, repairAudit(deps, job));
  } catch (e) {
    if (isForAPerson(e)) return { kind: 'next', to: 'NEEDS_REVIEW', reason: e.message };
    if (!(e instanceof ClaimNotFoundError)) throw e;
    return { kind: 'next', to: 'FAILED', reason: `claim ${job.claimId} not found on the portal` };
  }
  const { claim, screenshotSha256, repaired } = read;
  await store.audit(job.id, 'claim_read', { status: claim.status, codes: claim.denial?.codes ?? [] }, screenshotSha256);
  if (claim.status !== 'DENIED') {
    return { kind: 'next', to: 'COMPLETED', reason: `claim is ${claim.status}; nothing to do`, data: { claim, repaired } };
  }
  return { kind: 'next', to: 'QUERY_TERMINAL', data: { claim, repaired } };
};
