import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortalAdapter, createReplayClient, loadBillingRecord, type ModelClient, type PortalAdapter } from '../../../packages/adapters/src/index.ts';
import { runOnce, type Store } from '../../../packages/orchestrator/src/index.ts';
import { buildPortal, loadSeed } from '../../mock-payer-portal/src/index.ts';
import { createHandlers, type HandlerDeps } from '../src/handlers/index.ts';

export const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
export const fixturesDir = fileURLToPath(new URL('../../../packages/adapters/fixtures/replay', import.meta.url));

/** A fresh portal, so each test counts only its own submissions. */
export async function startWorld(store: Store) {
  const faults = { dropSubmitResponse: false };
  const app = buildPortal({ seed: loadSeed().claims, ...creds, faults });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
  const portal: PortalAdapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir });
  const model: ModelClient = createReplayClient(fixturesDir);

  const drive = async (deps: Partial<HandlerDeps> = {}) => {
    const handlers = createHandlers({ store, portal, model, billing: loadBillingRecord, ...deps });
    while (await runOnce(store, handlers, { backoffMs: [0, 0, 0] }));
  };
  const history = async (claimId: string) => (await portal.readClaim(claimId)).claim.history;
  const approve = async (jobId: string) => {
    const approval = (await store.getApproval(jobId))!;
    await store.decide(approval.id, approval.payloadHash, 'APPROVED');
  };
  const close = async () => { await portal.close(); await app.close(); };
  return { baseUrl, screenshotDir, portal, model, faults, drive, history, approve, close };
}
export type World = Awaited<ReturnType<typeof startWorld>>;
