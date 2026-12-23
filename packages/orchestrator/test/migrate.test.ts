import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { expect, test } from 'vitest';
import { createStore } from '../src/index.ts';
import { freshDatabase, sqlOn } from './db.ts';

test('migrating a slice 1 database keeps its jobs', async () => {
  const url = await freshDatabase('relay_migrate_test');
  const old = mkdtempSync(join(tmpdir(), 'relay-drizzle-'));
  cpSync(fileURLToPath(new URL('../drizzle', import.meta.url)), old, { recursive: true });
  const journalFile = join(old, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
  writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 2) }));
  const pool = new pg.Pool({ connectionString: url });
  await migrate(drizzle(pool), { migrationsFolder: old });
  await pool.end();
  await sqlOn(url, "INSERT INTO jobs (claim_id, state) VALUES ('CLM-1', 'AWAITING_APPROVAL')");

  const store = createStore(url);
  await store.migrate();
  expect(await store.listJobs()).toMatchObject([{ claimId: 'CLM-1', state: 'AWAITING_APPROVAL' }]);
  const index = await sqlOn(url, "SELECT indexdef FROM pg_indexes WHERE indexname = 'jobs_one_open_per_claim'");
  expect(index.rows[0].indexdef).toContain('AWAITING_MFA');
  expect((await sqlOn(url, 'SELECT mfa_code FROM jobs')).rows).toEqual([{ mfa_code: null }]);
  await store.close();
});
