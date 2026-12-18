import { error, type RequestEvent } from '@sveltejs/kit';
import { and, asc, count, eq, gte, lte } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	observation,
	observationUnit,
	observationVariable,
	roCrateStaging,
	study
} from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import {
	externalReferenceFilter,
	observationUnitLevelFilters
} from '$lib/server/brapi/observation-unit-filters';
import { selectObservations, toBrapiObservation } from '$lib/server/brapi/observations';
import {
	brapiJson,
	brapiListResponse,
	parseBrapiPagination,
	hasMalformedDbId
} from '$lib/server/brapi/response';
import { authenticateBrapi, brapiError } from '$lib/server/brapi/auth';
import { readJsonBody } from '$lib/server/brapi/body';
import { errorMessage, logger } from '$lib/server/log';
import { enqueueCiWait } from '$lib/server/etl/queue';
import { checkWriteReadiness } from '$lib/server/write/credential';
import { GitlabUnavailable } from '$lib/server/write/gitlab-checks';
import {
	commitBatch,
	WriteConflict,
	WriteRefused,
	type CommitBatchResult
} from '$lib/server/write/gitlab';
import {
	buildReply,
	clientUploaders,
	toPostedObservation,
	type ReplyNames
} from '$lib/server/write/observations-reply';
import { BatchRejected, type ArcUnit } from '$lib/server/write/plan';
import { recordWriteReport } from '$lib/server/write/report';
import type { Secret } from '$lib/server/write/secret';
import type { WriteOutcome } from '$lib/types/write-back';
import type { RequestHandler } from './$types';

/** An ISO 8601 timestamp filter. A malformed one is a client error, not "no filter". */
function parseTimestamp(params: URLSearchParams, name: string): Date | undefined {
	const value = params.get(name);
	if (value === null) return undefined;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) error(400, `Invalid ${name}: "${value}"`);
	return date;
}

export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const params = event.url.searchParams;
	const { page, pageSize } = parseBrapiPagination(params);
	const rangeStart = parseTimestamp(params, 'observationTimeStampRangeStart');
	const rangeEnd = parseTimestamp(params, 'observationTimeStampRangeEnd');
	if (hasMalformedDbId(params)) return brapiJson(brapiListResponse([], page, pageSize, 0));

	const equals = (column: Parameters<typeof eq>[0], name: string) => {
		const value = params.get(name);
		return value ? eq(column, value) : undefined;
	};

	const where = and(
		eq(observation.arcId, arcId),
		equals(observation.id, 'observationDbId'),
		equals(observation.observationUnitId, 'observationUnitDbId'),
		equals(observation.observationVariableId, 'observationVariableDbId'),
		equals(observation.germplasmId, 'germplasmDbId'),
		equals(observation.studyId, 'studyDbId'),
		equals(observation.seasonId, 'seasonDbId'),
		equals(observationUnit.locationId, 'locationDbId'),
		equals(observationUnit.trialId, 'trialDbId'),
		equals(observationUnit.programId, 'programDbId'),
		equals(study.commonCropName, 'commonCropName'),
		rangeStart ? gte(observation.observationTimestamp, rangeStart) : undefined,
		rangeEnd ? lte(observation.observationTimestamp, rangeEnd) : undefined,
		...observationUnitLevelFilters(params),
		externalReferenceFilter(params, observation.externalReferences)
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		selectObservations()
			.leftJoin(study, eq(observation.studyId, study.id))
			.where(where)
			.orderBy(asc(observation.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db
			.select({ totalCount: count() })
			.from(observation)
			.leftJoin(observationUnit, eq(observation.observationUnitId, observationUnit.id))
			.leftJoin(study, eq(observation.studyId, study.id))
			.where(where)
	]);

	return brapiJson(brapiListResponse(rows.map(toBrapiObservation), page, pageSize, totalCount));
};

/** How long a client waits before retrying a write that found PLANTdataHUB or the ARC busy. */
const RETRY_AFTER_SECONDS = 30;

/** An error message for the client with any trace of the write credential removed. GitLab's answers are
 *  never expected to echo the token, but nothing that passed through a GitLab call reaches a client
 *  unchecked. */
const scrub = (message: string, secret: Secret | undefined) => {
	const value = secret?.reveal();
	return value ? message.replaceAll(value, '[redacted]') : message;
};

type WriteEvent = Pick<RequestEvent, 'locals' | 'setHeaders'>;

/** Ends the batch with an error in the BrAPI envelope, recording the outcome for the request log. */
function fail(
	event: WriteEvent,
	outcome: WriteOutcome,
	status: number,
	message: string,
	retry = false
): never {
	if (event.locals.write) event.locals.write.outcome = outcome;
	if (retry) event.setHeaders({ 'retry-after': String(RETRY_AFTER_SECONDS) });
	brapiError(status, message);
}

/** The ARC as last imported: its RO-Crate, its units (with their study) and its variables' names. */
async function importedArc(arcId: number) {
	const [[staging], units, variables] = await Promise.all([
		db
			.select({ rawRoCrate: roCrateStaging.rawRoCrate })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, arcId)),
		db
			.select({
				id: observationUnit.id,
				sourceId: observationUnit.sourceId,
				name: observationUnit.observationUnitName,
				studyId: observationUnit.studyId,
				studySourceId: study.sourceId
			})
			.from(observationUnit)
			.innerJoin(study, eq(observationUnit.studyId, study.id))
			.where(eq(observationUnit.arcId, arcId)),
		db
			.select({ id: observationVariable.id, name: observationVariable.observationVariableName })
			.from(observationVariable)
			.where(eq(observationVariable.arcId, arcId))
	]);
	const arcUnits: ArcUnit[] = units.flatMap((u) =>
		u.sourceId && u.studySourceId ? [{ sourceId: u.sourceId, studySourceId: u.studySourceId }] : []
	);
	const names: ReplyNames = {
		units: new Map(units.map((u) => [u.id, { name: u.name, studyDbId: u.studyId }])),
		variables: new Map(variables.map((v) => [v.id, v.name]))
	};
	return { rawRoCrate: staging?.rawRoCrate ?? null, units: arcUnits, names };
}

