import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadBillingRecord } from '../packages/adapters/src/billing.ts';
import { letterInputHash } from '../packages/adapters/src/model/computer.ts';
import { buildModelInput } from '../packages/adapters/src/redact.ts';
import { hashOf } from '../packages/domain/src/index.ts';
import { loadSeed } from '../apps/mock-payer-portal/src/seed.ts';

// Updates inputHash after a seed change. It does not check that the recorded answer still fits.
const root = new URL('../packages/adapters/fixtures/replay/', import.meta.url);
const claims = loadSeed().claims;
for (const step of readdirSync(root)) {
  // These are named by the hash of the screen or page labels; `pnpm fixtures:record` remakes them.
  if (step === 'screen' || step === 'selectors') continue;
  for (const name of readdirSync(new URL(`${step}/`, root))) {
    const file = new URL(`${step}/${name}`, root);
    const claimId = name.replace('.json', '');
    const claim = claims.find((c) => c.claimId === claimId);
    if (!claim) throw new Error(`fixture for unknown claim ${claimId}`);
    const recording = JSON.parse(readFileSync(file, 'utf8'));
    // A letter is read from pictures, so its recording is matched on the prompt and claim alone.
    recording.inputHash = step === 'letter'
      ? letterInputHash(claimId) : hashOf(buildModelInput(claim, loadBillingRecord(claimId)));
    writeFileSync(file, `${JSON.stringify(recording, null, 2)}\n`);
    console.log(`${step}/${name}`);
  }
}
