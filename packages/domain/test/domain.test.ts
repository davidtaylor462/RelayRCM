import { expect, test } from 'vitest';
import seed from '../../../seed/claims.json' with { type: 'json' };
import { claimHash, ClaimSchema, hashOf, PayloadSchema, SeedSchema } from '../src/index.ts';

const claim = () => ClaimSchema.parse(seed.claims[5]);

test('hash ignores key order', () => expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 })));

test('history does not change the claim hash', () => {
  const entry = { actionType: 'APPEAL' as const, reference: 'RLY-1', submittedAt: '2026-01-01T00:00:00Z' };
  expect(claimHash({ ...claim(), history: [entry] })).toBe(claimHash(claim()));
});

test('a changed amount changes the claim hash', () =>
  expect(claimHash({ ...claim(), billedAmountCents: 1 })).not.toBe(claimHash(claim())));

test('seed has 10 valid claims', () => expect(SeedSchema.parse(seed).claims).toHaveLength(10));

test('a write-off payload parses; a negative or fractional amount does not', () => {
  const payload = { type: 'WRITE_OFF', claimId: 'CLM-1010', amountCents: 132000, reasonCode: 'CO-29' };
  expect(PayloadSchema.parse(payload)).toEqual(payload);
  expect(PayloadSchema.safeParse({ ...payload, amountCents: -1 }).success).toBe(false);
  expect(PayloadSchema.safeParse({ ...payload, amountCents: 1.5 }).success).toBe(false);
});
