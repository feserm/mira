import { and, inArray, sql, type SQL } from 'drizzle-orm';
import { observationUnit, program, trial } from '$lib/server/db/schema';
import {
	anyOfConditions,
	idsWhere,
	withDbIds,
	type Level,
	type LevelRelationship
} from '$lib/server/brapi/search';

/**
 * `programDbIds` and `programNames` for observation units (and what hangs off them). Load records the
 * program on the trial only (the ARC's GitLab group, `etl/load.ts`), not on the unit, so a unit's
 * program is its trial's: these filters go through `observation_unit.trial_id`.
 */
export function unitProgramFilters(
	arcId: number,
	f: { programDbIds?: string[]; programNames?: string[] }
): (SQL | undefined)[] {
	const throughTrial = (where: SQL) =>
		inArray(observationUnit.trialId, idsWhere(trial, arcId, where));
	return [
		withDbIds(f.programDbIds, (ids) => throughTrial(inArray(trial.programId, ids))),
		f.programNames?.length
			? throughTrial(
					inArray(trial.programId, idsWhere(program, arcId, inArray(program.name, f.programNames)))
				)
			: undefined
	];
}

/** Search fields of the observation unit's position, which /observationunits and /observations share. */
export const OBSERVATION_LEVEL_FIELDS = {
	observationLevels: 'levels',
	observationLevelRelationships: 'relationships'
} as const;

/**
 * GET's `observationUnitLevel*` and `observationUnitLevelRelationship*` parameters as the search
 * fields they stand for: one level and one relationship at most, each with the parameters given.
 */
export function observationLevelsFromParams(params: URLSearchParams): {
	observationLevels?: Level[];
	observationLevelRelationships?: LevelRelationship[];
} {
	const pick = <K extends string>(names: Record<K, string>) => {
		const picked: Partial<Record<K, string>> = {};
		for (const [key, param] of Object.entries(names) as [K, string][]) {
			const value = params.get(param);
			if (value) picked[key] = value;
		}
		return Object.keys(picked).length ? [picked] : undefined;
	};
	return {
		observationLevels: pick({
			levelName: 'observationUnitLevelName',
			levelOrder: 'observationUnitLevelOrder',
			levelCode: 'observationUnitLevelCode'
		}),
		observationLevelRelationships: pick({
			levelName: 'observationUnitLevelRelationshipName',
			levelOrder: 'observationUnitLevelRelationshipOrder',
			levelCode: 'observationUnitLevelRelationshipCode',
			observationUnitDbId: 'observationUnitLevelRelationshipDbId'
		})
	};
}

/**
 * The level filters, on the observation unit's position: the unit's own level is any of
 * `observationLevels`, and it has an ancestor level that is any of `observationLevelRelationships`.
 * An entry matches when every field it gives matches. Levels are compared as text, the
 * relationship's `observationUnitDbId` too (it is not a uuid column).
 */
export function observationLevelFilters(filter: {
	observationLevels?: Level[];
	observationLevelRelationships?: LevelRelationship[];
}): (SQL | undefined)[] {
	const position = observationUnit.observationUnitPosition;
	const level = sql`${position}->'observationLevel'`;

	const ownLevel = anyOfConditions(
		(filter.observationLevels ?? []).map((l) =>
			and(
				l.levelName !== undefined ? sql`${level}->>'levelName' = ${l.levelName}` : undefined,
				l.levelOrder !== undefined ? sql`${level}->>'levelOrder' = ${l.levelOrder}` : undefined,
				l.levelCode !== undefined ? sql`${level}->>'levelCode' = ${l.levelCode}` : undefined
			)
		)
	);

	// `observationLevelRelationships` is an array of ancestor levels on `observationUnitPosition`, so
	// matching it needs an EXISTS over its elements rather than a single jsonb path lookup.
	const relationship = anyOfConditions(
		(filter.observationLevelRelationships ?? []).map(
			(r) => sql`exists (
				select 1
				from jsonb_array_elements(
					coalesce(${position}->'observationLevelRelationships', '[]'::jsonb)
				) as rel
				where ${and(
					r.levelName !== undefined ? sql`rel->>'levelName' = ${r.levelName}` : undefined,
					r.levelOrder !== undefined ? sql`rel->>'levelOrder' = ${r.levelOrder}` : undefined,
					r.levelCode !== undefined ? sql`rel->>'levelCode' = ${r.levelCode}` : undefined,
					r.observationUnitDbId !== undefined
						? sql`rel->>'observationUnitDbId' = ${r.observationUnitDbId}`
						: undefined
				)}
			)`
		)
	);

	return [ownLevel, relationship];
}
