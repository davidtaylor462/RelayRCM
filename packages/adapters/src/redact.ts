import type { BillingRecord, Claim, Patient } from '@relayrcm/domain';

/** The only data ever sent to a model. The brand means buildModelInput is the sole source. */
export type ModelInput = {
  claimId: string;
  denialCodes: string[];
  remarkCodes: string[];
  remarkText: string;
  procedureCodes: string[];
  diagnosisCodes: string[];
  billedAmountCents: number;
  serviceDate: string;
  clinicalSummary: string | null;
} & { readonly __redacted: true };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const WORD_START = '(?<![\\p{L}\\p{N}])';
const WORD_END = '(?![\\p{L}\\p{N}])';
const whole = (pattern: string) => `${WORD_START}(?:${pattern})${WORD_END}`;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];

/** The birth date however a payer might type it. */
function birthDatePatterns(dob: string): string[] {
  const [year, month, day] = dob.split('-') as [string, string, string];
  const m = `0?${Number(month)}`;
  const d = `0?${Number(day)}`;
  const y = `(?:${year}|${year.slice(2)})`;
  const sep = '[-/. ]';
  const full = MONTHS[Number(month) - 1]!;
  const name = `(?:${full}|${full.slice(0, 3)}${full === 'september' ? '|sept' : ''})\\.?`;
  const ordinal = `${d}(?:st|nd|rd|th)?`;
  return [
    `${m}${sep}${d}${sep}${y}`,
    `${d}${sep}${m}${sep}${year}`,
    `${year}${sep}?${month}${sep}?${day}`,
    `${month}${day}${year}`,
    `${name} ?${ordinal},? ?${y}`,
    `${ordinal}[- ]${name}[- ,]*${y}`,
  ].map(whole);
}

/** Matches the name in either order, each longer part alone, and short parts only in context. */
function namePatterns(fullName: string): string[] {
  const apostrophes = "['’]";
  // "O'Neil" also matches "ONeil"; "Mary-Ann" also matches "Mary Ann".
  const words = fullName.split(/\s+/).map((w) => w.split(/[-'’]/).map(escape).join(`(?:[- ]|${apostrophes})?`));
  const pieces = fullName.split(/[\s\-'’]+/).filter(Boolean);
  const last = words.at(-1)!;
  const first = words.slice(0, -1).join('[\\s]+');
  const between = '[\\s,]+';
  return [
    ...(first ? [whole(`${first}${between}${last}`), whole(`${last}${between}${first}`)] : []),
    ...words.filter((_, i) => fullName.split(/\s+/)[i]!.replace(/[-'’]/g, '').length >= 3).map(whole),
    ...pieces.filter((p) => p.length >= 3).map((p) => whole(escape(p))),
    ...pieces.filter((p) => p.length < 3)
      .map((p) => `(?<=(?<![\\p{L}])(?:mr|mrs|ms|miss|dr|patient)\\.? )${whole(escape(p))}`),
  ];
}

export function scrub(text: string, patient: Patient): string {
  const patterns = [
    ...namePatterns(patient.name),
    ...birthDatePatterns(patient.dob),
    patient.ssn.split('-').join('[-. ]?'),
    // Any separators between the characters: "NHP 800100", "NHP-800100".
    [...patient.memberId.replace(/[^\p{L}\p{N}]/gu, '')].map(escape).join('[-. ]?'),
    // Backstops for identifiers that differ from the ones on file.
    whole('\\d{3}-\\d{2}-\\d{4}'),
    '(?<=\\b(?:DOB|date of birth)\\b[:\\s]*)\\d{1,4}[-/.]\\d{1,2}[-/.]\\d{1,4}',
  ];
  return patterns.reduce((out, p) => out.replace(new RegExp(p, 'giu'), '[REDACTED]'), text);
}

export function buildModelInput(claim: Claim, record: BillingRecord | null): ModelInput {
  const clean = (s: string) => scrub(s, claim.patient);
  // Listed field by field: a new claim field is not sent until it is added here.
  return {
    claimId: claim.claimId,
    denialCodes: claim.denial?.codes ?? [],
    remarkCodes: (claim.denial?.remarkCodes ?? []).map(clean),
    remarkText: clean(claim.denial?.remarkText ?? ''),
    procedureCodes: claim.procedureCodes.map(clean),
    diagnosisCodes: claim.diagnosisCodes.map(clean),
    billedAmountCents: claim.billedAmountCents,
    serviceDate: claim.serviceDate,
    clinicalSummary: record?.clinicalSummary ? clean(record.clinicalSummary) : null,
  } as ModelInput;
}
