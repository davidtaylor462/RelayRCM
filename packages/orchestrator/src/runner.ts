import type { JobState, Payload } from '@relayrcm/domain';
import { LeaseLostError } from './errors.ts';
import { markFailed, traced } from './trace.ts';
import type { LeasedJob, Store } from './store.ts';

export type StepState = 'QUEUED' | 'QUERY_PORTAL' | 'QUERY_TERMINAL' | 'ANALYZE_DENIAL' | 'AWAITING_MFA' | 'EXECUTE_COMMIT';
export type StepResult =
  | { kind: 'next'; to: JobState; data?: object; reason?: string }
  | { kind: 'approval'; payload: Payload; claimHash: string; data?: object };
export type StepHandler = (job: LeasedJob) => Promise<StepResult>;

/** Thrown by fault injection: behaves like the process dying, so nothing is written. */
export class SimulatedCrash extends Error {}

export type RunOptions = { leaseMs?: number; timeoutMs?: number; maxAttempts?: number; backoffMs?: number[] };

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`step timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * For a reason shown to a person: says when something may already be at the other end,
 * so that nobody files it a second time.
 */
export async function unconfirmedNote(store: Store, job: LeasedJob): Promise<string> {
  const sent = await store.getSubmission(job.claimId);
  if (!sent || sent.jobId !== job.id || sent.confirmedAt) return '';
  return `; submission ${sent.reference} may already be filed, so check the payer's history before doing anything`;
}

/** Runs one step of one job. Returns false when no job was ready. */
export async function runOnce(
  store: Store,
  handlers: Record<StepState, StepHandler>,
  opts: RunOptions = {},
): Promise<boolean> {
  const { leaseMs = 30_000, timeoutMs = 60_000, maxAttempts = 3, backoffMs = [1000, 5000, 25_000] } = opts;
  const job = await store.leaseNext(leaseMs);
  if (!job) return false;

  // The outcome of an interrupted submission may be unknown, so it is never called failed.
  const giveUp = async (why: string) =>
    store.transition(job, job.state === 'EXECUTE_COMMIT' || job.state === 'AWAITING_MFA' ? 'NEEDS_REVIEW' : 'FAILED',
      { reason: job.state === 'AWAITING_MFA' ? why + (await unconfirmedNote(store, job)) : why });

  const heartbeat = setInterval(() => void store.renewLease(job, leaseMs).catch(() => {}), leaseMs / 3);
  const attributes = { 'job.id': job.id, 'claim.id': job.claimId, state: job.state, attempt: job.attempts };
  try {
    return await traced('job.step', attributes, async (span) => {
      if (job.attempts > maxAttempts) {
        await giveUp(`gave up after ${maxAttempts} interrupted attempts`);
        span.setAttribute('outcome', 'gave_up');
        return true;
      }
      const startedAt = new Date();
      const step = { state: job.state, attempt: job.attempts, startedAt };
      let result: StepResult;
      try {
        result = await withTimeout(handlers[job.state as StepState](job), timeoutMs);
      } catch (e) {
        if (e instanceof SimulatedCrash || e instanceof LeaseLostError) throw e;
        span.setAttribute('outcome', 'error');
        markFailed(span, e);
        const message = e instanceof Error ? e.message : String(e);
        await store.recordStep(job.id, { ...step, outcome: 'error', error: message });
        if (job.attempts >= maxAttempts) await giveUp(message);
        else await store.retryLater(job, backoffMs[job.attempts - 1] ?? backoffMs.at(-1) ?? 0, message);
        return true;
      }
      if (result.kind === 'approval') await store.requestApproval(job, result);
      else await store.transition(job, result.to, result);
      await store.recordStep(job.id, { ...step, outcome: 'ok' });
      span.setAttribute('outcome', 'ok');
      return true;
    });
  } catch (e) {
    if (e instanceof LeaseLostError) return true;
    throw e;
  } finally {
    clearInterval(heartbeat);
  }
}
