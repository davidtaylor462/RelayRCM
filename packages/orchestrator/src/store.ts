import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashOf, type ActionType, type JobState, type Payload } from '@relayrcm/domain';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import {
  AlreadySubmittedError, IllegalTransitionError, LeaseLostError, OpenJobExistsError, StaleApprovalError,
  StaleCodeError,
} from './errors.ts';
import { approvalRequests, auditLogs, jobSteps, jobs, submissions } from './schema.ts';

export type Job = {
  id: string; claimId: string; state: JobState; data: Record<string, unknown>; reason: string | null; attempts: number;
};
export type LeasedJob = Job & { leaseToken: string };
export type Approval = {
  id: string; jobId: string; payload: Payload; payloadHash: string; claimHash: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED'; decidedAt: Date | null;
};
export type Submission = { jobId: string; actionType: ActionType; reference: string; confirmedAt: Date | null };
export type TimelineEntry = { id: number; at: Date; type: string; data: unknown; screenshotSha256: string | null };
export type StepRecord = { state: JobState; attempt: number; outcome: 'ok' | 'error'; error?: string; startedAt: Date };

/** Moves a worker may make. Leaving AWAITING_APPROVAL is only possible through decide(). */
const ALLOWED: Partial<Record<JobState, JobState[]>> = {
  QUEUED: ['QUERY_PORTAL', 'FAILED', 'NEEDS_REVIEW'],
  QUERY_PORTAL: ['QUERY_TERMINAL', 'COMPLETED', 'FAILED', 'NEEDS_REVIEW', 'AWAITING_MFA'],
  QUERY_TERMINAL: ['ANALYZE_DENIAL', 'FAILED', 'NEEDS_REVIEW'],
  ANALYZE_DENIAL: ['AWAITING_APPROVAL', 'FAILED', 'NEEDS_REVIEW', 'AWAITING_MFA'],
  EXECUTE_COMMIT: ['COMPLETED', 'NEEDS_REVIEW', 'AWAITING_MFA'],
  AWAITING_MFA: ['AWAITING_MFA', 'QUERY_PORTAL', 'ANALYZE_DENIAL', 'EXECUTE_COMMIT', 'NEEDS_REVIEW'],
};

