import { error } from '@sveltejs/kit';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	cross,
	germplasm,
	location,
	observation,
	observationUnit,
	observationVariable,
	program,
	season,
	seedLot,
	study,
	studySeason,
	trial
} from '$lib/server/db/schema';
import {
	OBSERVATION_LEVEL_FIELDS,
	observationLevelFilters,
	observationLevelsFromParams,
	unitProgramFilters
} from '$lib/server/brapi/observation-unit-filters';
import { selectObservations, toBrapiObservation } from '$lib/server/brapi/observations';
import {
	EXTERNAL_REFERENCE_FIELDS,
	EXTERNAL_REFERENCE_PARAMS,
	anyDbId,
	externalReferenceMatch,
	anyOf,
	filterFromParams,
	idsWhere,
	refersTo,
	withDbIds,
	type SearchFilter
} from '$lib/server/brapi/search';
import type { BrapiObservation, BrapiObservationUnit } from '$lib/types/brapi/phenotyping';

/** The body fields of `POST /search/observationunits` (BrAPI 2.1 `ObservationUnitSearchRequest`). */
export const OBSERVATION_UNIT_SEARCH_FIELDS = {
	...EXTERNAL_REFERENCE_FIELDS,
	...OBSERVATION_LEVEL_FIELDS,
	commonCropNames: 'strings',
	germplasmDbIds: 'strings',
	germplasmNames: 'strings',
	includeObservations: 'boolean',
	locationDbIds: 'strings',
	locationNames: 'strings',
	observationUnitDbIds: 'strings',
	observationUnitNames: 'strings',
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
export type ObservationUnitFilter = SearchFilter<typeof OBSERVATION_UNIT_SEARCH_FIELDS>;

/** The filters of `GET /observationunits`. */
export function observationUnitFilterFromParams(params: URLSearchParams): ObservationUnitFilter {
	const include = params.get('includeObservations');
	if (include !== null && include !== 'true' && include !== 'false')
		error(400, `Invalid includeObservations: "${include}"`);
	return {
		...filterFromParams<typeof OBSERVATION_UNIT_SEARCH_FIELDS>(params, {
			...EXTERNAL_REFERENCE_PARAMS,
			commonCropName: 'commonCropNames',
			germplasmDbId: 'germplasmDbIds',
			locationDbId: 'locationDbIds',
			observationUnitDbId: 'observationUnitDbIds',
			observationUnitName: 'observationUnitNames',
			programDbId: 'programDbIds',
			seasonDbId: 'seasonDbIds',
			studyDbId: 'studyDbIds',
			trialDbId: 'trialDbIds'
		}),
		...observationLevelsFromParams(params),
		includeObservations: include === 'true'
	};
}

/**
 * One page of the ARC's observation units that match `f`, ordered by DbId, and how many match in
 * all. With `includeObservations` each unit carries its observations, as `GET /observations` gives
 * them.
 */
export async function searchObservationUnits(
	arcId: number,
	f: ObservationUnitFilter,
	page: number,
	pageSize: number
): Promise<{ data: BrapiObservationUnit[]; totalCount: number }> {
	// Units with an observation of any of the variables (one observation must match every variable
	// filter given).
	const variableConditions = [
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
		)
	].filter((c) => c !== undefined);

	const where = and(
		eq(observationUnit.arcId, arcId),
		f.commonCropNames?.length
			? inArray(
					observationUnit.studyId,
					idsWhere(study, arcId, inArray(study.commonCropName, f.commonCropNames))
				)
			: undefined,
		anyDbId(observationUnit.germplasmId, f.germplasmDbIds),
		refersTo(
			observationUnit.germplasmId,
			germplasm,
			germplasm.germplasmName,
			arcId,
			f.germplasmNames
		),
		anyDbId(observationUnit.locationId, f.locationDbIds),
		refersTo(observationUnit.locationId, location, location.name, arcId, f.locationNames),
		anyDbId(observationUnit.studyId, f.studyDbIds),
		refersTo(observationUnit.studyId, study, study.name, arcId, f.studyNames),
		...unitProgramFilters(arcId, f),
		anyDbId(observationUnit.trialId, f.trialDbIds),
		refersTo(observationUnit.trialId, trial, trial.name, arcId, f.trialNames),
		anyDbId(observationUnit.id, f.observationUnitDbIds),
		anyOf(observationUnit.observationUnitName, f.observationUnitNames),
		...observationLevelFilters(f),
		withDbIds(f.seasonDbIds, (ids) =>
			inArray(
				observationUnit.studyId,
				db
					.select({ studyId: studySeason.studyId })
					.from(studySeason)
					.innerJoin(season, eq(studySeason.seasonId, season.id))
					.where(and(eq(season.arcId, arcId), inArray(studySeason.seasonId, ids)))
			)
		),
		variableConditions.length
			? inArray(
					observationUnit.id,
					db
						.select({ unitId: observation.observationUnitId })
						.from(observation)
						.where(and(eq(observation.arcId, arcId), ...variableConditions))
				)
			: undefined,
		externalReferenceMatch(observationUnit.externalReferences, f)
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		db
			.select({
				observationUnit,
				germplasmName: germplasm.germplasmName,
				locationName: location.name,
				programName: program.name,
				studyName: study.name,
				trialName: trial.name,
				seedLotName: seedLot.seedLotName,
				crossName: cross.crossName
			})
			.from(observationUnit)
			.leftJoin(
				germplasm,
				and(
					eq(observationUnit.germplasmId, germplasm.id),
					eq(germplasm.arcId, observationUnit.arcId)
				)
			)
			.leftJoin(
				location,
				and(eq(observationUnit.locationId, location.id), eq(location.arcId, observationUnit.arcId))
			)
			.leftJoin(
				program,
				and(eq(observationUnit.programId, program.id), eq(program.arcId, observationUnit.arcId))
			)
			.leftJoin(study, eq(observationUnit.studyId, study.id))
			.leftJoin(trial, eq(observationUnit.trialId, trial.id))
			.leftJoin(seedLot, eq(observationUnit.seedLotId, seedLot.id))
			.leftJoin(cross, eq(observationUnit.crossId, cross.id))
			.where(where)
			.orderBy(asc(observationUnit.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db.select({ totalCount: count() }).from(observationUnit).where(where)
	]);

	const observationsOf = new Map<string, BrapiObservation[]>();
	if (f.includeObservations && rows.length) {
		const found = await selectObservations()
			.where(
				and(
					eq(observation.arcId, arcId),
					inArray(
						observation.observationUnitId,
						rows.map((r) => r.observationUnit.id)
					)
				)
			)
			.orderBy(asc(observation.id));
		for (const row of found) {
			const o = toBrapiObservation(row);
			const unitId = o.observationUnitDbId as string;
			observationsOf.set(unitId, [...(observationsOf.get(unitId) ?? []), o]);
		}
	}

	const data: BrapiObservationUnit[] = rows.map((row) => ({
		observationUnitDbId: row.observationUnit.id,
		observationUnitName: row.observationUnit.observationUnitName,
		observationUnitPUI: row.observationUnit.observationUnitPui,
		crossDbId: row.observationUnit.crossId,
		crossName: row.crossName,
		germplasmDbId: row.observationUnit.germplasmId,
		germplasmName: row.germplasmName,
		locationDbId: row.observationUnit.locationId,
		locationName: row.locationName,
		observationUnitPosition: row.observationUnit.observationUnitPosition,
		programDbId: row.observationUnit.programId,
		programName: row.programName,
		seedLotDbId: row.observationUnit.seedLotId,
		seedLotName: row.seedLotName,
		studyDbId: row.observationUnit.studyId,
		studyName: row.studyName,
		treatments: row.observationUnit.treatments ?? [],
		trialDbId: row.observationUnit.trialId,
		trialName: row.trialName,
		externalReferences: row.observationUnit.externalReferences ?? [],
		additionalInfo: row.observationUnit.additionalInfo ?? {},
		...(f.includeObservations
			? { observations: observationsOf.get(row.observationUnit.id) ?? [] }
			: {})
	}));

	return { data, totalCount };
}
