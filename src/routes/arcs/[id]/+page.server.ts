import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	roCrateStaging,
	type WriteBlockedFile,
	type WriteReportEntry
} from '$lib/server/db/schema';
import { config } from '$lib/server/env';
import { getArc } from '$lib/server/plantdatahub';
import { getAccessToken } from '$lib/server/plantdatahub-token';
import { resolveArcId } from '$lib/server/brapi/arc';
import { requireArcPageAccess } from '$lib/server/arc-page-access';
import { enqueue, getLatestCiWait, getLatestJob, type ImportJobKind } from '$lib/server/etl/queue';
import { toJobView, toReimportView } from '$lib/server/etl/job-view';
import { TokenError } from '$lib/server/etl/errors';
import { getWorkerAccessToken } from '$lib/server/etl/worker-auth';
import {
	checkWriteReadiness,
	removeWriteCredential,
	storeWriteCredential
} from '$lib/server/write/credential';
import { ACCESS_LEVEL, GitlabUnavailable, userIsMaintainer } from '$lib/server/write/gitlab-checks';
import { blockedFileFix } from '$lib/server/write/gitlab';
import { Secret } from '$lib/server/write/secret';
import type { GitlabProjectDetail } from '$lib/types/gitlab';
import type { WriteBackPanel } from '$lib/types/write-back';
import type { Actions, PageServerLoad } from './$types';

/** Role shown by the project as the user sees it. Only decides whether the form is shown. */
function looksLikeMaintainer(arc: GitlabProjectDetail): boolean {
	const levels = [arc.permissions?.project_access, arc.permissions?.group_access].map(
		(a) => a?.access_level ?? 0
	);
	return Math.max(...levels) >= ACCESS_LEVEL.maintainer;
}

async function writeBackPanel(
	arcId: number,
	arc: GitlabProjectDetail,
	staging: { writeBlockedFiles: WriteBlockedFile[]; writeReport: WriteReportEntry[] } | undefined
): Promise<WriteBackPanel> {
	const imported = Boolean(staging);
	const panel: WriteBackPanel = {
		enabled: Boolean(config.writeBack),
		imported,
		canManage: looksLikeMaintainer(arc),
		credential: null,
		state: 'not-ready',
		message: null,
		fix: null,
		warning: null,
		branch: null,
		expiresInDays: null,
		blockedFiles: (staging?.writeBlockedFiles ?? []).map((file) => ({
			...file,
			fix: blockedFileFix(file.path)
		})),
		writeReport: staging?.writeReport ?? [],
		reimport: toReimportView(await getLatestCiWait(db, arcId))
	};
	if (!panel.enabled || !imported) return panel;
	const readiness = await checkWriteReadiness(arcId);
	panel.state = readiness.state;
	panel.credential = readiness.view ?? null;
	if (readiness.state === 'ready') {
		panel.branch = readiness.branch;
		panel.expiresInDays = readiness.expiresInDays;
		panel.warning = readiness.warning ?? null;
	} else if (readiness.state === 'not-ready') {
		panel.message = readiness.problem.message;
		panel.fix = readiness.problem.fix;
	} else {
		panel.message = readiness.message;
	}
	return panel;
}

export const load: PageServerLoad = async (event) => {
	if (!event.locals.user) {
		redirect(303, '/');
	}

	const arcId = await requireArcPageAccess(event);
	const token = await getAccessToken(event);
	const [arc, [staging], job] = await Promise.all([
		getArc(token, String(arcId)),
		db.select().from(roCrateStaging).where(eq(roCrateStaging.arcId, arcId)),
		getLatestJob(db, arcId)
	]);

	// The BrAPI routes are addressed by GitLab project path rather than arcId, so only
	// expose a link to them once that path actually resolves back to this ARC (i.e. it has
	// been staged, and the path hasn't diverged from a GitLab rename since).
	const brapiRepo = await resolveArcId(arc.path)
		.then(() => arc.path)
		.catch(() => null);

	const writeBack = await writeBackPanel(arcId, arc, staging);

	return { arc, staging: staging ?? null, brapiRepo, job: toJobView(job), writeBack };
};

/** The ETL runs in the worker (docs/etl-worker.md). The actions only authenticate, check the
 *  preconditions the buttons imply, queue a job and return; the page polls the job's state. */
