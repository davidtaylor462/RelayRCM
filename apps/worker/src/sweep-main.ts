import { createStore } from '@relayrcm/orchestrator';
import { pino } from 'pino';
import { z } from 'zod';
import seed from '../../../seed/claims.json' with { type: 'json' };
import { sweep } from './sweep.ts';

const log = pino();
const env = z.object({ DATABASE_URL: z.string().min(1) }).parse(process.env);
const claims = z.object({ claims: z.array(z.object({ claimId: z.string() })) }).parse(seed).claims;
const store = createStore(env.DATABASE_URL);
try {
  const queued = await sweep(store, claims.map((c) => c.claimId));
  log.info({ queued }, 'sweep done');
} finally {
  await store.close();
}
