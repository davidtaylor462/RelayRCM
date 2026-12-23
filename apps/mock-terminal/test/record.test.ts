import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import type { ModelClient } from '../../../packages/adapters/src/model/client.ts';
import { recordScreens } from '../../../scripts/record-screens.ts';

const reader: ModelClient = {
  mode: 'live',
  run: async ({ input }) => {
    const { goal, screen } = input as { goal: string; screen: string[] };
    const output = screen.join('\n').includes('CLM LOOKUP')
      ? { screen: 'CLAIM_SEARCH', keys: ['CLAIM_ID', 'ENTER'] }
      : { screen: 'MENU', keys: [goal === 'ADJUSTMENT' ? '2' : '1', 'ENTER'] };
    return { ok: true, output: output as never, model: 'fake' };
  },
};
const committed = fileURLToPath(new URL('../../../packages/adapters/fixtures/replay/screen', import.meta.url));

test('records exactly the screens that replay will ask for', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-screens-'));
  const results = await recordScreens({ client: reader, dir });
  expect(results.map((r) => r.outcome)).toEqual(['recorded', 'recorded', 'recorded']);
  expect((await readdir(join(dir, 'screen'))).sort()).toEqual((await readdir(committed)).sort());
});

test('refuses to record from a replay client', async () => {
  await expect(recordScreens({ client: { ...reader, mode: 'replay' }, dir: tmpdir() })).rejects.toThrow('live');
});
