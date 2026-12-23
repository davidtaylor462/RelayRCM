import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';

/** Saves a screenshot with patient fields blacked out. Returns its hash, which names the file. */
export async function saveMaskedScreenshot(page: Page, dir: string): Promise<string> {
  const png = await page.screenshot({ fullPage: true, mask: [page.locator('[data-pii]')], maskColor: '#000000' });
  const sha = createHash('sha256').update(png).digest('hex');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sha}.png`), png);
  return sha;
}
