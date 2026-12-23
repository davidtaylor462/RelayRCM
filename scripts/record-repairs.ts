import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelClient } from '../packages/adapters/src/model/client.ts';
import { createPortalAdapter } from '../packages/adapters/src/portal.ts';
import type { RepairCall } from '../packages/adapters/src/selectors/repair.ts';
import { hashOf } from '../packages/domain/src/hash.ts';
import { loadSeed } from '../apps/mock-payer-portal/src/seed.ts';
import { buildPortal } from '../apps/mock-payer-portal/src/server.ts';

/**
 * Walks a local portal in chaos mode and saves how the model located each page's fields.
 * Only answers the checks accepted are saved.
 */
export async function recordRepairs({ client, dir }: { client: ModelClient; dir: string }) {
  if (client.mode !== 'live') throw new Error('recording needs a live model client');
  const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
  const portal = buildPortal({ seed: loadSeed().claims, ...creds, variant: 'chaos' });
  const baseUrl = await portal.listen({ host: '127.0.0.1', port: 0 });
  const screenshotDir = await mkdtemp(join(tmpdir(), 'relay-record-'));
  const adapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir, model: client });
  const results: { page: string; outcome: string }[] = [];
  await mkdir(join(dir, 'selectors'), { recursive: true });

  async function save({ key, input, result, accepted, problem }: RepairCall) {
    if (!accepted || !result.ok) {
      results.push({ page: input.page, outcome: `not recorded: ${problem}` });
      return;
    }
    const recording = { inputHash: hashOf(input), handWritten: false, output: result.output };
    await writeFile(join(dir, 'selectors', `${key}.json`), `${JSON.stringify(recording, null, 2)}\n`);
    results.push({ page: input.page, outcome: 'recorded' });
  }

  try {
    // A denied claim shows both the claim page and the EOB.
    await adapter.readClaim('CLM-1007', save);
    // The forms are filled and left unsent.
    await (await adapter.prepareSubmission({ type: 'APPEAL', claimId: 'CLM-1007', letter: 'x' }, save)).discard();
    const correction = { type: 'CORRECTED_CLAIM' as const, claimId: 'CLM-1006', fields: { diagnosisCodes: 'E11.65' } };
    await (await adapter.prepareSubmission(correction, save)).discard();
  } catch (e) {
    results.push({ page: 'walk', outcome: `stopped: ${e instanceof Error ? e.message : e}` });
  } finally {
    await adapter.close();
    await portal.close();
    await rm(screenshotDir, { recursive: true, force: true });
  }
  return results;
}
