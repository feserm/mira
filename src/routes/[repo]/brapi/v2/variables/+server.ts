import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	method,
	observationVariable,
	scale,
	study,
	studyObservationVariable,
	trait,
	trial
} from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import { externalReferenceFilter } from '$lib/server/brapi/observation-unit-filters';
import { selectVariables, toBrapiVariable } from '$lib/server/brapi/variables';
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

	const studyDbId = params.get('studyDbId');
	const trialDbId = params.get('trialDbId');
	const programDbId = params.get('programDbId');
	const equals = (column: Parameters<typeof eq>[0], name: string) => {
		const value = params.get(name);
		return value ? eq(column, value) : undefined;
	};

	// A variable belongs to a study when the study measured it (study_observation_variable).
	const studyScope =
		studyDbId || trialDbId || programDbId
			? inArray(
					observationVariable.id,
					db
						.select({ id: studyObservationVariable.observationVariableId })
						.from(studyObservationVariable)
						.innerJoin(study, eq(studyObservationVariable.studyId, study.id))
						.leftJoin(trial, eq(study.trialId, trial.id))
						.where(
							and(
								studyDbId ? eq(study.id, studyDbId) : undefined,
								trialDbId ? eq(study.trialId, trialDbId) : undefined,
								programDbId ? eq(trial.programId, programDbId) : undefined
							)
						)
				)
			: undefined;

	const where = and(
		eq(observationVariable.arcId, arcId),
		equals(observationVariable.id, 'observationVariableDbId'),
		equals(observationVariable.observationVariableName, 'observationVariableName'),
		equals(observationVariable.observationVariablePui, 'observationVariablePUI'),
		equals(observationVariable.commonCropName, 'commonCropName'),
		equals(observationVariable.ontologyId, 'ontologyDbId'),
		equals(method.id, 'methodDbId'),
		equals(method.methodName, 'methodName'),
		equals(method.methodPui, 'methodPUI'),
		equals(scale.id, 'scaleDbId'),
		equals(scale.scaleName, 'scaleName'),
		equals(scale.scalePui, 'scalePUI'),
		equals(trait.traitClass, 'traitClass'),
		equals(trait.id, 'traitDbId'),
		equals(trait.traitName, 'traitName'),
		equals(trait.traitPui, 'traitPUI'),
		studyScope,
		externalReferenceFilter(params, observationVariable.externalReferences)
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		selectVariables()
			.where(where)
			.orderBy(asc(observationVariable.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db
			.select({ totalCount: count() })
			.from(observationVariable)
			.innerJoin(trait, eq(observationVariable.traitId, trait.id))
			.innerJoin(method, eq(observationVariable.methodId, method.id))
			.innerJoin(scale, eq(observationVariable.scaleId, scale.id))
			.where(where)
	]);

	return brapiJson(brapiListResponse(rows.map(toBrapiVariable), page, pageSize, totalCount));
};
