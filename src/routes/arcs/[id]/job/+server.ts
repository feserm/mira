import { json } from '@sveltejs/kit';
import { db } from '$lib/server/db';
import { requireArcPageAccess } from '$lib/server/arc-page-access';
import { getLatestCiWait, getLatestJob } from '$lib/server/etl/queue';
import { toJobView, toReimportView } from '$lib/server/etl/job-view';
import type { RequestHandler } from './$types';

/** The page polls this while an import is queued or running, or a re-import after a write waits for the
 *  ARC's CI (W9). Same access rule as the page itself: the user must be able to read the ARC on
 *  PLANTdataHUB. */
export const GET: RequestHandler = async (event) => {
	const arcId = await requireArcPageAccess(event);
	const [job, wait] = await Promise.all([getLatestJob(db, arcId), getLatestCiWait(db, arcId)]);
	return json(
		{ job: toJobView(job), reimport: toReimportView(wait) },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
