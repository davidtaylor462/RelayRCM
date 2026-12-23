import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortalAdapter, createReplayClient, createTerminalAdapter, loadBillingRecord, type ModelClient, type PortalAdapter } from '../../../packages/adapters/src/index.ts';
import { runOnce, type Store } from '../../../packages/orchestrator/src/index.ts';
import { buildPortal, loadSeed, type PortalOptions } from '../../mock-payer-portal/src/index.ts';
import { buildTerminal, type TerminalOptions } from '../../mock-terminal/src/index.ts';
import { createHandlers, type HandlerDeps } from '../src/handlers/index.ts';

export const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
export const fixturesDir = fileURLToPath(new URL('../../../packages/adapters/fixtures/replay', import.meta.url));

/** A fresh portal and terminal, so each test counts only its own submissions. */
export async function startWorld(store: Store, options: Pick<TerminalOptions, 'variant' | 'adjustments'> &
  { portalVariant?: PortalOptions['variant']; portalMfa?: PortalOptions['mfa']; letters?: PortalOptions['letters'] } = {}) {
  const { portalVariant, portalMfa, letters, ...terminalOptions } = options;
  const faults: NonNullable<PortalOptions['faults']> = { dropSubmitResponse: false };
  const app = buildPortal({ seed: loadSeed().claims, ...creds, faults, variant: portalVariant, mfa: portalMfa, letters });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const screenshotDir = mkdtempSync(join(tmpdir(), 'relay-shots-'));
  const model: ModelClient = createReplayClient(fixturesDir);
  const portal: PortalAdapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir, model });

  const terminalFaults: NonNullable<TerminalOptions['faults']> = {};
  const clearinghouse = buildTerminal({ seed: loadSeed().claims, ...creds, faults: terminalFaults, ...terminalOptions });
  const { port, fingerprint } = await clearinghouse.listen(0);
  const terminal = createTerminalAdapter({
    host: '127.0.0.1', port, username: creds.username, password: creds.password,
    hostFingerprint: fingerprint, model, timeoutMs: 5000,
  });
  const adjustments = (claimId: string) => clearinghouse.adjustments(claimId);

  const drive = async (deps: Partial<HandlerDeps> = {}) => {
    const handlers = createHandlers({
      store, portal, model, billing: loadBillingRecord, viewerModel: createReplayClient(fixturesDir),
      // The adapter reads screens with the same model as triage, so a test that swaps it swaps both.
      terminal: deps.model ? createTerminalAdapter({
        host: '127.0.0.1', port, username: creds.username, password: creds.password,
        hostFingerprint: fingerprint, model: deps.model, timeoutMs: 5000,
      }) : terminal,
      ...deps,
    });
    while (await runOnce(store, handlers, { backoffMs: [0, 0, 0] }));
  };
  const history = async (claimId: string) => (await portal.readClaim(claimId)).claim.history;
  const approve = async (jobId: string) => {
    const approval = (await store.getApproval(jobId))!;
    await store.decide(approval.id, approval.payloadHash, 'APPROVED');
  };
  /** The codes emailed so far, newest first. */
  const codes = async () =>
    [...(await app.inject('/outbox')).body.matchAll(/data-code>(\d+)</g)].map((m) => m[1]!);
  const close = async () => { await portal.close(); await app.close(); await clearinghouse.close(); };
  return {
    baseUrl, screenshotDir, portal, model, faults, codes, drive, history, approve, close,
    terminal, terminalFaults, adjustments, terminalPort: port, terminalFingerprint: fingerprint,
  };
}
export type World = Awaited<ReturnType<typeof startWorld>>;
