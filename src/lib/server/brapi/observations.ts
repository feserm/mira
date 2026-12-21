import { error } from '@sveltejs/kit';
import { and, asc, count, eq, gte, inArray, lte } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	germplasm,
	location,
	observation,
	observationUnit,
	observationVariable,
	season,
	study,
	trial
} from '$lib/server/db/schema';
import {
	OBSERVATION_LEVEL_FIELDS,
	observationLevelFilters,
	observationLevelsFromParams,
	unitProgramFilters
} from '$lib/server/brapi/observation-unit-filters';
import {
	EXTERNAL_REFERENCE_FIELDS,
	EXTERNAL_REFERENCE_PARAMS,
	anyDbId,
	externalReferenceMatch,
	filterFromParams,
	idsWhere,
	refersTo,
	type SearchFilter
} from '$lib/server/brapi/search';
import type { BrapiObservation } from '$lib/types/brapi/phenotyping';

/** Observations with the names BrAPI returns next to each id, for GET /observations,
 *  /observations/{id} and the searches. The observation unit is joined so the list can filter on it. */
export function selectObservations() {
	return db
		.select({
			observation,
			observationUnitName: observationUnit.observationUnitName,
			observationVariableName: observationVariable.observationVariableName,
			germplasmName: germplasm.germplasmName,
			season
		})
		.from(observation)
		.leftJoin(observationUnit, eq(observation.observationUnitId, observationUnit.id))
		.leftJoin(observationVariable, eq(observation.observationVariableId, observationVariable.id))
		.leftJoin(
			germplasm,
			and(eq(observation.germplasmId, germplasm.id), eq(germplasm.arcId, observation.arcId))
		)
		.leftJoin(
			season,
			and(eq(observation.seasonId, season.id), eq(season.arcId, observation.arcId))
		);
}

type ObservationRow = Awaited<ReturnType<ReturnType<typeof selectObservations>['execute']>>[number];

export function toBrapiObservation(row: ObservationRow): BrapiObservation {
	const o = row.observation;
	return {
		observationDbId: o.id,
		observationTimeStamp: o.observationTimestamp?.toISOString() ?? null,
		observationUnitDbId: o.observationUnitId,
		observationUnitName: row.observationUnitName,
		observationVariableDbId: o.observationVariableId,
		observationVariableName: row.observationVariableName,
		germplasmDbId: o.germplasmId,
		germplasmName: row.germplasmName,
		studyDbId: o.studyId,
		collector: o.collector,
		uploadedBy: o.uploadedBy,
		value: o.value,
		geoCoordinates: o.geoCoordinates ?? null,
		season: row.season
			? {
					seasonDbId: row.season.id,
					seasonName: row.season.seasonName,
					year: row.season.year
				}
			: null,
		externalReferences: o.externalReferences ?? [],
		additionalInfo: o.additionalInfo ?? {}
	};
}

/** The body fields of `POST /search/observations` (BrAPI 2.1 `ObservationSearchRequest`). */
export const OBSERVATION_SEARCH_FIELDS = {
	...EXTERNAL_REFERENCE_FIELDS,
	...OBSERVATION_LEVEL_FIELDS,
	commonCropNames: 'strings',
	germplasmDbIds: 'strings',
	germplasmNames: 'strings',
	locationDbIds: 'strings',
	locationNames: 'strings',
	observationDbIds: 'strings',
	observationTimeStampRangeEnd: 'timestamp',
	observationTimeStampRangeStart: 'timestamp',
	observationUnitDbIds: 'strings',
	observationVariableDbIds: 'strings',
	observationVariableNames: 'strings',
	observationVariablePUIs: 'strings',
	programDbIds: 'strings',
	programNames: 'strings',
	seasonDbIds: 'strings',
	studyDbIds: 'strings',
	studyNames: 'strings',
	trialDbIds: 'strings',
	trialNames: 'strings'
} as const;
export type ObservationFilter = SearchFilter<typeof OBSERVATION_SEARCH_FIELDS>;

