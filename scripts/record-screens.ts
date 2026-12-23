import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelClient } from '../packages/adapters/src/model/client.ts';
import { goTo, signOn, type Goal, type ModelCall } from '../packages/adapters/src/terminal/navigate.ts';
import { openSession } from '../packages/adapters/src/terminal/session.ts';
import { hashOf } from '../packages/domain/src/hash.ts';
import { loadSeed } from '../apps/mock-payer-portal/src/seed.ts';
import { buildTerminal } from '../apps/mock-terminal/src/server.ts';

/**
 * Walks a local terminal with changed labels and saves how the model read each screen.
 * Only answers the navigation accepted are saved.
 */
export async function recordScreens({ client, dir }: { client: ModelClient; dir: string }) {
  if (client.mode !== 'live') throw new Error('recording needs a live model client');
  const claim = loadSeed().claims.find((c) => c.claimId === 'CLM-1010')!;
  const creds = { username: 'biller', password: 'demo-pass' };
  const terminal = buildTerminal({ seed: loadSeed().claims, ...creds, variant: 'relabelled' });
  const { port, fingerprint } = await terminal.listen(0);
  const results: { goal: Goal; outcome: string }[] = [];
  await mkdir(join(dir, 'screen'), { recursive: true });

  async function save({ key, input, result, accepted }: ModelCall, goal: Goal) {
    if (!accepted || !result.ok) {
      results.push({ goal, outcome: `not recorded: ${result.ok ? 'answer rejected' : result.reason}` });
      return;
    }
    const recording = { inputHash: hashOf(input), handWritten: false, output: result.output };
    await writeFile(join(dir, 'screen', `${key}.json`), `${JSON.stringify(recording, null, 2)}\n`);
    results.push({ goal, outcome: 'recorded' });
  }

  try {
    for (const goal of ['DETAIL_VIEW', 'ADJUSTMENT'] as const) {
      const session = await openSession({ host: '127.0.0.1', port, ...creds, hostFingerprint: fingerprint });
      try {
        await signOn(session, creds.username, creds.password);
        await goTo(session, goal, {
          claimId: claim.claimId, patient: claim.patient, model: client, onModelCall: (call) => save(call, goal),
        });
      } catch (e) {
        results.push({ goal, outcome: `stopped: ${e instanceof Error ? e.message : e}` });
      } finally {
        session.close();
      }
    }
  } finally {
    await terminal.close();
  }
  return results;
}
