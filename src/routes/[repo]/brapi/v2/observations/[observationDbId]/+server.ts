import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { observation } from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import { selectObservations, toBrapiObservation } from '$lib/server/brapi/observations';
import { brapiJson, brapiSingleResponse, isDbId } from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);
	const { observationDbId } = event.params;
	if (!isDbId(observationDbId)) error(404, `Unknown observationDbId: "${observationDbId}"`);

	const [row] = await selectObservations().where(
		and(eq(observation.arcId, arcId), eq(observation.id, observationDbId))
	);
	if (!row) error(404, `Unknown observationDbId: "${observationDbId}"`);

	return brapiJson(brapiSingleResponse(toBrapiObservation(row)));
};
