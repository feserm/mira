import type { EtlJob } from '$lib/server/db/schema';
import type { JobView } from '$lib/types/etl';
import type { ReimportView } from '$lib/types/write-back';

export function toJobView(job: EtlJob | null): JobView | null {
	if (!job) return null;
	return {
		id: job.id,
		kind: job.kind,
		state: job.state,
		currentStep: job.currentStep,
		attempts: job.attempts,
		maxAttempts: job.maxAttempts,
		error: job.error,
		createdAt: job.createdAt.toISOString(),
		finishedAt: job.finishedAt?.toISOString() ?? null
	};
}

/** What the ARC page shows of a wait for the CI after a write (`await_ci`, docs/write-back-plan.md W9). */
export function toReimportView(job: EtlJob | null): ReimportView | null {
	if (job?.kind !== 'await_ci' || !job.commitSha) return null;
	const state =
		job.state === 'succeeded'
			? 'done'
			: job.state === 'failed'
				? 'failed'
				: job.crateBuiltAt
					? 'importing'
					: 'waiting';
	return {
		commit: job.commitSha,
		state,
		// a queued wait keeps the error of a check that will be retried: show it only once it is final
		message: state === 'failed' ? job.error : null,
		since: job.createdAt.toISOString(),
		finishedAt: job.finishedAt?.toISOString() ?? null
	};
}
