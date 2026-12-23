import { loadSeed } from './seed.ts';
import { buildPortal } from './server.ts';

const env = process.env;
const variant = env.PORTAL_VARIANT === 'chaos' || env.PORTAL_VARIANT === 'chaos-buttons' ? env.PORTAL_VARIANT : 'standard';
const app = buildPortal({
  seed: loadSeed().claims,
  variant,
  mfa: env.PORTAL_MFA === 'code' ? 'code' : 'totp',
  username: env.PORTAL_USERNAME ?? 'biller',
  password: env.PORTAL_PASSWORD ?? 'demo-pass',
  totpSecret: env.PORTAL_TOTP_SECRET ?? 'JBSWY3DPEHPK3PXP',
});
await app.listen({ host: env.HOST ?? '127.0.0.1', port: Number(env.PORT ?? 3001) });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void app.close());
