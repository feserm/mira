import { error } from '@sveltejs/kit';
import { and, asc, count, eq, gte, lte } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { observation, observationUnit, study } from '$lib/server/db/schema';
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
import { authenticateBrapi } from '$lib/server/brapi/auth';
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
