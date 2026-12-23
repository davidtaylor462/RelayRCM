import type { ModelClient } from '../src/model/client.ts';
import type { RepairInput } from '../src/selectors/repair.ts';

/** The chaos portal's label for each field: what a model that reads well would pick. */
export const CHAOS_LABELS: Record<string, string> = {
  claimId: 'Claim number', status: 'Claim state', name: 'Member name', dob: 'Birth date', ssn: 'Social security no.',
  memberId: 'Subscriber ID', serviceDate: 'Service date', procedureCodes: 'CPT codes', diagnosisCodes: 'ICD-10 codes',
  billedAmount: 'Total charges', codes: 'Reason codes', remarkCodes: 'Supplemental codes', remarkText: 'Payer notes',
  historyType: 'Kind', historyReference: 'Confirmation', historySubmittedAt: 'Received',
  letter: 'Letter of appeal', reference: 'Tracking reference', diagnosisInput: 'ICD-10 codes',
};

/** A fake model that maps fields to labels. `labels` overrides what it picks, to play a model that errs. */
export function chaosReader(labels: Record<string, string> = {}, mode: 'live' | 'replay' = 'replay') {
  const inputs: RepairInput[] = [];
  const picks = { ...CHAOS_LABELS, ...labels };
  const client: ModelClient = {
    mode,
    run: async ({ input }) => {
      const asked = input as RepairInput;
      inputs.push(asked);
      return {
        ok: true,
        model: 'fake',
        output: {
          picks: asked.wanted.map((w) => ({
            field: w.field,
            index: asked.candidates.find((c) => c.kind === w.kind && c.label === picks[w.field])?.index ?? null,
          })),
        } as never,
      };
    },
  };
  return { client, inputs };
}
