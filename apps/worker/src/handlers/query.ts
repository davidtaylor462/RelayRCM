import { ClaimNotFoundError } from '@relayrcm/adapters';
import type { StepHandler } from '@relayrcm/orchestrator';
import type { HandlerDeps } from './types.ts';

export const queryPortal = ({ store, portal }: HandlerDeps): StepHandler => async (job) => {
  let read;
  try {
    read = await portal.readClaim(job.claimId);
  } catch (e) {
    if (!(e instanceof ClaimNotFoundError)) throw e;
    return { kind: 'next', to: 'FAILED', reason: `claim ${job.claimId} not found on the portal` };
  }
  const { claim, screenshotSha256 } = read;
  await store.audit(job.id, 'claim_read', { status: claim.status, codes: claim.denial?.codes ?? [] }, screenshotSha256);
  if (claim.status !== 'DENIED') {
    return { kind: 'next', to: 'COMPLETED', reason: `claim is ${claim.status}; nothing to do`, data: { claim } };
  }
  return { kind: 'next', to: 'QUERY_TERMINAL', data: { claim } };
};