/** An ISO 8601 timestamp parameter. A malformed one is a client error, not "no filter". */
function parseTimestamp(params: URLSearchParams, name: string): Date | undefined {
	const value = params.get(name);
	if (value === null) return undefined;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) error(400, `Invalid ${name}: "${value}"`);
	return date;
}

/** The filters of `GET /observations`. */
export function observationFilterFromParams(params: URLSearchParams): ObservationFilter {
	return {
		...filterFromParams<typeof OBSERVATION_SEARCH_FIELDS>(params, {
			...EXTERNAL_REFERENCE_PARAMS,
			commonCropName: 'commonCropNames',
			germplasmDbId: 'germplasmDbIds',
			locationDbId: 'locationDbIds',
			observationDbId: 'observationDbIds',
			observationUnitDbId: 'observationUnitDbIds',
			observationVariableDbId: 'observationVariableDbIds',
			programDbId: 'programDbIds',
			seasonDbId: 'seasonDbIds',
			studyDbId: 'studyDbIds',
			trialDbId: 'trialDbIds'
		}),
		...observationLevelsFromParams(params),
		observationTimeStampRangeStart: parseTimestamp(params, 'observationTimeStampRangeStart'),
		observationTimeStampRangeEnd: parseTimestamp(params, 'observationTimeStampRangeEnd')
	};
}

/** One page of the ARC's observations that match `f`, ordered by DbId, and how many match in all. */
export async function searchObservations(
	arcId: number,
	f: ObservationFilter,
	page: number,
	pageSize: number
): Promise<{ data: BrapiObservation[]; totalCount: number }> {
	const start = f.observationTimeStampRangeStart;
	const end = f.observationTimeStampRangeEnd;
	// Location, trial and program are the observation unit's (joined by `selectObservations`).
	const where = and(
		eq(observation.arcId, arcId),
		anyDbId(observation.id, f.observationDbIds),
		anyDbId(observation.observationUnitId, f.observationUnitDbIds),
		anyDbId(observation.observationVariableId, f.observationVariableDbIds),
		refersTo(
			observation.observationVariableId,
			observationVariable,
			observationVariable.observationVariableName,
			arcId,
			f.observationVariableNames
		),
		refersTo(
			observation.observationVariableId,
			observationVariable,
			observationVariable.observationVariablePui,
			arcId,
			f.observationVariablePUIs
		),
		anyDbId(observation.germplasmId, f.germplasmDbIds),
		refersTo(observation.germplasmId, germplasm, germplasm.germplasmName, arcId, f.germplasmNames),
		anyDbId(observation.studyId, f.studyDbIds),
		refersTo(observation.studyId, study, study.name, arcId, f.studyNames),
		f.commonCropNames?.length
			? inArray(
					observation.studyId,
					idsWhere(study, arcId, inArray(study.commonCropName, f.commonCropNames))
				)
			: undefined,
		anyDbId(observation.seasonId, f.seasonDbIds),
		anyDbId(observationUnit.locationId, f.locationDbIds),
		refersTo(observationUnit.locationId, location, location.name, arcId, f.locationNames),
		anyDbId(observationUnit.trialId, f.trialDbIds),
		refersTo(observationUnit.trialId, trial, trial.name, arcId, f.trialNames),
		...unitProgramFilters(arcId, f),
		start ? gte(observation.observationTimestamp, start) : undefined,
		end ? lte(observation.observationTimestamp, end) : undefined,
		...observationLevelFilters(f),
		externalReferenceMatch(observation.externalReferences, f)
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		selectObservations()
			.where(where)
			.orderBy(asc(observation.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db
			.select({ totalCount: count() })
			.from(observation)
			.leftJoin(observationUnit, eq(observation.observationUnitId, observationUnit.id))
			.where(where)
	]);

	return { data: rows.map(toBrapiObservation), totalCount };
}
