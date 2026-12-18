/** What the worker runs for a claimed job (`scripts/worker.ts`): an import (`execute.ts`) or a wait for
 *  the ARC's CI after a write-back commit (`ci-wait.ts`). An import queued for a write (`commitSha` set)
 *  and every wait use the ARC's write credential first (`write-token.ts`); any other import runs as the
 *  user who started it (docs/etl-worker.md section 2). */
import type { EtlJob } from '$lib/server/db/schema';
import { checkCiWait } from './ci-wait';
import { executeJob } from './execute';
import type { JobStep } from './queue';
import type { JobOutcome } from './runner';
import { getWorkerAccessToken } from './worker-auth';
import { getWriteBackToken } from './write-token';

export function workerExecute(
	job: EtlJob,
	beginStep: (step: JobStep) => Promise<boolean>
): Promise<JobOutcome> {
	if (job.kind === 'await_ci')
		return checkCiWait(job, { getToken: () => getWriteBackToken(job.arcId, job.requestedBy) });
	return executeJob(job.kind, job.arcId, {
		userId: job.requestedBy,
		getToken: job.commitSha
			? async () => (await getWriteBackToken(job.arcId, job.requestedBy)).reveal()
			: () => getWorkerAccessToken(job.requestedBy),
		beginStep
	});
}
