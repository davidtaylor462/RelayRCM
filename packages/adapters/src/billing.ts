import { readFileSync } from 'node:fs';
import { SeedSchema, type BillingRecord } from '@relayrcm/domain';

const seedFile = new URL('../../../seed/claims.json', import.meta.url);

/** The mock billing system: where corrected values and clinical summaries come from. */
export function loadBillingRecord(claimId: string): BillingRecord | null {
  const seed = SeedSchema.parse(JSON.parse(readFileSync(seedFile, 'utf8')));
  return seed.billing.find((r) => r.claimId === claimId) ?? null;
}