export interface Store {
  createJob(claimId: string): Promise<Job>;
  leaseNext(leaseMs: number): Promise<LeasedJob | null>;
  renewLease(job: LeasedJob, leaseMs: number): Promise<boolean>;
  transition(job: LeasedJob, to: JobState, patch?: { data?: object; reason?: string }): Promise<void>;
  retryLater(job: LeasedJob, delayMs: number, error: string): Promise<void>;
  saveData(job: LeasedJob, patch: object): Promise<void>;
  requestApproval(job: LeasedJob, req: { payload: Payload; claimHash: string; data?: object }): Promise<void>;
  decide(approvalId: string, payloadHash: string, decision: 'APPROVED' | 'REJECTED'): Promise<void>;
  recordSubmission(job: LeasedJob, actionType: ActionType): Promise<{ reference: string }>;
  /** Hands a typed sign-in code to a job waiting on that challenge. */
  submitCode(jobId: string, challengeId: string, code: string): Promise<void>;
  /** Reads the code and erases it in one step. */
  takeCode(job: LeasedJob): Promise<string | null>;
  /** Lets every job waiting on a challenge look again at how it went. */
  wakeWaiting(challengeId: string): Promise<void>;
  getSubmission(claimId: string): Promise<Submission | null>;
  confirmSubmission(reference: string): Promise<void>;
  audit(jobId: string, type: string, data: object, screenshotSha256?: string): Promise<void>;
  recordStep(jobId: string, step: StepRecord): Promise<void>;
  getJob(id: string): Promise<Job | null>;
  listJobs(): Promise<Job[]>;
  getTimeline(jobId: string): Promise<TimelineEntry[]>;
  getApproval(jobId: string): Promise<Approval | null>;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

const isUniqueViolation = (e: unknown) =>
  (e as { code?: string }).code === '23505' || (e as { cause?: { code?: string } }).cause?.code === '23505';

const fromNow = (ms: number) => sql`now() + ${ms} * interval '1 millisecond'`;

const toJob = (r: typeof jobs.$inferSelect): Job => ({
  id: r.id, claimId: r.claimId, state: r.state as JobState,
  data: r.data as Record<string, unknown>, reason: r.reason, attempts: r.attempts,
});

export function createStore(databaseUrl: string): Store {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  // An idle connection dropped by the server must not take the process down.
  pool.on('error', () => {});
  const db = drizzle(pool);
  type Tx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

  const holds = (job: LeasedJob) => and(eq(jobs.id, job.id), eq(jobs.leaseToken, job.leaseToken));

  /** Writes a state change and releases the lease, only if the caller still holds it. */
  async function move(tx: Tx, job: LeasedJob, to: JobState, patch: { data?: object; reason?: string }) {
    if (!ALLOWED[job.state]?.includes(to)) throw new IllegalTransitionError(`${job.state} -> ${to}`);
    const rows = await tx.update(jobs).set({
      state: to,
      data: { ...job.data, ...patch.data },
      reason: patch.reason ?? null,
      attempts: 0,
      availableAt: sql`now()`,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: sql`now()`,
      // A code typed while the job stays paused is kept; one left over from a pause that ended is not.
      ...(to === 'AWAITING_MFA' ? {} : { mfaCode: null }),
    }).where(and(holds(job), eq(jobs.state, job.state))).returning({ id: jobs.id });
    if (rows.length === 0) throw new LeaseLostError(job.id);
    await tx.insert(auditLogs).values({
      jobId: job.id, type: 'transition', data: { from: job.state, to, reason: patch.reason ?? null },
    });
  }

  return {
    async createJob(claimId) {
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx.insert(jobs).values({ claimId }).returning();
          await tx.insert(auditLogs).values({ jobId: row!.id, type: 'created', data: { claimId } });
          return toJob(row!);
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw new OpenJobExistsError(claimId);
        throw e;
      }
    },

    async leaseNext(leaseMs) {
      const token = randomUUID();
      const [row] = await db.update(jobs)
        .set({ leaseToken: token, leaseExpiresAt: fromNow(leaseMs), attempts: sql`${jobs.attempts} + 1` })
        .where(sql`${jobs.id} = (
          SELECT id FROM jobs
          WHERE (state IN ('QUEUED','QUERY_PORTAL','QUERY_TERMINAL','ANALYZE_DENIAL','EXECUTE_COMMIT')
              OR (state = 'AWAITING_MFA' AND mfa_code IS NOT NULL))
            AND available_at <= now()
            AND (lease_expires_at IS NULL OR lease_expires_at < now())
          ORDER BY available_at, created_at
          FOR UPDATE SKIP LOCKED
          LIMIT 1)`)
        .returning();
      return row ? { ...toJob(row), leaseToken: token } : null;
    },

    async renewLease(job, leaseMs) {
      const rows = await db.update(jobs).set({ leaseExpiresAt: fromNow(leaseMs) })
        .where(holds(job)).returning({ id: jobs.id });
      return rows.length === 1;
    },

    transition: (job, to, patch = {}) =>
      db.transaction(async (tx) => {
        // AWAITING_APPROVAL needs an approval row; requestApproval() is the only way in.
        if (to === 'AWAITING_APPROVAL') throw new IllegalTransitionError('use requestApproval');
        await move(tx, job, to, patch);
      }),

    async retryLater(job, delayMs, error) {
      await db.transaction(async (tx) => {
        const rows = await tx.update(jobs)
          .set({ availableAt: fromNow(delayMs), leaseToken: null, leaseExpiresAt: null, updatedAt: sql`now()` })
          .where(holds(job)).returning({ id: jobs.id });
        if (rows.length === 0) throw new LeaseLostError(job.id);
        await tx.insert(auditLogs).values({ jobId: job.id, type: 'retry', data: { error, delayMs } });
      });
    },

    async saveData(job, patch) {
      const rows = await db.update(jobs).set({ data: { ...job.data, ...patch }, updatedAt: sql`now()` })
        .where(holds(job)).returning({ id: jobs.id });
      if (rows.length === 0) throw new LeaseLostError(job.id);
      // Keeps the caller's copy current, so a later transition does not overwrite what was saved.
      Object.assign(job.data, patch);
    },

    requestApproval: (job, req) =>
      db.transaction(async (tx) => {
        await move(tx, job, 'AWAITING_APPROVAL', { data: req.data });
        await tx.insert(approvalRequests).values({
          jobId: job.id, payload: req.payload, payloadHash: hashOf(req.payload), claimHash: req.claimHash,
        });
      }),

    decide: (approvalId, payloadHash, decision) =>
      db.transaction(async (tx) => {
        // The status condition makes a second decision match no row.
        const [approval] = await tx.update(approvalRequests)
          .set({ status: decision, decidedAt: sql`now()` })
          .where(and(
            eq(approvalRequests.id, approvalId),
            eq(approvalRequests.payloadHash, payloadHash),
            eq(approvalRequests.status, 'PENDING'),
          )).returning();
        if (!approval) throw new StaleApprovalError(approvalId);
        const to: JobState = decision === 'APPROVED' ? 'EXECUTE_COMMIT' : 'REJECTED';
        const rows = await tx.update(jobs)
          .set({ state: to, attempts: 0, availableAt: sql`now()`, updatedAt: sql`now()` })
          .where(and(eq(jobs.id, approval.jobId), eq(jobs.state, 'AWAITING_APPROVAL')))
          .returning({ id: jobs.id });
        if (rows.length === 0) throw new StaleApprovalError(approvalId);
        await tx.insert(auditLogs).values({
          jobId: approval.jobId, type: 'decision', data: { decision, payloadHash, to },
        });
      }),

    async recordSubmission(job, actionType) {
      const reference = `RLY-${randomUUID()}`;
      try {
        await db.transaction(async (tx) => {
          const held = await tx.select({ id: jobs.id }).from(jobs).where(holds(job)).for('update');
          if (held.length === 0) throw new LeaseLostError(job.id);
          await tx.insert(submissions).values({ jobId: job.id, claimId: job.claimId, actionType, reference });
          await tx.insert(auditLogs).values({ jobId: job.id, type: 'submission_intent', data: { actionType, reference } });
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw new AlreadySubmittedError(job.claimId);
        throw e;
      }
      return { reference };
    },

    async submitCode(jobId, challengeId, code) {
      const saving = db.transaction(async (tx) => {
        const rows = await tx.update(jobs)
          .set({ mfaCode: code, availableAt: sql`now()`, updatedAt: sql`now()` })
          .where(and(
            eq(jobs.id, jobId),
            eq(jobs.state, 'AWAITING_MFA'),
            sql`${jobs.data}->'mfa'->>'challengeId' = ${challengeId}`,
            sql`coalesce(${jobs.mfaCode}, '') = ''`,
          )).returning({ id: jobs.id });
        if (rows.length === 0) throw new StaleCodeError(jobId);
        await tx.insert(auditLogs).values({ jobId, type: 'code_entered', data: {} });
      });
      await saving.catch((e) => {
        if (e instanceof StaleCodeError) throw e;
        // A database error quotes the values of the statement, and one of them is the code.
        throw new Error('the sign-in code could not be saved');
      });
    },

    takeCode: (job) =>
      db.transaction(async (tx) => {
        const [row] = await tx.select({ code: jobs.mfaCode }).from(jobs).where(holds(job)).for('update');
        if (!row) throw new LeaseLostError(job.id);
        await tx.update(jobs).set({ mfaCode: null }).where(eq(jobs.id, job.id));
        return row.code;
      }),

    async wakeWaiting(challengeId) {
      await db.update(jobs).set({ mfaCode: '', availableAt: sql`now()` }).where(and(
        eq(jobs.state, 'AWAITING_MFA'),
        sql`${jobs.data}->'mfa'->>'challengeId' = ${challengeId}`,
        sql`${jobs.mfaCode} IS NULL`,
      ));
    },

    async getSubmission(claimId) {
      const [r] = await db.select().from(submissions).where(eq(submissions.claimId, claimId));
      return r ? { jobId: r.jobId, actionType: r.actionType as ActionType, reference: r.reference, confirmedAt: r.confirmedAt } : null;
    },

    async confirmSubmission(reference) {
      await db.update(submissions).set({ confirmedAt: sql`now()` }).where(eq(submissions.reference, reference));
    },

    async audit(jobId, type, data, screenshotSha256) {
      await db.insert(auditLogs).values({ jobId, type, data, screenshotSha256 });
    },

    async recordStep(jobId, step) {
      await db.insert(jobSteps).values({ jobId, ...step });
    },

    async getJob(id) {
      const [r] = await db.select().from(jobs).where(eq(jobs.id, id));
      return r ? toJob(r) : null;
    },

    async listJobs() {
      return (await db.select().from(jobs).orderBy(desc(jobs.createdAt))).map(toJob);
    },

    async getTimeline(jobId) {
      return db.select({
        id: auditLogs.id, at: auditLogs.at, type: auditLogs.type, data: auditLogs.data,
        screenshotSha256: auditLogs.screenshotSha256,
      }).from(auditLogs).where(eq(auditLogs.jobId, jobId)).orderBy(asc(auditLogs.id));
    },

    async getApproval(jobId) {
      const [r] = await db.select().from(approvalRequests).where(eq(approvalRequests.jobId, jobId));
      return (r as Approval | undefined) ?? null;
    },

    migrate: () => migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) }),
    close: () => pool.end(),
  };
}
