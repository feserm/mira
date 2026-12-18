import { sql } from 'drizzle-orm';
import {
	pgTable,
	pgEnum,
	uuid,
	integer,
	text,
	timestamp,
	uniqueIndex,
	index
} from 'drizzle-orm/pg-core';
import { user } from '../auth/schema';

/** `full`, `transform` and `load` import an ARC (docs/etl-worker.md). `await_ci` is no import: after a
 *  write-back commit it waits for the ARC's CI to rebuild the RO-Crate, then queues a `full` import
 *  (docs/write-back-plan.md W9, `etl/ci-wait.ts`). Several can wait for one ARC, beside its import. */
export const etlJobKind = pgEnum('etl_job_kind', ['full', 'transform', 'load', 'await_ci']);
/** The kinds that import, of which an ARC has at most one active job. */
export const IMPORT_JOB_KINDS = ['full', 'transform', 'load'] as const;
export const etlJobState = pgEnum('etl_job_state', ['queued', 'running', 'succeeded', 'failed']);
export const etlJobStep = pgEnum('etl_job_step', ['extract', 'transform', 'load']);

/** One row per requested import. Claimed by the worker with FOR UPDATE SKIP LOCKED; see
 *  docs/etl-worker.md. Deliberately no foreign key to ro_crate_staging: the staging row does not
 *  exist until the first Extract succeeds. */
export const etlJob = pgTable(
	'etl_job',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		arcId: integer('arc_id').notNull(),
		kind: etlJobKind('kind').notNull(),
		requestedBy: text('requested_by')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		state: etlJobState('state').notNull().default('queued'),
		currentStep: etlJobStep('current_step'),
		attempts: integer('attempts').notNull().default(0),
		maxAttempts: integer('max_attempts').notNull().default(3),
		// A queued job is not claimed before this time (retry backoff).
		runAfter: timestamp('run_after', { withTimezone: true }).defaultNow().notNull(),
		lockedBy: text('locked_by'),
		leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
		// Last failure. Kept on a queued row that is waiting for a retry.
		error: text('error'),
		// The write-back commit this job is about (W9): for `await_ci`, the commit whose CI it waits for;
		// for `full`, the commit it was queued for (it then extracts with the ARC's write credential).
		// Null for an import someone started.
		commitSha: text('commit_sha'),
		// `await_ci` only: the commit's pipeline once found, and when its RO-Crate job was seen to succeed.
		pipelineId: integer('pipeline_id'),
		crateBuiltAt: timestamp('crate_built_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
		startedAt: timestamp('started_at', { withTimezone: true }),
		finishedAt: timestamp('finished_at', { withTimezone: true }),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
	},
	(table) => [
		// At most one active import per ARC: a second request is deduplicated to the existing job. Waits
		// for the CI (`await_ci`) are not imports and are left out. The kinds are spelled out, not
		// `<> 'await_ci'`: Postgres refuses a new enum value in the transaction that adds it.
		uniqueIndex('etl_job_one_active_per_arc')
			.on(table.arcId)
			.where(
				sql`${table.state} in ('queued', 'running') and ${table.kind} in ('full', 'transform', 'load')`
			),
		index('etl_job_arc_created_idx').on(table.arcId, table.createdAt, table.id)
	]
);

export type EtlJob = typeof etlJob.$inferSelect;