async function queueJob(event: RequestEvent, kind: ImportJobKind) {
	const user = event.locals.user;
	if (!user) error(401, 'Not signed in');
	const arcId = await requireArcPageAccess(event);

	const { created } = await enqueue(db, {
		arcId,
		kind,
		requestedBy: user.id,
		maxAttempts: config.etl.maxAttempts
	});
	return {
		success: true,
		message: created
			? 'Import queued.'
			: 'An import of this ARC is already queued or running. Showing its progress.'
	};
}

async function stagingStatus(arcId: number) {
	const [row] = await db
		.select({
			extractStatus: roCrateStaging.extractStatus,
			transformStatus: roCrateStaging.transformStatus
		})
		.from(roCrateStaging)
		.where(eq(roCrateStaging.arcId, arcId));
	return row;
}

const MAX_TOKEN_LENGTH = 255;

/** Who may store, replace or remove the write credential: a Maintainer (or Owner) of this ARC, asked
 *  fresh (no cache) with the user's own login. A failure response, or undefined when they may. */
async function refuseUnlessMaintainer(userId: string, arcId: number) {
	if (!config.writeBack)
		return fail(400, { message: 'Writing into ARCs is not switched on for this MIRA server.' });
	let token: string;
	try {
		token = await getWorkerAccessToken(userId);
	} catch (e) {
		if (e instanceof TokenError)
			return fail(403, {
				message: 'Your PLANTdataHUB login can no longer be used. Sign in again.'
			});
		throw e;
	}
	try {
		if (await userIsMaintainer(arcId, token)) return undefined;
	} catch (e) {
		if (e instanceof GitlabUnavailable) return fail(503, { message: e.message });
		throw e;
	}
	return fail(403, {
		message: 'Only a Maintainer of this ARC on PLANTdataHUB can change its write credential.'
	});
}

export const actions: Actions = {
	extract: (event) => queueJob(event, 'full'),

	transform: async (event) => {
		const arcId = await requireArcPageAccess(event);
		const row = await stagingStatus(arcId);
		if (row?.extractStatus !== 'success') {
			return fail(400, { message: 'Extract must succeed before transforming.' });
		}
		return queueJob(event, 'transform');
	},

	load: async (event) => {
		const arcId = await requireArcPageAccess(event);
		const row = await stagingStatus(arcId);
		if (row?.transformStatus !== 'success') {
			return fail(400, { message: 'Transform must succeed before loading.' });
		}
		return queueJob(event, 'load');
	},

	/** Stores or replaces the ARC's write credential. The token is validated against PLANTdataHUB, encrypted,
	 *  and never sent back: the answer names only the service account and the expiry. */
	storeWriteCredential: async (event) => {
		const arcId = await requireArcPageAccess(event);
		const refused = await refuseUnlessMaintainer(event.locals.user!.id, arcId);
		if (refused) return refused;

		const [staged] = await db
			.select({ arcId: roCrateStaging.arcId })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, arcId));
		if (!staged)
			return fail(400, { message: 'Import this ARC once before storing a write credential.' });

		const raw = (await event.request.formData()).get('token');
		const value = typeof raw === 'string' ? raw.trim() : '';
		if (!value || value.length > MAX_TOKEN_LENGTH || /\s/.test(value))
			return fail(400, { message: 'Paste the access token of the service account.' });

		try {
			const result = await storeWriteCredential(arcId, event.locals.user!.id, new Secret(value));
			if (!result.ok)
				return fail(400, { message: `${result.problem.message} ${result.problem.fix}` });
			const name = result.view.botName ?? result.view.botUsername;
			return {
				success: true,
				message: `Write credential stored for ${name}, valid until ${result.view.expiresAt.slice(0, 10)}.`
			};
		} catch (e) {
			if (e instanceof GitlabUnavailable) return fail(503, { message: e.message });
			throw e;
		}
	},

	removeWriteCredential: async (event) => {
		const arcId = await requireArcPageAccess(event);
		const refused = await refuseUnlessMaintainer(event.locals.user!.id, arcId);
		if (refused) return refused;
		const removed = await removeWriteCredential(arcId, event.locals.user!.id);
		return removed
			? {
					success: true,
					message: 'Write credential removed. MIRA can no longer write into this ARC.'
				}
			: fail(404, { message: 'No write credential is stored for this ARC.' });
	}
};
