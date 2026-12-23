DROP INDEX "jobs_one_open_per_claim";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "mfa_code" text;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_open_per_claim" ON "jobs" USING btree ("claim_id") WHERE state IN ('QUEUED','QUERY_PORTAL','QUERY_TERMINAL','ANALYZE_DENIAL','AWAITING_APPROVAL','EXECUTE_COMMIT','AWAITING_MFA');