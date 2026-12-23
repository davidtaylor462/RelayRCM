import { createLiveClient, createPortalAdapter, createReplayClient, createTerminalAdapter, loadBillingRecord } from '@relayrcm/adapters';
import { createStore, runOnce } from '@relayrcm/orchestrator';
import { pino } from 'pino';
import { loadConfig } from './config.ts';
import { createHandlers } from './handlers/index.ts';
import { startTracing, traceModel } from './tracing.ts';

const config = loadConfig(process.env);
const log = pino({ redact: ['*.patient', '*.name', '*.dob', '*.ssn', '*.memberId'] });
const tracing = startTracing(process.env);
const store = createStore(config.DATABASE_URL);
const model = traceModel(config.modelMode === 'live' ? createLiveClient() : createReplayClient(config.FIXTURES_DIR));
const portal = await createPortalAdapter({
  baseUrl: config.PORTAL_URL, username: config.PORTAL_USERNAME, password: config.PORTAL_PASSWORD,
  totpSecret: config.PORTAL_TOTP_SECRET, screenshotDir: config.SCREENSHOT_DIR, model,
});
const terminal = createTerminalAdapter({
  host: config.TERMINAL_HOST, port: config.TERMINAL_PORT,
  username: config.TERMINAL_USERNAME, password: config.TERMINAL_PASSWORD,
  hostFingerprint: config.TERMINAL_HOST_FINGERPRINT,
  insecureHostKey: config.TERMINAL_INSECURE_HOST_KEY === 'true', model,
});
const handlers = createHandlers({
  store, portal, terminal, model, viewerModel: model, billing: loadBillingRecord,
  fault: (point) => { if (point === config.CRASH_AT) process.kill(process.pid, 'SIGKILL'); },
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stopping = true; });

log.info({ mode: model.mode }, 'worker started');
while (!stopping) {
  let worked = false;
  try {
    // Reading a letter takes several model calls in one step.
    worked = await runOnce(store, handlers, { timeoutMs: 180_000 });
    if (worked) log.info('step done');
  } catch (err) {
    log.error({ err }, 'worker loop error');
  }
  if (!worked) await new Promise((r) => setTimeout(r, 500));
}
await portal.close();
await store.close();
await tracing?.shutdown();
