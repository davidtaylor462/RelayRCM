import { PortalChangedError } from './repair.ts';

const list = (item: RegExp) => (text: string) => text.split(',').map((s) => s.trim()).filter(Boolean).every((s) => item.test(s));
const matches = (pattern: RegExp) => (text: string) => pattern.test(text);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** What a value found by a repair must look like. The claim number and date order are checked by the reader. */
const VALUES: Record<string, (text: string) => boolean> = {
  status: matches(/^(PAID|PENDING|DENIED)$/),
  dob: matches(DATE),
  serviceDate: matches(DATE),
  ssn: matches(/^\d{3}-\d{2}-\d{4}$/),
  memberId: matches(/^[A-Z]{3}\d+$/),
  billedAmount: matches(/^\$[\d,]+\.\d{2}$/),
  name: matches(/^\S+(\s+\S+)+$/),
  codes: list(/^(CO|PR|OA|PI)-\d+$/),
  remarkCodes: list(/^(M|MA|N)\d+$/),
  procedureCodes: list(/^\d{5}$/),
  diagnosisCodes: list(/^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,4})?$/),
};

/**
 * The words a label must have, and must not have, to be taken for a field. A right format is not
 * enough: a subscriber's name, a coverage date or an allowed amount have the same shape.
 */
const LABELS: Record<string, [RegExp, RegExp?]> = {
  claimId: [/\bclaim (number|id|no\b|#)/i, /original|previous|related/i],
  status: [/\bstatus\b|\bclaim state\b/i],
  name: [/\bname\b/i, /user|provider|plan|subscriber|guarantor|facility|referr/i],
  dob: [/\bbirth|\bdob\b/i],
  ssn: [/\bssn\b|social security/i],
  memberId: [/\b(member|subscriber) (id|number|no\b|#)/i],
  serviceDate: [/\bservice date\b|\bdate of service\b|\bdos\b/i],
  procedureCodes: [/\bprocedure|\bcpt\b/i],
  diagnosisCodes: [/diagnos|\bicd\b|\bicd-/i, /procedure/i],
  billedAmount: [/\bbilled\b|\bcharges?\b/i, /allowed|paid|patient/i],
  codes: [/\breason\b|\bcarc\b|\badjustment codes?\b/i, /line|remark/i],
  remarkCodes: [/\bremark|\brarc\b|\bsupplemental\b/i],
  remarkText: [/\bremarks?\b|\bnotes?\b|\bmessage\b|\bexplanation\b/i, /code/i],
  historyType: [/\btype\b|\bkind\b|\baction\b/i],
  historyReference: [/\bref\b|\breference\b|\bconfirmation\b|\btracking\b/i],
  historySubmittedAt: [/\bsubmitted\b|\breceived\b|\bfiled\b|\bsent\b/i],
  letter: [/\bletter\b|\bappeal\b/i, /withdraw|reason|date|code/i],
  reference: [/\bref\b|\breference\b|\btracking\b/i, /referr|prefer|provider/i],
  diagnosisInput: [/diagnos|\bicd\b|\bicd-/i, /procedure/i],
};

export function labelFits(field: string, label: string): boolean {
  const rule = LABELS[field];
  return rule !== undefined && rule[0].test(label) && !rule[1]?.test(label);
}

export function checkLabel(field: string, label: string) {
  if (!labelFits(field, label)) throw new PortalChangedError(`the label "${label}" does not look like the ${field} field`);
}

/** The value itself is not put in the message: errors are logged, and it may be patient data. */
export function checkValue(field: string, text: string) {
  if (VALUES[field] && !VALUES[field](text)) {
    throw new PortalChangedError(`what was found for ${field} does not look like one`);
  }
}
