import { and, asc, count, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	breedingMethod,
	germplasm,
	observationUnit,
	pedigreeNode,
	pedigreeNodeParent,
	study,
	trial
} from '$lib/server/db/schema';
import { unitProgramFilters } from '$lib/server/brapi/observation-unit-filters';
import {
	EXTERNAL_REFERENCE_FIELDS,
	EXTERNAL_REFERENCE_PARAMS,
	anyDbId,
	anyOf,
	anyOfConditions,
	externalReferenceMatch,
	filterFromParams,
	refersTo,
	withDbIds,
	type SearchFilter
} from '$lib/server/brapi/search';
import type { BrapiGermplasm } from '$lib/types/brapi/core';

/** The body fields of `POST /search/germplasm` (BrAPI 2.1 `GermplasmSearchRequest`). */
export const GERMPLASM_SEARCH_FIELDS = {
	...EXTERNAL_REFERENCE_FIELDS,
	accessionNumbers: 'strings',
	binomialNames: 'strings',
	collections: 'strings',
	commonCropNames: 'strings',
	familyCodes: 'strings',
	genus: 'strings',
	germplasmDbIds: 'strings',
	germplasmNames: 'strings',
	germplasmPUIs: 'strings',
	instituteCodes: 'strings',
	parentDbIds: 'strings',
	progenyDbIds: 'strings',
	programDbIds: 'strings',
	programNames: 'strings',
	species: 'strings',
	studyDbIds: 'strings',
	studyNames: 'strings',
	synonyms: 'strings',
	trialDbIds: 'strings',
	trialNames: 'strings'
} as const;
export type GermplasmFilter = SearchFilter<typeof GERMPLASM_SEARCH_FIELDS>;

/** The filters of `GET /germplasm`. */
export function germplasmFilterFromParams(params: URLSearchParams): GermplasmFilter {
	return filterFromParams<typeof GERMPLASM_SEARCH_FIELDS>(params, {
		...EXTERNAL_REFERENCE_PARAMS,
		accessionNumber: 'accessionNumbers',
		binomialName: 'binomialNames',
		collection: 'collections',
		commonCropName: 'commonCropNames',
		genus: 'genus',
		germplasmDbId: 'germplasmDbIds',
		germplasmName: 'germplasmNames',
		germplasmPUI: 'germplasmPUIs',
		parentDbId: 'parentDbIds',
		progenyDbId: 'progenyDbIds',
		programDbId: 'programDbIds',
		species: 'species',
		studyDbId: 'studyDbIds',
		synonym: 'synonyms',
		trialDbId: 'trialDbIds'
	});
}

