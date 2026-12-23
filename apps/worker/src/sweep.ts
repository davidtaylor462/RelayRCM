import { OpenJobExistsError, type Store } from '@relayrcm/orchestrator';

/**
 * Queues the claims that have never had a job, and returns them. A finished job is left as it is:
 * running a claim again is a person's decision, and nothing here approves anything.
 */
export async function sweep(store: Store, claimIds: string[]): Promise<string[]> {
  const known = new Set((await store.listJobs()).map((job) => job.claimId));
  const queued: string[] = [];
  for (const claimId of claimIds) {
    if (known.has(claimId)) continue;
    try {
      await store.createJob(claimId);
      queued.push(claimId);
    } catch (e) {
      if (!(e instanceof OpenJobExistsError)) throw e;
    }
  }
  return queued;
}
