/**
 * The PLANTdataHUB token of a job that follows a write-back commit (docs/write-back-plan.md W9): the wait
 * for the ARC's CI, and the import it queues. Those jobs are started by a write through an API token, and
 * the token's owner may not have signed in to MIRA for a while, so their login is the fallback, not the
 * first choice: the ARC's own write credential (its project service account, Developer or more, so it may
 * read the pipelines, the repository and the RO-Crate package) comes first. This needs
 * `WRITE_CREDENTIAL_KEY` in the worker (docs/etl-worker.md).
 */
import { resolveWriteCredential } from '$lib/server/write/credential';
import { Secret } from '$lib/server/write/secret';
import { TokenError } from './errors';
import { getWorkerAccessToken } from './worker-auth';

export const NO_WRITE_BACK_TOKEN =
	"Neither the ARC's write credential nor the PLANTdataHUB login of the user who wrote could be used. Store a valid write credential on this page (or sign in again), then start the import here.";

/** The ARC's write credential if it is stored, readable and not expired; else the login of `userId`. */
export async function getWriteBackToken(
	arcId: number,
	userId: string,
	now = new Date()
): Promise<Secret> {
	const outcome = await resolveWriteCredential(arcId);
	if (outcome.kind === 'found' && outcome.credential.expiresAt > now)
		return outcome.credential.secret;
	try {
		return new Secret(await getWorkerAccessToken(userId));
	} catch (e) {
		if (e instanceof TokenError) throw new TokenError(NO_WRITE_BACK_TOKEN);
		throw e;
	}
}
