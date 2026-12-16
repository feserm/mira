import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	observationUnit,
	germplasm,
	location,
	program,
	study,
	trial,
	seedLot,
	cross,
	season,
	studySeason
} from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import {
	externalReferenceFilter,
	observationUnitLevelFilters
} from '$lib/server/brapi/observation-unit-filters';
import type { BrapiObservationUnit } from '$lib/types/brapi/phenotyping';
import {
	brapiJson,
	brapiListResponse,
	parseBrapiPagination,
	hasMalformedDbId
} from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const params = event.url.searchParams;
	const { page, pageSize } = parseBrapiPagination(params);
	if (hasMalformedDbId(params)) return brapiJson(brapiListResponse([], page, pageSize, 0));

	const commonCropName = params.get('commonCropName');
	const germplasmDbId = params.get('germplasmDbId');
	const locationDbId = params.get('locationDbId');
	const studyDbId = params.get('studyDbId');
	const programDbId = params.get('programDbId');
	const trialDbId = params.get('trialDbId');
	const observationUnitDbId = params.get('observationUnitDbId');
	const observationUnitName = params.get('observationUnitName');
	const seasonDbId = params.get('seasonDbId');

	const where = and(
		eq(observationUnit.arcId, arcId),
		commonCropName ? eq(study.commonCropName, commonCropName) : undefined,
		germplasmDbId ? eq(observationUnit.germplasmId, germplasmDbId) : undefined,
		locationDbId ? eq(observationUnit.locationId, locationDbId) : undefined,
		studyDbId ? eq(observationUnit.studyId, studyDbId) : undefined,
		programDbId ? eq(observationUnit.programId, programDbId) : undefined,
		trialDbId ? eq(observationUnit.trialId, trialDbId) : undefined,
		observationUnitDbId ? eq(observationUnit.id, observationUnitDbId) : undefined,
		observationUnitName ? eq(observationUnit.observationUnitName, observationUnitName) : undefined,
		...observationUnitLevelFilters(params),
		seasonDbId
			? inArray(
					observationUnit.studyId,
					db
						.select({ studyId: studySeason.studyId })
						.from(studySeason)
						.innerJoin(season, eq(studySeason.seasonId, season.id))
						.where(and(eq(season.arcId, arcId), eq(studySeason.seasonId, seasonDbId)))
				)
			: undefined,
		externalReferenceFilter(params, observationUnit.externalReferences)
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
		db
			.select({ totalCount: count() })
			.from(observationUnit)
			.leftJoin(study, eq(observationUnit.studyId, study.id))
			.where(where)
	]);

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
		additionalInfo: row.observationUnit.additionalInfo ?? {}
	}));

	return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
};
