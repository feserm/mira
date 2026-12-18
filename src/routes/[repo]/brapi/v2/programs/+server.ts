import { and, asc, count, eq, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { program } from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import type { BrapiProgram } from '$lib/types/brapi/core';
import {
	brapiJson,
	brapiListResponse,
	parseBrapiPagination,
	hasMalformedDbId
} from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

/**
 * The ARC's program: the GitLab group that holds the ARC's project (Load makes it from what Extract
 * recorded, see load.ts). At most one per ARC, and the ARC's trial points at it.
 */
export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const params = event.url.searchParams;
	const { page, pageSize } = parseBrapiPagination(params);
	if (hasMalformedDbId(params)) return brapiJson(brapiListResponse([], page, pageSize, 0));

	const programDbId = params.get('programDbId');
	const programName = params.get('programName');
	const abbreviation = params.get('abbreviation');
	const programType = params.get('programType');
	const commonCropName = params.get('commonCropName');
	const externalReferenceId =
		params.get('externalReferenceId') ?? params.get('externalReferenceID');
	const externalReferenceSource = params.get('externalReferenceSource');

	const externalReferenceFilter: Record<string, string> = {};
	if (externalReferenceId) externalReferenceFilter.referenceId = externalReferenceId;
	if (externalReferenceSource) externalReferenceFilter.referenceSource = externalReferenceSource;

	const where = and(
		eq(program.arcId, arcId),
		programDbId ? eq(program.id, programDbId) : undefined,
		programName ? eq(program.name, programName) : undefined,
		abbreviation ? eq(program.abbreviation, abbreviation) : undefined,
		// Compared as text: an unknown programType matches nothing rather than failing the enum cast.
		programType ? sql`${program.programType}::text = ${programType}` : undefined,
		commonCropName ? eq(program.commonCropName, commonCropName) : undefined,
		Object.keys(externalReferenceFilter).length
			? sql`${program.externalReferences} @> ${JSON.stringify([externalReferenceFilter])}::jsonb`
			: undefined
	);

	const [rows, [{ totalCount }]] = await Promise.all([
		db
			.select()
			.from(program)
			.where(where)
			.orderBy(asc(program.id))
			.limit(pageSize)
			.offset(page * pageSize),
		db.select({ totalCount: count() }).from(program).where(where)
	]);

	const data: BrapiProgram[] = rows.map((p) => ({
		programDbId: p.id,
		programName: p.name,
		abbreviation: p.abbreviation,
		commonCropName: p.commonCropName,
		documentationURL: p.documentationUrl,
		fundingInformation: p.fundingInformation,
		leadPersonDbId: p.leadPersonId,
		// No ARC names a lead person yet, so there is no person to take the name from.
		leadPersonName: null,
		objective: p.objective,
		programType: p.programType,
		externalReferences: p.externalReferences ?? [],
		additionalInfo: p.additionalInfo ?? {}
	}));

	return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
};