/** One page of the ARC's germplasm that matches `f`, ordered by DbId, and how many match in all. */
export async function searchGermplasm(
	arcId: number,
	f: GermplasmFilter,
	page: number,
	pageSize: number
): Promise<{ data: BrapiGermplasm[]; totalCount: number }> {
	// Germplasm is per ARC (docs/adr/0005-faithful-arc-view.md), so every germplasm the ARC declares
	// is listed, used by an observation unit or not. Programs, studies and trials are
	// observation-unit-level associations, so they narrow through the ARC's observation units: one
	// unit must match all of them.
	const unitConditions = [
		...unitProgramFilters(arcId, f),
		anyDbId(observationUnit.studyId, f.studyDbIds),
		refersTo(observationUnit.studyId, study, study.name, arcId, f.studyNames),
		anyDbId(observationUnit.trialId, f.trialDbIds),
		refersTo(observationUnit.trialId, trial, trial.name, arcId, f.trialNames)
	].filter((c) => c !== undefined);
	const byObservationUnit = unitConditions.length
		? inArray(
				germplasm.id,
				db
					.select({ germplasmId: observationUnit.germplasmId })
					.from(observationUnit)
					.where(
						and(
							eq(observationUnit.arcId, arcId),
							isNotNull(observationUnit.germplasmId),
							...unitConditions
						)
					)
			)
		: undefined;

	const where = and(
		eq(germplasm.arcId, arcId),
		byObservationUnit,
		anyOf(germplasm.commonCropName, f.commonCropNames),
		anyDbId(germplasm.id, f.germplasmDbIds),
		anyOf(germplasm.germplasmName, f.germplasmNames),
		anyOf(germplasm.germplasmPui, f.germplasmPUIs),
		anyOf(germplasm.accessionNumber, f.accessionNumbers),
		anyOf(germplasm.collection, f.collections),
		anyOf(germplasm.instituteCode, f.instituteCodes),
		anyOf(germplasm.genus, f.genus),
		anyOf(germplasm.species, f.species),
		anyOf(sql`${germplasm.genus} || ' ' || ${germplasm.species}`, f.binomialNames),
		anyOfConditions(
			(f.synonyms ?? []).map(
				(synonym) => sql`${germplasm.synonyms} @> ${JSON.stringify([{ synonym }])}::jsonb`
			)
		),
		f.familyCodes?.length
			? inArray(
					germplasm.id,
					db
						.select({ germplasmId: pedigreeNode.germplasmId })
						.from(pedigreeNode)
						.where(
							and(eq(pedigreeNode.arcId, arcId), inArray(pedigreeNode.familyCode, f.familyCodes))
						)
				)
			: undefined,
		// a germplasm whose pedigree names any of the parents
		withDbIds(f.parentDbIds, (ids) =>
			inArray(
				germplasm.id,
				db
					.select({ germplasmId: pedigreeNode.germplasmId })
					.from(pedigreeNode)
					.innerJoin(pedigreeNodeParent, eq(pedigreeNodeParent.pedigreeNodeId, pedigreeNode.id))
					.where(and(eq(pedigreeNode.arcId, arcId), inArray(pedigreeNodeParent.germplasmId, ids)))
			)
		),
		// a germplasm that is a parent of any of the progeny
		withDbIds(f.progenyDbIds, (ids) =>
			inArray(
				germplasm.id,
				db
					.select({ germplasmId: pedigreeNodeParent.germplasmId })
					.from(pedigreeNodeParent)
					.innerJoin(pedigreeNode, eq(pedigreeNode.id, pedigreeNodeParent.pedigreeNodeId))
					.where(and(eq(pedigreeNode.arcId, arcId), inArray(pedigreeNode.germplasmId, ids)))
			)
		),
		externalReferenceMatch(germplasm.externalReferences, f)
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		db
			.select({ germplasm, breedingMethodName: breedingMethod.breedingMethodName })
			.from(germplasm)
			.leftJoin(
				breedingMethod,
				and(
					eq(germplasm.breedingMethodId, breedingMethod.id),
					eq(breedingMethod.arcId, germplasm.arcId)
				)
			)
			.where(where)
			.orderBy(asc(germplasm.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db.select({ totalCount: count() }).from(germplasm).where(where)
	]);

	const data: BrapiGermplasm[] = rows.map(({ germplasm: g, breedingMethodName }) => ({
		germplasmDbId: g.id,
		germplasmName: g.germplasmName,
		germplasmPUI: g.germplasmPui,
		commonCropName: g.commonCropName,
		accessionNumber: g.accessionNumber,
		acquisitionDate: g.acquisitionDate,
		biologicalStatusOfAccessionCode: g.biologicalStatusOfAccessionCode,
		biologicalStatusOfAccessionDescription: g.biologicalStatusOfAccessionDescription,
		breedingMethodDbId: g.breedingMethodId,
		breedingMethodName,
		collection: g.collection,
		countryOfOriginCode: g.countryOfOriginCode,
		defaultDisplayName: g.defaultDisplayName,
		documentationURL: g.documentationUrl,
		donors: g.donors ?? [],
		genus: g.genus,
		germplasmOrigin: g.germplasmOrigin ?? [],
		germplasmPreprocessing: g.germplasmPreprocessing,
		instituteCode: g.instituteCode,
		instituteName: g.instituteName,
		pedigree: g.pedigree,
		seedSource: g.seedSource,
		seedSourceDescription: g.seedSourceDescription,
		species: g.species,
		speciesAuthority: g.speciesAuthority,
		storageTypes: g.storageTypes ?? [],
		subtaxa: g.subtaxa,
		subtaxaAuthority: g.subtaxaAuthority,
		synonyms: g.synonyms ?? [],
		taxonIds: g.taxonIds ?? [],
		externalReferences: g.externalReferences ?? [],
		additionalInfo: g.additionalInfo ?? {}
	}));

	return { data, totalCount };
}
