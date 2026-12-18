/** The ETL job queue: plain functions over the `etl_job` table, no dependency beyond drizzle. The
 *  database is a parameter, so the web app, the worker and the tests (which use a throwaway database)
 *  share this code. All time arithmetic uses the database clock (`now()`), never the pod's, so clock
 *  skew between pods cannot expire a healthy lease. Design and failure modes: docs/etl-worker.md. */
import { and, desc, eq, inArray, lt, lte, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { etlJob, IMPORT_JOB_KINDS, roCrateStaging, type EtlJob } from '$lib/server/db/schema';

// Only the tables the queue touches, so tests can pass a plain drizzle instance.
type Db = PostgresJsDatabase<Record<string, unknown>>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type JobKind = EtlJob['kind'];
export type JobStep = NonNullable<EtlJob['currentStep']>;

/** Identifies one claim of one job. Every write by a running worker is fenced on it: if the job
 *  was reclaimed meanwhile, `attempts` has moved on and the old worker's writes match nothing. */
export type JobClaim = Pick<EtlJob, 'id' | 'arcId' | 'attempts'> & { workerId: string };

const ACTIVE = ['queued', 'running'] as const;

export type ImportJobKind = (typeof IMPORT_JOB_KINDS)[number];

/** The ARC's import jobs; a wait for the CI (`await_ci`) is none. */
const isImport = inArray(etlJob.kind, [...IMPORT_JOB_KINDS]);

export interface EnqueueInput {
	arcId: number;
	kind: ImportJobKind;
	requestedBy: string;
	maxAttempts?: number;
	/** the write-back commit this import is queued for (W9); see `etlJob.commitSha` */
	commitSha?: string;
}

/** Inserts an import job, or returns the ARC's already active (queued or running) import job. The
 *  partial unique index `etl_job_one_active_per_arc` makes this race-free: two concurrent callers get
 *  the same job. */
export async function enqueue(
	db: Db,
	input: EnqueueInput
): Promise<{ job: EtlJob; created: boolean }> {
	const [inserted] = await db
		.insert(etlJob)
		.values({
			arcId: input.arcId,
			kind: input.kind,
			requestedBy: input.requestedBy,
			commitSha: input.commitSha ?? null,
			...(input.maxAttempts ? { maxAttempts: input.maxAttempts } : {})
		})
		.onConflictDoNothing()
		.returning();
	if (inserted) return { job: inserted, created: true };

	const existing = await getActiveImport(db, input.arcId);
	// The active job finished between the insert and this select: try once more.
	if (!existing) return enqueue(db, input);
	return { job: existing, created: false };
}

/** The ARC's queued or running import, if any. */
export async function getActiveImport(db: Db, arcId: number): Promise<EtlJob | undefined> {
	const [job] = await db
		.select()
		.from(etlJob)
		.where(and(eq(etlJob.arcId, arcId), isImport, or(...ACTIVE.map((s) => eq(etlJob.state, s)))));
	return job;
}

/** The ARC's newest import job (what the ARC page shows as "the import"). */
export async function getLatestJob(db: Db, arcId: number): Promise<EtlJob | null> {
	const [job] = await db
		.select()
		.from(etlJob)
		.where(and(eq(etlJob.arcId, arcId), isImport))
		.orderBy(desc(etlJob.createdAt), desc(etlJob.id))
		.limit(1);
	return job ?? null;
}

/** Queues a wait for the CI of a write-back commit (W9). One per commit, never deduplicated against the
 *  ARC's import or other waits: each commit has its own pipeline. */
export async function enqueueCiWait(
	db: Db,
	input: { arcId: number; commitSha: string; requestedBy: string }
): Promise<EtlJob> {
	const [job] = await db
		.insert(etlJob)
		.values({
			arcId: input.arcId,
			kind: 'await_ci',
			requestedBy: input.requestedBy,
			commitSha: input.commitSha
		})
		.returning();
	return job;
}

/** The ARC's newest wait for the CI, for the ARC page. */
export async function getLatestCiWait(db: Db, arcId: number): Promise<EtlJob | null> {
	const [job] = await db
		.select()
		.from(etlJob)
		.where(and(eq(etlJob.arcId, arcId), eq(etlJob.kind, 'await_ci')))
		.orderBy(desc(etlJob.createdAt), desc(etlJob.id))
		.limit(1);
	return job ?? null;
}

const leaseFrom = (seconds: number) => sql`now() + make_interval(secs => ${seconds})`;

/** Claims the oldest due job: `queued`, or `running` with an expired lease (its worker died).
 *  `FOR UPDATE SKIP LOCKED` means concurrent claimers never block each other or get the same row. */
export async function claim(
	db: Db,
	workerId: string,
	leaseSeconds: number
): Promise<EtlJob | undefined> {
	return db.transaction(async (tx) => {
		const [next] = await tx
			.select({ id: etlJob.id })
			.from(etlJob)
			.where(
				or(
					and(eq(etlJob.state, 'queued'), lte(etlJob.runAfter, sql`now()`)),
					and(
						eq(etlJob.state, 'running'),
						lt(etlJob.leaseExpiresAt, sql`now()`),
						// An exhausted job is failed by reapExpired, not run again.
						lt(etlJob.attempts, etlJob.maxAttempts)
					)
				)
			)
			.orderBy(etlJob.createdAt)
			.limit(1)
			.for('update', { skipLocked: true });
		if (!next) return undefined;

		const [job] = await tx
			.update(etlJob)
			.set({
				state: 'running',
				attempts: sql`${etlJob.attempts} + 1`,
				lockedBy: workerId,
				leaseExpiresAt: leaseFrom(leaseSeconds),
				startedAt: sql`coalesce(${etlJob.startedAt}, now())`,
				currentStep: null,
				updatedAt: sql`now()`
			})
			.where(eq(etlJob.id, next.id))
			.returning();
		return job;
	});
}

const fenced = (c: JobClaim) =>
	and(
		eq(etlJob.id, c.id),
		eq(etlJob.state, 'running'),
		eq(etlJob.lockedBy, c.workerId),
		eq(etlJob.attempts, c.attempts)
	);

/** Extends the lease. `false` means the claim was lost (reclaimed by another worker, or the job was
 *  finished): the caller must stop working on it. */
export async function heartbeat(db: Db, c: JobClaim, leaseSeconds: number): Promise<boolean> {
	const rows = await db
		.update(etlJob)
		.set({ leaseExpiresAt: leaseFrom(leaseSeconds), updatedAt: sql`now()` })
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length > 0;
}

export async function setStep(db: Db, c: JobClaim, step: JobStep): Promise<boolean> {
	const rows = await db
		.update(etlJob)
		.set({ currentStep: step, updatedAt: sql`now()` })
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length > 0;
}

/** What a job may record about its own progress when it ends or waits (`await_ci`). */
export type JobProgress = Partial<Pick<EtlJob, 'pipelineId' | 'crateBuiltAt'>>;

export async function complete(db: Db, c: JobClaim, progress: JobProgress = {}): Promise<boolean> {
	const rows = await db
		.update(etlJob)
		.set({
			...progress,
			state: 'succeeded',
			error: null,
			currentStep: null,
			lockedBy: null,
			leaseExpiresAt: null,
			finishedAt: sql`now()`,
			updatedAt: sql`now()`
		})
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length > 0;
}

export type FailOutcome = 'retry' | 'failed' | 'lost';

/** Records a failure. A transient failure with attempts left puts the job back in the queue after
 *  `retryDelaySeconds x attempts`; anything else is final. */
export async function fail(
	db: Db,
	c: JobClaim,
	error: string,
	opts: { transient: boolean; retryDelaySeconds: number; progress?: JobProgress }
): Promise<FailOutcome> {
	const [row] = await db
		.select({ attempts: etlJob.attempts, maxAttempts: etlJob.maxAttempts })
		.from(etlJob)
		.where(fenced(c));
	if (!row) return 'lost';

	if (opts.transient && row.attempts < row.maxAttempts) {
		const rows = await db
			.update(etlJob)
			.set({
				...opts.progress,
				state: 'queued',
				error,
				lockedBy: null,
				leaseExpiresAt: null,
				runAfter: sql`now() + make_interval(secs => ${opts.retryDelaySeconds * row.attempts})`,
				updatedAt: sql`now()`
			})
			.where(fenced(c))
			.returning({ id: etlJob.id });
		return rows.length ? 'retry' : 'lost';
	}

	const rows = await db
		.update(etlJob)
		.set({
			...opts.progress,
			state: 'failed',
			error,
			lockedBy: null,
			leaseExpiresAt: null,
			finishedAt: sql`now()`,
			updatedAt: sql`now()`
		})
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length ? 'failed' : 'lost';
}

/** Puts a job that is waiting for something outside (the ARC's CI) back in the queue, due again in
 *  `seconds`. Like `release`, the attempt is not counted: attempts count failures, not checks. */
export async function snooze(
	db: Db,
	c: JobClaim,
	seconds: number,
	progress: JobProgress = {}
): Promise<boolean> {
	const rows = await db
		.update(etlJob)
		.set({
			...progress,
			state: 'queued',
			attempts: sql`${etlJob.attempts} - 1`,
			error: null,
			currentStep: null,
			lockedBy: null,
			leaseExpiresAt: null,
			runAfter: sql`now() + make_interval(secs => ${seconds})`,
			updatedAt: sql`now()`
		})
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length > 0;
}

/** Gives a job back (graceful shutdown). The attempt is not counted and no delay applies. */
export async function release(db: Db, c: JobClaim, note: string): Promise<boolean> {
	const rows = await db
		.update(etlJob)
		.set({
			state: 'queued',
			attempts: sql`${etlJob.attempts} - 1`,
			error: note,
			lockedBy: null,
			leaseExpiresAt: null,
			runAfter: sql`now()`,
			updatedAt: sql`now()`
		})
		.where(fenced(c))
		.returning({ id: etlJob.id });
	return rows.length > 0;
}

const STEP_COLUMNS = {
	extract: { status: 'extractStatus', error: 'extractError' },
	transform: { status: 'transformStatus', error: 'transformError' },
	load: { status: 'loadStatus', error: 'loadError' }
} as const;

/** Marks a step failed in `ro_crate_staging`. A no-op when the row does not exist yet (the first
 *  Extract never completed; the job row carries the error then). */
export async function markStagingStepFailed(
	db: Db | Tx,
	arcId: number,
	step: JobStep,
	message: string
): Promise<void> {
	const cols = STEP_COLUMNS[step];
	await db
		.update(roCrateStaging)
		.set({ [cols.status]: 'failed', [cols.error]: message })
		.where(eq(roCrateStaging.arcId, arcId));
}

/** Fails running jobs whose lease expired and whose attempts are used up (the worker died on its last
 *  attempt), and makes `ro_crate_staging` say so. Jobs with attempts left are reclaimed by `claim`. */
export async function reapExpired(db: Db): Promise<EtlJob[]> {
	return db.transaction(async (tx) => {
		const message = 'The worker running this import stopped responding. Please retry.';
		const reaped = await tx
			.update(etlJob)
			.set({
				state: 'failed',
				error: message,
				lockedBy: null,
				leaseExpiresAt: null,
				finishedAt: sql`now()`,
				updatedAt: sql`now()`
			})
			.where(
				and(
					eq(etlJob.state, 'running'),
					lt(etlJob.leaseExpiresAt, sql`now()`),
					sql`${etlJob.attempts} >= ${etlJob.maxAttempts}`
				)
			)
			.returning();
		for (const job of reaped) {
			if (job.currentStep) await markStagingStepFailed(tx, job.arcId, job.currentStep, message);
		}
		return reaped;
	});
}

/** Namespace for the per-ARC advisory lock, so it cannot collide with other users of advisory locks. */
const ARC_LOCK_NAMESPACE = 0x4d49; // "MI"

/** Serializes writers of one ARC's data. Transaction-scoped on purpose: released at commit/rollback,
 *  so it is safe with PgBouncer transaction pooling (a session-level lock is not). Call it as the
 *  first statement of the transaction. */
export async function lockArc(tx: Tx, arcId: number): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(${ARC_LOCK_NAMESPACE}, ${arcId})`);
}

/** Namespace of the per-ARC write lock (docs/write-back-plan.md W7), apart from `lockArc`: a commit into
 *  the ARC's repository never touches the BrAPI tables, so a write and a Load need not wait for each
 *  other, but two writes to one ARC must. */
const ARC_WRITE_LOCK_NAMESPACE = 0x4d57; // "MW"

/** Serializes the GitLab writes of one ARC, across pods. Transaction-scoped like `lockArc`; waits at most
 *  `waitMs` and then fails with SQLSTATE `55P03` (lock_not_available). Call it first in the transaction. */
export async function lockArcWrite(tx: Tx, arcId: number, waitMs: number): Promise<void> {
	await tx.execute(sql`select set_config('lock_timeout', ${`${waitMs}ms`}, true)`);
	await tx.execute(sql`select pg_advisory_xact_lock(${ARC_WRITE_LOCK_NAMESPACE}, ${arcId})`);
}
