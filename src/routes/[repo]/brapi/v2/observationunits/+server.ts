import { and, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { observationUnit } from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import {
	observationUnitFilterFromParams,
	searchObservationUnits
} from '$lib/server/brapi/observation-units';
import {
	brapiJson,
	brapiListResponse,
	parseBrapiPagination,
	hasMalformedDbId,
	isDbId
} from '$lib/server/brapi/response';
import { authenticateBrapi, brapiError } from '$lib/server/brapi/auth';
import { readJsonBody } from '$lib/server/brapi/body';
import { postedStudyIds, resolveUnits } from '$lib/server/write/resolve-units';
import { config } from '$lib/server/env';
import type { RequestHandler } from './$types';

/** The filters are `POST /search/observationunits`'s, one value each
 *  (`$lib/server/brapi/observation-units.ts`). */
export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const params = event.url.searchParams;
	const { page, pageSize } = parseBrapiPagination(params);
	const filter = observationUnitFilterFromParams(params);
	if (hasMalformedDbId(params)) return brapiJson(brapiListResponse([], page, pageSize, 0));

	const { data, totalCount } = await searchObservationUnits(arcId, filter, page, pageSize);
	return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
};

/**
 * Resolve-only (docs/adr/0007-write-back-observations.md section 3): GridScore posts its units, with
 * their observations nested and without unit IDs, before `POST /observations`. Each one is matched to
 * the stored unit of its study at the same grid position and echoed with the server's
 * `observationUnitDbId` and `observationUnitName` (`write/resolve-units.ts`). A unit that matches none
 * or several is left out and named in `metadata.status`. Never creates or changes a unit.
 */
export const POST: RequestHandler = async (event) => {
	await authenticateBrapi(event, { write: true });

	const arcId = await resolveReadableArc(event);

	const posted = await readJsonBody(event.request);
	if (!Array.isArray(posted)) brapiError(400, 'The body must be a JSON array of observation units');

	// Only this ARC's units of the posted studies; a study id of another ARC matches nothing.
	const studyIds = postedStudyIds(posted).filter(isDbId);
	const stored = studyIds.length
		? await db
				.select({
					id: observationUnit.id,
					name: observationUnit.observationUnitName,
					studyId: observationUnit.studyId,
					position: observationUnit.observationUnitPosition
				})
				.from(observationUnit)
				.where(and(eq(observationUnit.arcId, arcId), inArray(observationUnit.studyId, studyIds)))
		: [];

	const { data, status } = resolveUnits(
		posted,
		stored.map((u) => ({
			id: u.id,
			name: u.name,
			studyId: u.studyId,
			positionX: u.position?.positionCoordinateX,
			positionY: u.position?.positionCoordinateY
		}))
	);
	const body = brapiListResponse(data, 0, Math.max(data.length, 1), data.length);
	body.metadata.status = status;
	// GridScore workaround (WRITE_RESOLVE_DELAY_MS, env-schema.ts): its export starts GET /observationunits
	// just before this POST and only reads the GET's result once this answer is in, without waiting for
	// it. Holding the answer back lets the GET finish first. A race, not a guarantee.
	if (config.writeResolveDelayMs > 0)
		await new Promise((resolve) => setTimeout(resolve, config.writeResolveDelayMs));
	return brapiJson(body);
};
