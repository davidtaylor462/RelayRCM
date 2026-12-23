import type { Locator, Page } from 'playwright';
import { isUsable, type Kind } from './repair.ts';

export type Entry = { kind: Kind; label: string; locator: Locator };

/** An element's own words, without those of the control inside it. */
const ownText = (element: Locator) =>
  element.evaluate((el) =>
    [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim());

/**
 * What a page offers for a repair: each entry's label, and the locator it stands for.
 * Only labels that may be sent are listed, so positions match those in the model's input.
 */
export async function outline(scope: Page | Locator): Promise<Entry[]> {
  const found: Entry[] = [];
  for (const dt of await scope.locator('dt').all()) {
    found.push({ kind: 'value', label: await ownText(dt), locator: dt.locator('xpath=following-sibling::dd[1]') });
  }
  // Only cells of a plain heading row: a caption cell, or a row header, can hold a patient's name.
  for (const th of await scope.locator('thead tr:not(:has(td)) > th:not([colspan])').all()) {
    found.push({ kind: 'column', label: await ownText(th), locator: th });
  }
  for (const label of await scope.locator('label').all()) {
    const control = label.locator('input, textarea');
    if ((await control.count()) !== 1) continue;
    const kind = (await control.evaluate((el) => el.tagName)) === 'TEXTAREA' ? 'textarea' : 'input';
    found.push({ kind, label: await ownText(label), locator: control });
  }
  return found.filter((entry) => isUsable(entry.label));
}
