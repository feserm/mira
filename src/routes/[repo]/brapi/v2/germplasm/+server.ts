import { resolveReadableArc } from '$lib/server/brapi/arc';
import { germplasmFilterFromParams, searchGermplasm } from '$lib/server/brapi/germplasm';
import {
	brapiJson,
	brapiListResponse,
	parseBrapiPagination,
	hasMalformedDbId
} from '$lib/server/brapi/response';
import { authenticateBrapi } from '$lib/server/brapi/auth';
import type { RequestHandler } from './$types';

/** The filters are `POST /search/germplasm`'s, one value each (`$lib/server/brapi/germplasm.ts`). */
export const GET: RequestHandler = async (event) => {
	await authenticateBrapi(event);

	const arcId = await resolveReadableArc(event);

	const params = event.url.searchParams;
	const { page, pageSize } = parseBrapiPagination(params);
	if (hasMalformedDbId(params)) return brapiJson(brapiListResponse([], page, pageSize, 0));

	const { data, totalCount } = await searchGermplasm(
		arcId,
		germplasmFilterFromParams(params),
		page,
		pageSize
	);
	return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
};
