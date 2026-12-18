/**
 * After a write-back commit: wait for the ARC's CI to rebuild the RO-Crate, then make sure an import
 * reads it (docs/write-back-plan.md W9, ADR 0007 section 7). One `etl_job` of kind `await_ci` per commit,
 * queued by `POST /observations`. Every claim of it is **one check**: it asks PLANTdataHUB once and either
 * finishes or goes back to the queue, due again later (`again`), so waiting holds no worker slot, and a
 * restart, a rollout or a lost lease only means the next claim checks again (`queue.snooze`).
 *
 * A check:
 *   1. until the crate is built: find the commit's pipeline (`ci.ts`), read its `ARC RO-Crate` job.
 *      `success`: the crate is built (recorded on the job), go on. `failed`, `canceled`, `skipped`, or a
 *      pipeline that ended without that job: the wait fails. Still running after `timeoutSeconds` from the
 *      commit: the wait fails (`ci-timeout`). Failures go into the ARC's write report and the ARC page.
 *   2. once the crate is built: does what MIRA last extracted (`ro_crate_staging.crate_commit`) already
 *      contain the commit (`merge_base`)? Then nothing is queued. Else queue a `full` import (`enqueue`). It returns the
 *      ARC's active import if there is one: a **queued** `full` import has not extracted yet, so it reads
 *      the new crate, and the wait is done. A **running** import (or a queued `transform`/`load`, which
 *      does not extract) may have read the crate from before the commit: the wait checks again once it
 *      has ended, and queues another import if the crate it read is still older than the commit.
 *
 * So two writes in a row queue one import, an import already at the commit queues none, and a re-run of
 * the CI job changes nothing (the wait reads the newest run of the job; an Extract is idempotent).
 */
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { roCrateStaging, type EtlJob } from '$lib/server/db/schema';
import { recordWriteReport } from '$lib/server/write/report';
import type { Secret } from '$lib/server/write/secret';
import { containsCommit, crateJobState, CRATE_JOB, findPipeline, isFinished } from './ci';
import { enqueue, type JobProgress } from './queue';
import type { JobOutcome } from './runner';

/** How long after the commit the CI may take before the wait gives up (the measured pipeline: < 1 min). */
export const CI_TIMEOUT_SECONDS = 600;

/** While waiting for an import that is running, check again this often. */
const IMPORT_RECHECK_SECONDS = 10;

/** Backoff while the CI runs: a quarter of the time waited so far, between 5 and 30 seconds. */
export function backoffSeconds(waitedSeconds: number): number {
	return Math.min(30, Math.max(5, Math.round(waitedSeconds / 4)));
}

export interface CiWaitOptions {
	/** The token for PLANTdataHUB (`write-token.ts`), fetched only when a check needs it. */
	getToken: () => Promise<Secret>;
	timeoutSeconds?: number;
	now?: Date;
}

const short = (sha: string) => sha.slice(0, 8);

/** The fix every CI failure gets on the ARC page. */
const IMPORT_BY_HAND =
	"Once the ARC's CI has built the RO-Crate (after a fix, a new push), start the import on the ARC's page in MIRA.";

async function failed(
	job: EtlJob,
	kind: 'ci-failed' | 'ci-timeout',
	message: string,
	progress: JobProgress = {}
): Promise<JobOutcome> {
	const text = `${message} ${IMPORT_BY_HAND}`;
	await recordWriteReport(job.arcId, [{ kind, message: text }]);
	return { ok: false, error: text, transient: false, progress };
}

export async function checkCiWait(job: EtlJob, opts: CiWaitOptions): Promise<JobOutcome> {
	const commit = job.commitSha;
	if (job.kind !== 'await_ci' || !commit)
		return { ok: false, error: 'Not a wait for a commit.', transient: false };
	const now = opts.now ?? new Date();
	const timeout = opts.timeoutSeconds ?? CI_TIMEOUT_SECONDS;
	const waited = (now.getTime() - job.createdAt.getTime()) / 1000;
	const minutes = Math.round(timeout / 60);
	let token: Secret | undefined;
	const tokenOnce = async () => (token ??= await opts.getToken());

	let progress: JobProgress = {};
	if (!job.crateBuiltAt) {
		const pipeline = job.pipelineId
			? { id: job.pipelineId }
			: await findPipeline(job.arcId, commit, await tokenOnce());
		if (!pipeline) {
			if (waited >= timeout)
				return failed(
					job,
					'ci-timeout',
					`No CI pipeline started for commit ${short(commit)} within ${minutes} minutes, so the ARC's RO-Crate was not rebuilt and MIRA did not import the write.`,
					progress
				);
			return { ok: true, again: { afterSeconds: backoffSeconds(waited) } };
		}
		progress = { pipelineId: pipeline.id };

		const state = await crateJobState(job.arcId, pipeline.id, await tokenOnce());
		const where = state.job?.webUrl ?? state.pipeline.webUrl;
		const at = where ? ` (${where})` : '';
		if (!state.job) {
			if (isFinished(state.pipeline.status))
				return failed(
					job,
					'ci-failed',
					`The ARC's CI pipeline for commit ${short(commit)}${at} has no job "${CRATE_JOB}", so the RO-Crate was not rebuilt and MIRA did not import the write.`,
					progress
				);
		} else if (state.job.status === 'success') {
			progress.crateBuiltAt = now;
		} else if (isFinished(state.job.status)) {
			return failed(
				job,
				'ci-failed',
				`The ARC's CI job "${CRATE_JOB}" ${state.job.status === 'failed' ? 'failed' : `was ${state.job.status}`} for commit ${short(commit)}${at}, so the RO-Crate was not rebuilt and MIRA did not import the write. The job's log says why.`,
				progress
			);
		}
		if (!progress.crateBuiltAt) {
			if (waited >= timeout)
				return failed(
					job,
					'ci-timeout',
					`The ARC's CI did not rebuild the RO-Crate for commit ${short(commit)} within ${minutes} minutes${at}; job "${CRATE_JOB}" is ${state.job?.status ?? 'not created yet'}. MIRA did not import the write.`,
					progress
				);
			return { ok: true, again: { afterSeconds: backoffSeconds(waited) }, progress };
		}
	}

	// The crate is built. Does MIRA have it, or will an import read it?
	const [staging] = await db
		.select({ crateCommit: roCrateStaging.crateCommit })
		.from(roCrateStaging)
		.where(eq(roCrateStaging.arcId, job.arcId));
	// A running import cannot make this older: it started after the import that stored this commit ended.
	if (
		staging?.crateCommit &&
		(await containsCommit(job.arcId, staging.crateCommit, commit, await tokenOnce()))
	)
		return { ok: true, progress };

	const queued = await enqueue(db, {
		arcId: job.arcId,
		kind: 'full',
		requestedBy: job.requestedBy,
		commitSha: commit
	});
	if (queued.created || (queued.job.state === 'queued' && queued.job.kind === 'full'))
		return { ok: true, progress };
	return { ok: true, again: { afterSeconds: IMPORT_RECHECK_SECONDS }, progress };
}
