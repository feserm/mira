import { and, asc, countDistinct, eq, isNotNull } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { study } from '$lib/server/db/schema';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import { brapiJson, brapiListResponse, parseBrapiPagination } from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

/** The study types the ARC's studies state, each once, in alphabetical order. */
export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const { page, pageSize } = parseBrapiPagination(event.url.searchParams);

	const where = and(eq(study.arcId, arcId), isNotNull(study.studyType));

	const [rows, [{ totalCount }]] = await Promise.all([
		db
			.selectDistinct({ studyType: study.studyType })
			.from(study)
			.where(where)
			.orderBy(asc(study.studyType))
			.limit(pageSize)
			.offset(page * pageSize),
		db
			.select({ totalCount: countDistinct(study.studyType) })
			.from(study)
			.where(where)
	]);

	const data = rows.map((r) => r.studyType!);

	return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
};
