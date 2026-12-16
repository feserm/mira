import { and, eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	germplasm,
	observation,
	observationUnit,
	observationVariable,
	season
} from '$lib/server/db/schema';
import type { BrapiObservation } from '$lib/types/brapi/phenotyping';

/** Observations with the names BrAPI returns next to each id, for GET /observations and
 *  /observations/{id}. The observation unit is joined so the list can filter on it. */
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
