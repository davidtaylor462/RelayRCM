import pg from 'pg';

const base = process.env.TEST_DATABASE_URL ?? 'postgres://relay:relay@127.0.0.1:55432/relay';

/** A fresh, empty database for one test file. */
export async function freshDatabase(name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function sqlOn(url: string, text: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}

export const truncate = (url: string) =>
  sqlOn(url, 'TRUNCATE jobs, job_steps, approval_requests, submissions, audit_logs CASCADE');

export const expireLeases = (url: string) =>
  sqlOn(url, "UPDATE jobs SET lease_expires_at = now() - interval '1 second', available_at = now() WHERE lease_token IS NOT NULL");
