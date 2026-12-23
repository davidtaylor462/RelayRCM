import { createHash } from 'node:crypto';
import type { Claim } from './types.ts';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** Identifies what the operator approved against. History is checked separately. */
export function claimHash(claim: Claim): string {
  const { history: _history, ...rest } = claim;
  return hashOf(rest);
}
