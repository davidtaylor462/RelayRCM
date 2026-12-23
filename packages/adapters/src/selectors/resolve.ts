import type { Locator, Page } from 'playwright';
import type { ModelClient } from '../model/client.ts';
import { checkLabel, labelFits } from './checks.ts';
import { outline } from './outline.ts';
import { buildRepairInput, PortalChangedError, repair, type OnRepair, type RepairPage, type Wanted } from './repair.ts';

export type Need = Wanted & { known: Locator };
/** `repaired` is set when the element was located by a repair. */
export type Found = { locator: Locator; repaired: boolean };

/** Code selectors first. Everything they miss on a page goes to the model in one call. */
export async function resolve(
  scope: Page | Locator, page: RepairPage, needs: Need[], model: ModelClient | undefined, onRepair: OnRepair,
): Promise<Map<string, Found>> {
  const at = new Map<string, Found>();
  const missing: Wanted[] = [];
  for (const { known, ...wanted } of needs) {
    if ((await known.count()) === 1) at.set(wanted.field, { locator: known, repaired: false });
    else missing.push(wanted);
  }
  if (missing.length === 0) return at;

  const entries = await outline(scope);
  const chosen = await repair(buildRepairInput(page, missing, entries), model, onRepair);
  for (const [field, index] of chosen) {
    const { kind, label, locator } = entries[index]!;
    // The model's pick must fit the field, and be the only thing on the page that does.
    checkLabel(field, label);
    if (entries.filter((e) => e.kind === kind && labelFits(field, e.label)).length > 1) {
      throw new PortalChangedError(`more than one label on the page could be the ${field} field`);
    }
    at.set(field, { locator, repaired: true });
  }
  return at;
}
