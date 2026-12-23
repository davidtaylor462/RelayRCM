import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { resolveModelMode } from '@relayrcm/adapters';
import { SeedSchema } from '@relayrcm/domain';
import { createStore } from '@relayrcm/orchestrator';
import { pino } from 'pino';
import { z } from 'zod';
import seed from '../../../seed/claims.json' with { type: 'json' };
import { buildApi } from './api.ts';

const env = z.object({
  DATABASE_URL: z.string().min(1),
  SCREENSHOT_DIR: z.string().default('data/screenshots'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().default(3000),
}).parse(process.env);

const log = pino();
const store = createStore(env.DATABASE_URL);
await store.migrate();
const app = buildApi({
  store,
  mode: resolveModelMode(process.env),
  screenshotDir: env.SCREENSHOT_DIR,
  claimIds: SeedSchema.parse(seed).claims.map((c) => c.claimId),
  allowedHosts: [`localhost:${env.PORT}`, `127.0.0.1:${env.PORT}`],
});
const web = fileURLToPath(new URL('../dist', import.meta.url));
if (existsSync(web)) await app.register(fastifyStatic, { root: web });
await app.listen({ host: env.HOST, port: env.PORT });
log.info(`console on http://localhost:${env.PORT}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void app.close().then(() => store.close()));
}
