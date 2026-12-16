import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { observationVariable } from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import { selectVariables, toBrapiVariable } from '$lib/server/brapi/variables';
import { brapiJson, brapiSingleResponse, isDbId } from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);
	const { observationVariableDbId } = event.params;
	if (!isDbId(observationVariableDbId)) {
		error(404, `Unknown observationVariableDbId: "${observationVariableDbId}"`);
	}

	const [row] = await selectVariables().where(
		and(eq(observationVariable.arcId, arcId), eq(observationVariable.id, observationVariableDbId))
	);
	if (!row) error(404, `Unknown observationVariableDbId: "${observationVariableDbId}"`);

	return brapiJson(brapiSingleResponse(toBrapiVariable(row)));
};
