import { readFileSync } from 'node:fs';
import { SeedSchema } from '@relayrcm/domain';

export function loadSeed(path = new URL('../../../seed/claims.json', import.meta.url)) {
  return SeedSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}
