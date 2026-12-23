import { fileURLToPath } from 'node:url';
import { resolveModelMode } from '@relayrcm/adapters';
import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PORTAL_URL: z.url(),
  PORTAL_USERNAME: z.string().default('biller'),
  PORTAL_PASSWORD: z.string().default('demo-pass'),
  PORTAL_TOTP_SECRET: z.string().default('JBSWY3DPEHPK3PXP'),
  TERMINAL_HOST: z.string().default('localhost'),
  TERMINAL_PORT: z.coerce.number().int().default(2222),
  TERMINAL_USERNAME: z.string().default('biller'),
  TERMINAL_PASSWORD: z.string().default('demo-pass'),
  TERMINAL_HOST_FINGERPRINT: z.string().optional(),
  TERMINAL_INSECURE_HOST_KEY: z.enum(['true', 'false']).optional(),
  SCREENSHOT_DIR: z.string().default('data/screenshots'),
  FIXTURES_DIR: z.string().default(fileURLToPath(new URL('../../../packages/adapters/fixtures/replay', import.meta.url))),
  MODEL_MODE: z.enum(['live', 'replay']).optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_AUTH_TOKEN: z.string().optional(),
  CRASH_AT: z.enum(['before_record', 'after_record', 'after_submit', 'after_confirm']).optional(),
});

export function loadConfig(env: Record<string, string | undefined>) {
  // Compose passes unset variables through as empty strings.
  const e = EnvSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  return { ...e, modelMode: resolveModelMode(env) };
}
