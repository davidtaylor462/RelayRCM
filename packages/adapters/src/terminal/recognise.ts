import type { Patient } from '@relayrcm/domain';
import { scrub } from '../redact.ts';

export type ScreenName = 'SIGN_ON' | 'MENU' | 'CLAIM_SEARCH' | 'DETAIL_VIEW' | 'ADJUSTMENT';

const TITLES: Record<string, ScreenName> = {
  'EDI-3270 SIGN ON': 'SIGN_ON',
  'MAIN MENU': 'MENU',
  'CLAIM INQUIRY': 'CLAIM_SEARCH',
  'CLAIM DETAIL': 'DETAIL_VIEW',
  'POST ADJUSTMENT': 'ADJUSTMENT',
};

export const recognise = (screen: string[]): ScreenName | null => TITLES[screen[0]?.trim() ?? ''] ?? null;

export type ScreenInput = { goal: ScreenName; screen: string[] } & { readonly __redacted: true };

export function buildScreenInput(screen: string[], goal: ScreenName, patient: Patient): ScreenInput {
  const rows = screen.map((row) => scrub(row, patient));
  while (rows.length && rows.at(-1) === '') rows.pop();
  return { goal, screen: rows } as ScreenInput;
}
