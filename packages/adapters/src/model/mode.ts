/** MODEL_MODE wins; otherwise live only when a credential is present. */
export function resolveModelMode(env: Record<string, string | undefined>): 'live' | 'replay' {
  if (env.MODEL_MODE === 'live' || env.MODEL_MODE === 'replay') return env.MODEL_MODE;
  return env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ? 'live' : 'replay';
}
