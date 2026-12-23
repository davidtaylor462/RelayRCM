import type { Adjustment, Claim } from '@relayrcm/domain';

export type Variant = 'standard' | 'relabelled';
export type Key = 'TAB' | 'ENTER' | 'F3' | 'F10' | { char: string };
export type Book = { claims: Map<string, Claim>; adjustments: Map<string, Adjustment[]> };

type ScreenId = 'SIGN_ON' | 'MENU' | 'INQUIRY' | 'DETAIL' | 'ADJUST';
export type State = { screen: ScreenId; values: string[]; field: number; message: string; claimId: string };

const FIELDS: Record<ScreenId, { label: string; width: number; secret?: boolean }[]> = {
  SIGN_ON: [{ label: 'USER', width: 16 }, { label: 'PASSWORD', width: 24, secret: true }],
  MENU: [{ label: 'SELECTION', width: 1 }],
  INQUIRY: [{ label: 'CLAIM ID', width: 12 }],
  DETAIL: [],
  ADJUST: [{ label: 'CLAIM ID', width: 12 }, { label: 'AMOUNT', width: 12 }, { label: 'REASON', width: 8 }, { label: 'REFERENCE', width: 44 }],
};

export const open = (screen: ScreenId, message = '', claimId = ''): State =>
  ({ screen, values: FIELDS[screen].map(() => ''), field: 0, message, claimId });

export function balanceCents(book: Book, claimId: string): number {
  const claim = book.claims.get(claimId)!;
  const billed = claim.status === 'PAID' ? 0 : claim.billedAmountCents;
  return billed - (book.adjustments.get(claimId) ?? []).reduce((sum, a) => sum + a.amountCents, 0);
}

export type Context = { book: Book; username: string; password: string };

export function press(state: State, key: Key, ctx: Context): State {
  const fields = FIELDS[state.screen];
  if (typeof key === 'object') {
    const field = fields[state.field];
    if (!field) return state;
    const values = state.values.slice();
    values[state.field] = (values[state.field] + key.char).slice(0, field.width);
    return { ...state, values };
  }
  if (key === 'TAB') return fields.length ? { ...state, field: (state.field + 1) % fields.length } : state;
  const [first = '', second = '', third = '', fourth = ''] = state.values;

  switch (state.screen) {
    case 'SIGN_ON':
      if (key !== 'ENTER') return state;
      return first === ctx.username && second === ctx.password ? open('MENU') : open('SIGN_ON', 'SIGN ON FAILED');
    case 'MENU':
      if (key === 'F3') return open('SIGN_ON');
      if (key !== 'ENTER') return state;
      return first === '1' ? open('INQUIRY') : first === '2' ? open('ADJUST') : open('MENU', 'INVALID SELECTION');
    case 'INQUIRY':
      if (key === 'F3') return open('MENU');
      if (key !== 'ENTER') return state;
      return ctx.book.claims.has(first) ? open('DETAIL', '', first) : open('INQUIRY', 'CLAIM NOT FOUND');
    case 'DETAIL':
      return key === 'F3' ? open('INQUIRY') : state;
    case 'ADJUST': {
      if (key === 'F3') return open('MENU');
      if (key !== 'F10') return state;
      if (!ctx.book.claims.has(first) || !/^\d+\.\d{2}$/.test(second) || !third || !fourth) {
        return { ...state, message: 'INVALID ADJUSTMENT' };
      }
      // Accepts repeats, as a real system may.
      const posted = ctx.book.adjustments.get(first) ?? [];
      posted.push({ reference: fourth, amountCents: Math.round(Number(second) * 100), reasonCode: third });
      ctx.book.adjustments.set(first, posted);
      return { ...state, message: 'ADJUSTMENT POSTED' };
    }
  }
}

const money = (cents: number) => (cents / 100).toFixed(2);

/** The whole screen as one ANSI redraw. Nothing on it changes by itself. */
export function render(state: State, variant: Variant, book: Book, showClaimId?: string): string {
  const alt = variant === 'relabelled';
  const rows = new Map<number, string>();
  const fields = FIELDS[state.screen];
  const fieldRows: number[] = [];
  const label = (i: number) => (alt && state.screen === 'INQUIRY' ? 'CLM NO' : fields[i]!.label);
  const putFields = (from: number) => fields.forEach((f, i) => {
    const value = state.screen === 'ADJUST' && i === 0 && showClaimId && state.values[i] ? showClaimId : state.values[i]!;
    fieldRows.push(from + i * 2);
    rows.set(from + i * 2, `  ${label(i)} : ${f.secret ? '*'.repeat(value.length) : value}`);
  });
  const title = {
    SIGN_ON: 'EDI-3270 SIGN ON',
    MENU: alt ? 'SELECT FUNCTION' : 'MAIN MENU',
    INQUIRY: alt ? 'CLM LOOKUP' : 'CLAIM INQUIRY',
    DETAIL: 'CLAIM DETAIL',
    ADJUST: 'POST ADJUSTMENT',
  }[state.screen];
  rows.set(1, `  ${title}`);

  if (state.screen === 'MENU') {
    rows.set(4, alt ? '  1. Look up a claim' : '  1. Claim Inquiry');
    rows.set(5, alt ? '  2. Adjust a balance' : '  2. Post Adjustment');
    putFields(8);
  } else if (state.screen === 'DETAIL') {
    const claim = book.claims.get(state.claimId)!;
    rows.set(3, `  CLAIM ID : ${claim.claimId}`);
    rows.set(4, `  PATIENT  : ${claim.patient.name}`);
    rows.set(5, `  BALANCE  : ${money(balanceCents(book, claim.claimId))}`);
    rows.set(7, '  ADJUSTMENTS');
    rows.set(8, `  ${'REFERENCE'.padEnd(44)} ${'AMOUNT'.padStart(12)}  REASON`);
    (book.adjustments.get(claim.claimId) ?? []).slice(-10).forEach((a, i) => {
      rows.set(9 + i, `  ${a.reference.padEnd(44)} ${money(a.amountCents).padStart(12)}  ${a.reasonCode}`);
    });
  } else {
    putFields(4);
  }
  rows.set(23, state.message ? `  ${state.message}` : '');
  rows.set(24, { SIGN_ON: '  ENTER=Sign on', MENU: '  ENTER=Select  F3=Sign off', INQUIRY: '  ENTER=Find  F3=Back',
    DETAIL: '  F3=Back', ADJUST: '  TAB=Next  F10=Commit  F3=Back' }[state.screen]);

  let out = '\x1b[2J';
  for (const [row, text] of rows) if (text) out += `\x1b[${row};1H${text}`;
  const row = fieldRows[state.field];
  if (row !== undefined) out += `\x1b[${row};${rows.get(row)!.length + 1}H`;
  return out;
}
