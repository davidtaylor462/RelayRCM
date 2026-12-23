import { z } from 'zod';

export const ActionTypeSchema = z.enum(['CORRECTED_CLAIM', 'APPEAL', 'WRITE_OFF']);
export type ActionType = z.infer<typeof ActionTypeSchema>;

export const ClaimStatusSchema = z.enum(['PAID', 'PENDING', 'DENIED']);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const JobStateSchema = z.enum([
  'QUEUED', 'QUERY_PORTAL', 'QUERY_TERMINAL', 'ANALYZE_DENIAL', 'AWAITING_APPROVAL', 'EXECUTE_COMMIT',
  'AWAITING_MFA', 'COMPLETED', 'REJECTED', 'NEEDS_REVIEW', 'FAILED',
]);
export type JobState = z.infer<typeof JobStateSchema>;
export const OPEN_STATES: JobState[] = [
  'QUEUED', 'QUERY_PORTAL', 'QUERY_TERMINAL', 'ANALYZE_DENIAL', 'AWAITING_APPROVAL', 'EXECUTE_COMMIT',
  'AWAITING_MFA',
];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const PatientSchema = z.object({
  name: z.string().min(1),
  dob: isoDate,
  ssn: z.string().regex(/^\d{3}-\d{2}-\d{4}$/),
  memberId: z.string().min(1),
});
export type Patient = z.infer<typeof PatientSchema>;

export const DenialSchema = z.object({
  codes: z.array(z.string().regex(/^(CO|PR|OA|PI)-\d+$/)).min(1),
  remarkCodes: z.array(z.string()),
  remarkText: z.string(),
});
export type Denial = z.infer<typeof DenialSchema>;

export const HistoryEntrySchema = z.object({
  actionType: ActionTypeSchema,
  reference: z.string(),
  submittedAt: z.string(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const ClaimSchema = z.object({
  claimId: z.string().regex(/^CLM-\d+$/),
  status: ClaimStatusSchema,
  patient: PatientSchema,
  serviceDate: isoDate,
  procedureCodes: z.array(z.string()),
  diagnosisCodes: z.array(z.string()),
  billedAmountCents: z.number().int().nonnegative(),
  denial: DenialSchema.nullable(),
  history: z.array(HistoryEntrySchema),
});
export type Claim = z.infer<typeof ClaimSchema>;

export const BillingRecordSchema = z.object({
  claimId: z.string(),
  correctedFields: z.record(z.string(), z.string()).nullable(),
  clinicalSummary: z.string().nullable(),
});
export type BillingRecord = z.infer<typeof BillingRecordSchema>;

export const PayloadSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('CORRECTED_CLAIM'), claimId: z.string(), fields: z.record(z.string(), z.string()) }),
  z.object({ type: z.literal('APPEAL'), claimId: z.string(), letter: z.string().min(1) }),
  z.object({
    type: z.literal('WRITE_OFF'), claimId: z.string(),
    amountCents: z.number().int().positive(), reasonCode: z.string(),
  }),
]);
export type Payload = z.infer<typeof PayloadSchema>;

export const AdjustmentSchema = z.object({
  reference: z.string(),
  amountCents: z.number().int(),
  reasonCode: z.string(),
});
export type Adjustment = z.infer<typeof AdjustmentSchema>;

/** What the clearinghouse holds for a claim. */
export const TerminalRecordSchema = z.object({
  claimId: z.string(),
  balanceCents: z.number().int(),
  adjustments: z.array(AdjustmentSchema),
});
export type TerminalRecord = z.infer<typeof TerminalRecordSchema>;

/** A denial letter the portal shows only as a picture. */
export const LetterSchema = z.object({ claimId: z.string(), appealDeadline: isoDate });
export type Letter = z.infer<typeof LetterSchema>;

export const SeedSchema = z.object({
  claims: z.array(ClaimSchema),
  billing: z.array(BillingRecordSchema),
  letters: z.array(LetterSchema),
});
export type Seed = z.infer<typeof SeedSchema>;
