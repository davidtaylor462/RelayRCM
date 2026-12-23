import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashOf, type Claim } from '@relayrcm/domain';
import type { loadBillingRecord } from '../billing.ts';
import { fillLetter } from '../letter.ts';
import { buildModelInput, type ModelInput } from '../redact.ts';
import { draftLetter, triage } from '../triage.ts';
import type { ModelClient, ModelStep } from './client.ts';

export type Recorded = { step: ModelStep; claimId: string; outcome: string };

/** Asks the real model and saves its answers for replay. Unusable answers are not saved. */
export async function recordFixtures({ client, dir, claims, billing }: {
  client: ModelClient; dir: string; claims: Claim[]; billing: typeof loadBillingRecord;
}): Promise<Recorded[]> {
  if (client.mode !== 'live') throw new Error('recording needs a live model client');
  const results: Recorded[] = [];

  async function save(step: ModelStep, input: ModelInput, output: unknown) {
    await mkdir(join(dir, step), { recursive: true });
    const recording = { inputHash: hashOf(input), handWritten: false, output };
    await writeFile(join(dir, step, `${input.claimId}.json`), `${JSON.stringify(recording, null, 2)}\n`);
  }

  for (const claim of claims) {
    const { claimId } = claim;
    const input = buildModelInput(claim, billing(claimId));
    const verdict = await triage(client, input);
    if (!verdict.ok) {
      results.push({ step: 'triage', claimId, outcome: `not recorded: ${verdict.reason}` });
      continue;
    }
    await save('triage', input, verdict.output);
    const { recommendation, confidence } = verdict.output;
    results.push({ step: 'triage', claimId, outcome: `${recommendation}, confidence ${confidence}` });

    if (recommendation !== 'APPEAL_MEDICAL_NECESSITY' || !input.clinicalSummary) continue;
    const draft = await draftLetter(client, input);
    const checked = draft.ok ? fillLetter(draft.output.letter, claim.patient, input) : null;
    if (draft.ok && checked?.ok) await save('appeal_letter', input, draft.output);
    const problem = !draft.ok ? draft.reason : checked && !checked.ok ? checked.problem : null;
    results.push({ step: 'appeal_letter', claimId, outcome: problem ? `not recorded: ${problem}` : 'recorded' });
  }
  return results;
}
