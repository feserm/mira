import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { observationUnit } from '$lib/server/db/schema';

/**
 * The `observationUnitLevel*` and `observationUnitLevelRelationship*` filters, which GET
 * /observationunits and GET /observations share: both select by the observation unit's position.
 * Undefined entries are dropped by `and()`.
 */
export function observationUnitLevelFilters(params: URLSearchParams): (SQL | undefined)[] {
	const levelName = params.get('observationUnitLevelName');
	const levelOrder = params.get('observationUnitLevelOrder');
	const levelCode = params.get('observationUnitLevelCode');
	const relationshipName = params.get('observationUnitLevelRelationshipName');
	const relationshipOrder = params.get('observationUnitLevelRelationshipOrder');
	const relationshipCode = params.get('observationUnitLevelRelationshipCode');
	const relationshipDbId = params.get('observationUnitLevelRelationshipDbId');
	const position = observationUnit.observationUnitPosition;

	// `observationLevelRelationships` is an array of ancestor levels on
	// `observationUnitPosition`, so matching it needs an EXISTS over its elements rather than a
	// single jsonb path lookup (used for `observationLevel`, which isn't an array). Only built
	// when at least one of the four related params is present.
	const relationshipFilter =
		relationshipName || relationshipOrder || relationshipCode || relationshipDbId
			? sql`exists (
					select 1
					from jsonb_array_elements(
						coalesce(${position}->'observationLevelRelationships', '[]'::jsonb)
					) as rel
					where (${relationshipName}::text is null or rel->>'levelName' = ${relationshipName})
						and (${relationshipOrder}::text is null or rel->>'levelOrder' = ${relationshipOrder})
						and (${relationshipCode}::text is null or rel->>'levelCode' = ${relationshipCode})
						and (${relationshipDbId}::text is null or rel->>'observationUnitDbId' = ${relationshipDbId})
				)`
			: undefined;

	return [
		levelName ? sql`${position}->'observationLevel'->>'levelName' = ${levelName}` : undefined,
		levelOrder ? sql`${position}->'observationLevel'->>'levelOrder' = ${levelOrder}` : undefined,
		levelCode ? sql`${position}->'observationLevel'->>'levelCode' = ${levelCode}` : undefined,
		relationshipFilter
	];
}

/** BrAPI's `externalReferenceId` (and its deprecated spelling `externalReferenceID`) and
 *  `externalReferenceSource` filters, on a jsonb `externalReferences` column. */
export function externalReferenceFilter(
	params: URLSearchParams,
	column: PgColumn
): SQL | undefined {
	const filter: Record<string, string> = {};
	const id = params.get('externalReferenceId') ?? params.get('externalReferenceID');
	const source = params.get('externalReferenceSource');
	if (id) filter.referenceId = id;
	if (source) filter.referenceSource = source;
	return Object.keys(filter).length
		? sql`${column} @> ${JSON.stringify([filter])}::jsonb`
		: undefined;
}