/** After a commit, the worker waits for the ARC's CI and re-imports it (docs/write-back-plan.md W9). The
 *  commit is made whatever happens here: a failure to queue only means the reply asks for an import by
 *  hand. */
async function queueReimport(arcId: number, commit: string, userId: string): Promise<boolean> {
	try {
		await enqueueCiWait(db, { arcId, commitSha: commit, requestedBy: userId });
		return true;
	} catch (e) {
		logger.error(`write: could not queue the re-import: ${errorMessage(e)}`, {
			arc_id: arcId,
			commit
		});
		return false;
	}
}

/**
 * Writes observations into the ARC (docs/adr/0007-write-back-observations.md, docs/write-back-plan.md
 * W8): one commit on the ARC's default branch for everything new in the batch, through the planner and
 * the GitLab writer (`write/plan.ts`, `write/gitlab.ts`). Observations already in the ARC are no-ops,
 * so GridScore's re-exports write nothing. The BrAPI tables are not touched: the observations reach them
 * with the ARC's next import, which the worker queues by itself once the ARC's CI has rebuilt the
 * RO-Crate (`queueReimport`, W9), and the reply says so.
 *
 * Structural failures write nothing and answer for the whole batch (ADR section 5): 403 when write-back
 * is not ready or PLANTdataHUB refuses the service account, with the fix; 409 for an ARC that was never
 * imported and for a batch the ARC kept changing under; 422 for a batch the planner or a blocked file
 * rejects; 503 with `Retry-After` when PLANTdataHUB does not answer or another write holds the ARC.
 * Row-level failures leave that observation out of `data` and name it in `metadata.status`, and they go
 * into the ARC's write report (`write/report.ts`) for the ARC page.
 */
export const POST: RequestHandler = async (event) => {
	const user = await authenticateBrapi(event, { write: true });
	const arcId = await resolveReadableArc(event);

	const body = await readJsonBody(event.request);
	if (!Array.isArray(body)) brapiError(400, 'The body must be a JSON array of observations');

	const summary = (event.locals.write = {
		outcome: 'error' as WriteOutcome,
		posted: body.length,
		created: 0,
		exists: 0,
		rejected: 0
	});

	const readiness = await checkWriteReadiness(arcId);
	if (readiness.state === 'not-ready') {
		const { message, fix } = readiness.problem;
		fail(event, 'refused', 403, `${message} Fix: ${fix}`);
	}
	if (readiness.state === 'unavailable') fail(event, 'unavailable', 503, readiness.message, true);
	const { credential } = readiness;

	const arc = await importedArc(arcId);
	if (!arc.rawRoCrate || arc.units.length === 0) {
		fail(
			event,
			'rejected',
			409,
			'MIRA has not imported this ARC (or it has no observation units), so it cannot tell where observations go. Import the ARC on its page in MIRA first. Nothing was written.'
		);
	}

	let result: CommitBatchResult;
	try {
		result = await commitBatch({
			arcId,
			credential,
			rawRoCrate: arc.rawRoCrate,
			units: arc.units,
			observations: body.map(toPostedObservation),
			uploadedBy: { tokenOwner: user.name || user.id, client: clientUploaders(body) }
		});
	} catch (e) {
		const secret = credential.secret;
		if (e instanceof BatchRejected) {
			const message = scrub(e.message, secret);
			await recordWriteReport(arcId, [{ kind: 'batch-rejected', message }]);
			fail(event, 'rejected', 422, `The batch was not written: ${message}`);
		}
		if (e instanceof WriteRefused) {
			fail(event, 'refused', 403, `${scrub(e.message, secret)} Fix: ${e.fix} Nothing was written.`);
		}
		if (e instanceof WriteConflict) {
			if (e.reason === 'busy') fail(event, 'conflict', 503, e.message, true);
			fail(event, 'conflict', 409, e.message);
		}
		if (e instanceof GitlabUnavailable) {
			fail(event, 'unavailable', 503, `${e.message} Retrying is safe.`, true);
		}
		logger.error(`write: failed: ${scrub(errorMessage(e), secret)}`, { arc_id: arcId });
		fail(
			event,
			'error',
			500,
			'The write could not be completed. Retrying is safe: observations already in the ARC are not written again.'
		);
	}

	const committed = result.kind === 'committed' ? result : undefined;
	const reimportQueued = committed ? await queueReimport(arcId, committed.commit, user.id) : false;
	const reply = buildReply({
		posted: body,
		outcomes: result.plan.outcomes,
		report: result.plan.report,
		names: arc.names,
		commit: committed?.commit,
		reimportQueued,
		blocked: committed?.blocked,
		unchecked: committed?.unchecked,
		credentialWarning: readiness.warning
	});
	await recordWriteReport(arcId, reply.report);

	Object.assign(summary, {
		outcome: committed ? 'committed' : 'nothing',
		created: result.plan.outcomes.filter((o) => o.status === 'created').length,
		exists: result.plan.outcomes.filter((o) => o.status === 'exists').length,
		rejected: result.plan.outcomes.filter((o) => o.status === 'rejected').length,
		replaced: result.plan.report.replaced.length,
		commit: committed?.commit
	});

	const response = brapiListResponse(
		reply.data,
		0,
		Math.max(reply.data.length, 1),
		reply.data.length
	);
	response.metadata.status = reply.status;
	return brapiJson(response);
};
