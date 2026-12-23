import { sql } from 'drizzle-orm';
import { bigserial, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

const time = (name: string) => timestamp(name, { withTimezone: true });

export const jobs = pgTable('jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  claimId: text('claim_id').notNull(),
  state: text('state').notNull().default('QUEUED'),
  data: jsonb('data').notNull().default({}),
  reason: text('reason'),
  /** A typed sign-in code, held only until the worker takes it. Empty means: look again. */
  mfaCode: text('mfa_code'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: time('available_at').notNull().defaultNow(),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: time('lease_expires_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('jobs_one_open_per_claim').on(t.claimId)
    .where(sql`state IN ('QUEUED','QUERY_PORTAL','QUERY_TERMINAL','ANALYZE_DENIAL','AWAITING_APPROVAL','EXECUTE_COMMIT','AWAITING_MFA')`),
]);

export const jobSteps = pgTable('job_steps', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  state: text('state').notNull(),
  attempt: integer('attempt').notNull(),
  outcome: text('outcome').notNull(),
  error: text('error'),
  startedAt: time('started_at').notNull(),
  finishedAt: time('finished_at').notNull().defaultNow(),
});

export const approvalRequests = pgTable('approval_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().unique().references(() => jobs.id),
  payload: jsonb('payload').notNull(),
  payloadHash: text('payload_hash').notNull(),
  claimHash: text('claim_hash').notNull(),
  status: text('status').notNull().default('PENDING'),
  decidedAt: time('decided_at'),
});

export const submissions = pgTable('submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  // Unique on the claim alone: once anything was submitted, no later job submits.
  claimId: text('claim_id').notNull().unique(),
  actionType: text('action_type').notNull(),
  reference: text('reference').notNull().unique(),
  createdAt: time('created_at').notNull().defaultNow(),
  confirmedAt: time('confirmed_at'),
});

export const auditLogs = pgTable('audit_logs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  at: time('at').notNull().defaultNow(),
  type: text('type').notNull(),
  data: jsonb('data').notNull(),
  screenshotSha256: text('screenshot_sha256'),
});
