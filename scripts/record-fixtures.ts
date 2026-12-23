// Calls Claude for the seeded demo claims and replaces the replay recordings. Costs money.
import { fileURLToPath } from 'node:url';
import { loadBillingRecord } from '../packages/adapters/src/billing.ts';
import { createLiveClient } from '../packages/adapters/src/model/live.ts';
import { resolveModelMode } from '../packages/adapters/src/model/mode.ts';
import { recordFixtures } from '../packages/adapters/src/model/record.ts';
import { loadSeed } from '../apps/mock-payer-portal/src/seed.ts';
import { recordRepairs } from './record-repairs.ts';
import { recordScreens } from './record-screens.ts';

if (resolveModelMode(process.env) !== 'live') {
  console.error('No API key found. Copy .env.example to .env, set ANTHROPIC_API_KEY, then run this again.');
  process.exit(1);
}
const wanted = ['CLM-1006', 'CLM-1007', 'CLM-1009', 'CLM-1010'];
const client = createLiveClient();
const dir = fileURLToPath(new URL('../packages/adapters/fixtures/replay', import.meta.url));
const results = await recordFixtures({
  client,
  dir,
  claims: loadSeed().claims.filter((c) => wanted.includes(c.claimId)),
  billing: loadBillingRecord,
});
for (const r of results) console.log(`${r.claimId}  ${r.step}: ${r.outcome}`);
for (const r of await recordScreens({ client, dir })) console.log(`terminal screen for ${r.goal}: ${r.outcome}`);
for (const r of await recordRepairs({ client, dir })) console.log(`changed portal, ${r.page}: ${r.outcome}`);
console.log('\nNow run pnpm test: it shows whether the demo claims still end as the README says.');
