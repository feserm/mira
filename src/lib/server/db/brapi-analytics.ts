import { count, countDistinct, eq, inArray } from 'drizzle-orm';
import { db } from './index';
import {
	cross,
	crossingProject,
	event,
	germplasm,
	image,
	location,
	observation,
	observationUnit,
	pedigreeNode,
	plannedCross,
	program,
	season,
	seedLot,
	study,
	studyObservationVariable,
	trial
} from './schema';

export type BrapiTableCount = {
	name: string;
	count: number;
};

type ArcScopedTable =
	| typeof trial
	| typeof study
	| typeof observationUnit
	| typeof observation
	| typeof image
	| typeof event
	| typeof crossingProject
	| typeof cross
	| typeof plannedCross
	| typeof pedigreeNode
	| typeof seedLot
	| typeof germplasm
	| typeof location
	| typeof program
	| typeof season;

const arcScopedTables = [
	['Trials', trial],
	['Studies', study],
	['Observation units', observationUnit],
	['Observations', observation],
	['Seed lots', seedLot],
	['Crosses', cross],
	['Crossing projects', crossingProject],
	['Planned crosses', plannedCross],
	['Pedigree nodes', pedigreeNode],
	['Images', image],
	['Events', event],
	// Per ARC since ADR 0005: a PUI or site used by two readable ARCs counts once per ARC, as served.
	['Germplasm', germplasm],
	['Locations', location],
	['Programs', program],
	['Seasons', season]
] as const satisfies readonly [string, ArcScopedTable][];

/** Counted through the studies that measure them. Traits, methods and scales, and the tables
 *  Transform does not populate yet (breeding methods, ontologies, lists, people, germplasm
 *  attributes), are not shown. */
const studyLinkedTables = [
	[
		'Observation variables',
		(arcIds: number[]) =>
			db
				.select({ count: countDistinct(studyObservationVariable.observationVariableId) })
				.from(studyObservationVariable)
				.innerJoin(study, eq(studyObservationVariable.studyId, study.id))
				.where(inArray(study.arcId, arcIds))
	]
] as const;

/** Row counts over exactly the ARCs in `arcIds` (the ARCs the viewer can read; see
 *  `dashboard-access.ts`). No ARC, no rows: every count is 0 and nothing is queried. */
export async function getBrapiTableCounts(arcIds: number[]): Promise<BrapiTableCount[]> {
	if (arcIds.length === 0) {
		return [...arcScopedTables, ...studyLinkedTables].map(([name]) => ({ name, count: 0 }));
	}

	const counts = await Promise.all(
		arcScopedTables.map(async ([name, table]) => {
			const [row] = await db
				.select({ count: count() })
				.from(table)
				.where(inArray(table.arcId, arcIds));
			return { name, count: row.count };
		})
	);

	const linkedCounts = await Promise.all(
		studyLinkedTables.map(async ([name, query]) => {
			const [row] = await query(arcIds);
			return { name, count: Number(row.count) };
		})
	);

	return [...counts, ...linkedCounts];
}
