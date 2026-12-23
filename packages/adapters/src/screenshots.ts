import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright';

/**
 * Saves a screenshot with patient fields blacked out. Returns its hash, which names the file.
 * `located` are the patient fields the reader found, for pages that do not mark them.
 */
export async function saveMaskedScreenshot(page: Page, dir: string, located: Locator[] = []): Promise<string> {
  const mask = [page.locator('[data-pii]'), ...located];
  const png = await page.screenshot({ fullPage: true, mask, maskColor: '#000000' });
  const sha = createHash('sha256').update(png).digest('hex');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sha}.png`), png);
  return sha;
}
