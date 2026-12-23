import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { loadBillingRecord } from '../src/billing.ts';
import type { ModelClient, ModelRequest } from '../src/model/client.ts';
import { recordFixtures } from '../src/model/record.ts';
import { createReplayClient } from '../src/model/replay.ts';
import { buildModelInput } from '../src/redact.ts';
import { triage } from '../src/triage.ts';

const claim = (id: string) => loadSeed().claims.find((c) => c.claimId === id)!;
const appealing = { recommendation: 'APPEAL_MEDICAL_NECESSITY', confidence: 0.9, reason: 'r' };

function live(answers: Record<string, unknown>): ModelClient {
  return {
    mode: 'live',
    run: async <T>({ step }: ModelRequest<T>) => answers[step]
      ? { ok: true as const, output: answers[step] as T, model: 'claude-sonnet-5-6' }
      : { ok: false as const, reason: 'refusal' as const },
  };
}
const dir = () => mkdtempSync(join(tmpdir(), 'relay-record-'));
const read = (root: string, step: string, id: string) => JSON.parse(readFileSync(join(root, step, `${id}.json`), 'utf8'));

test('records triage and, for an appeal, the letter, in a form replay accepts', async () => {
  const root = dir();
  const client = live({ triage: appealing, appeal_letter: { letter: 'Claim CLM-1007 for {{PATIENT_NAME}}.' } });
  const results = await recordFixtures({ client, dir: root, claims: [claim('CLM-1007')], billing: loadBillingRecord });
  expect(results).toEqual([
    { step: 'triage', claimId: 'CLM-1007', outcome: 'APPEAL_MEDICAL_NECESSITY, confidence 0.9' },
    { step: 'appeal_letter', claimId: 'CLM-1007', outcome: 'recorded' },
  ]);
  expect(read(root, 'triage', 'CLM-1007').handWritten).toBe(false);
  const input = buildModelInput(claim('CLM-1007'), loadBillingRecord('CLM-1007'));
  expect(await triage(createReplayClient(root), input)).toMatchObject({ ok: true, model: 'replay (recorded)' });
});

test('a refusal or a letter that fails the checks leaves the old file alone', async () => {
  const root = dir();
  mkdirSync(join(root, 'appeal_letter'));
  writeFileSync(join(root, 'appeal_letter', 'CLM-1007.json'), '"old"');
  const client = live({ triage: appealing, appeal_letter: { letter: 'Claim CLM-9999.' } });
  const results = await recordFixtures({ client, dir: root, claims: [claim('CLM-1007')], billing: loadBillingRecord });
  expect(results[1]!.outcome).toMatch(/not recorded: .*claim id/);
  expect(read(root, 'appeal_letter', 'CLM-1007')).toBe('old');
  const refused = await recordFixtures({ client: live({}), dir: root, claims: [claim('CLM-1006')], billing: loadBillingRecord });
  expect(refused).toEqual([{ step: 'triage', claimId: 'CLM-1006', outcome: 'not recorded: refusal' }]);
});

test('refuses to record from a replay client', async () => {
  await expect(recordFixtures({ client: createReplayClient(dir()), dir: dir(), claims: [], billing: loadBillingRecord }))
    .rejects.toThrow(/live/);
});
