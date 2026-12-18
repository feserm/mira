ALTER TYPE "public"."etl_job_kind" ADD VALUE 'await_ci';--> statement-breakpoint
DROP INDEX "etl_job_one_active_per_arc";--> statement-breakpoint
ALTER TABLE "ro_crate_staging" ADD COLUMN "crate_commit" text;--> statement-breakpoint
ALTER TABLE "etl_job" ADD COLUMN "commit_sha" text;--> statement-breakpoint
ALTER TABLE "etl_job" ADD COLUMN "pipeline_id" integer;--> statement-breakpoint
ALTER TABLE "etl_job" ADD COLUMN "crate_built_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "etl_job_one_active_per_arc" ON "etl_job" USING btree ("arc_id") WHERE "etl_job"."state" in ('queued', 'running') and "etl_job"."kind" in ('full', 'transform', 'load');