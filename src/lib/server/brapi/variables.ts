import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { method, observationVariable, scale, trait } from '$lib/server/db/schema';
import type { BrapiObservationVariable } from '$lib/types/brapi/phenotyping';

/** Variables with their trait, method and scale, for GET /variables and /variables/{id}. Variables
 *  are arc-scoped, and so are the three parts they are made of (see etl/observations.ts). */
export function selectVariables() {
	return db
		.select({ observationVariable, trait, method, scale })
		.from(observationVariable)
		.innerJoin(trait, eq(observationVariable.traitId, trait.id))
		.innerJoin(method, eq(observationVariable.methodId, method.id))
		.innerJoin(scale, eq(observationVariable.scaleId, scale.id));
}

type VariableRow = Awaited<ReturnType<ReturnType<typeof selectVariables>['execute']>>[number];

export function toBrapiVariable({
	observationVariable: v,
	trait: t,
	method: m,
	scale: s
}: VariableRow): BrapiObservationVariable {
	return {
		observationVariableDbId: v.id,
		observationVariableName: v.observationVariableName,
		observationVariablePUI: v.observationVariablePui,
		commonCropName: v.commonCropName,
		contextOfUse: v.contextOfUse,
		defaultValue: v.defaultValue,
		documentationURL: v.documentationUrl,
		growthStage: v.growthStage,
		institution: v.institution,
		language: v.language,
		scientist: v.scientist,
		status: v.status,
		submissionTimestamp: v.submissionTimestamp?.toISOString() ?? null,
		synonyms: v.synonyms ?? [],
		trait: {
			traitDbId: t.id,
			traitName: t.traitName,
			traitPUI: t.traitPui,
			traitDescription: t.traitDescription,
			traitClass: t.traitClass,
			attribute: t.attribute,
			attributePUI: t.attributePui,
			entity: t.entity,
			entityPUI: t.entityPui,
			mainAbbreviation: t.mainAbbreviation,
			alternativeAbbreviations: t.alternativeAbbreviations ?? [],
			status: t.status,
			synonyms: t.synonyms ?? [],
			externalReferences: t.externalReferences ?? [],
			additionalInfo: t.additionalInfo ?? {}
		},
		method: {
			methodDbId: m.id,
			methodName: m.methodName,
			methodPUI: m.methodPui,
			methodClass: m.methodClass,
			description: m.description,
			formula: m.formula,
			bibliographicalReference: m.bibliographicalReference,
			externalReferences: m.externalReferences ?? [],
			additionalInfo: m.additionalInfo ?? {}
		},
		scale: {
			scaleDbId: s.id,
			scaleName: s.scaleName,
			scalePUI: s.scalePui,
			dataType: s.dataType,
			decimalPlaces: s.decimalPlaces,
			units: s.units,
			validValues: s.validValues ?? null,
			externalReferences: s.externalReferences ?? [],
			additionalInfo: s.additionalInfo ?? {}
		},
		externalReferences: v.externalReferences ?? [],
		additionalInfo: v.additionalInfo ?? {}
	};
}
