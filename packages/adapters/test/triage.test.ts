import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { loadBillingRecord } from '../src/billing.ts';
import { fillLetter } from '../src/letter.ts';
import { createReplayClient } from '../src/model/replay.ts';
import { buildModelInput } from '../src/redact.ts';
import { draftLetter, triage, TriageSchema } from '../src/triage.ts';

const client = createReplayClient(fileURLToPath(new URL('../fixtures/replay', import.meta.url)));
const claim = (id: string) => loadSeed().claims.find((c) => c.claimId === id)!;
const inputFor = (id: string) => buildModelInput(claim(id), loadBillingRecord(id));

test.each([
  ['CLM-1006', 'RESUBMIT_CORRECTED'], ['CLM-1007', 'APPEAL_MEDICAL_NECESSITY'],
  ['CLM-1009', 'RESUBMIT_CORRECTED'], ['CLM-1010', 'WRITE_OFF'],
])('triage fixture for %s replays against the current seed', async (id, recommendation) => {
  expect(await triage(client, inputFor(id))).toMatchObject({ ok: true, output: { recommendation } });
});

test('the letter fixture for CLM-1007 replays and passes the checks', async () => {
  const draft = await draftLetter(client, inputFor('CLM-1007'));
  if (!draft.ok) throw new Error(draft.reason);
  expect(fillLetter(draft.output.letter, claim('CLM-1007').patient, inputFor('CLM-1007'))).toMatchObject({ ok: true });
});

test('TriageSchema rejects confidence 1.2 and still converts for the API', () => {
  expect(TriageSchema.safeParse({ recommendation: 'WRITE_OFF', confidence: 1.2, reason: 'x' }).success).toBe(false);
  expect(() => betaZodOutputFormat(TriageSchema)).not.toThrow();
});
