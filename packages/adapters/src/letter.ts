import type { Patient } from '@relayrcm/domain';
import type { ModelInput } from './redact.ts';

export type FilledLetter = { ok: true; letter: string } | { ok: false; problem: string };

const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const OTHER_DATES = new RegExp(`\\b${MONTH}\\.? \\d{1,2}\\b|\\b\\d{1,2} ${MONTH}\\b|\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b`);

/**
 * Checks a draft against the data it was written from, then fills in the identity placeholders.
 * It catches wrong identifiers, codes, amounts and dates. It cannot check clinical claims.
 */
export function fillLetter(draft: string, patient: Patient, input: ModelInput): FilledLetter {
  const found = (re: RegExp) => [...draft.matchAll(re)].map((m) => m[0]);
  const unknown = (re: RegExp, allowed: string[]) => found(re).find((v) => !allowed.includes(v));

  const cptCodes = [...draft.matchAll(/CPT(?:\s+codes?)?[\s:#]*((?:\d{5}(?:\s*(?:,|and|&)\s*)*)+)/gi)]
    .flatMap((m) => m[1]!.match(/\d{5}/g)!);
  const amount = [...draft.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)]
    .find((m) => Math.round(Number(m[1]!.replaceAll(',', '')) * 100) !== input.billedAmountCents);

  const problems: [string, string | undefined][] = [
    ['claim id', unknown(/CLM-\d+/g, [input.claimId])],
    ['denial code', unknown(/\b(?:CO|PR|OA|PI)-\d+\b/g, input.denialCodes)],
    ['diagnosis code', unknown(/\b[A-TV-Z]\d{2}\.\d{1,4}\b/g, input.diagnosisCodes)],
    ['procedure code', cptCodes.find((c) => !input.procedureCodes.includes(c))],
    ['amount', amount?.[0]],
    ['date', unknown(/\b\d{4}-\d{2}-\d{2}\b/g, [input.serviceDate])],
    ['date format', OTHER_DATES.exec(draft)?.[0]],
  ];
  const problem = problems.find(([, value]) => value !== undefined);
  if (problem) return { ok: false, problem: `letter has an unexpected ${problem[0]}: ${problem[1]}` };

  const values: Record<string, string> = {
    PATIENT_NAME: patient.name, MEMBER_ID: patient.memberId, DATE_OF_BIRTH: patient.dob,
  };
  const letter = draft.replace(/\{\{(PATIENT_NAME|MEMBER_ID|DATE_OF_BIRTH)\}\}/g, (_, key: string) => values[key]!);
  if (letter.includes('{{') || letter.includes('}}')) return { ok: false, problem: 'letter has an unfilled placeholder' };
  return { ok: true, letter };
}
