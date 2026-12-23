import { loadSeed } from '../../mock-payer-portal/src/seed.ts';
import { buildTerminal } from './server.ts';

const env = process.env;
const terminal = buildTerminal({
  seed: loadSeed().claims,
  username: env.TERMINAL_USERNAME || 'biller',
  password: env.TERMINAL_PASSWORD || 'demo-pass',
  variant: env.TERMINAL_VARIANT === 'relabelled' ? 'relabelled' : 'standard',
});
const { port } = await terminal.listen(Number(env.PORT || 2222), env.HOST || '127.0.0.1');
console.log(`terminal on port ${port}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void terminal.close());
