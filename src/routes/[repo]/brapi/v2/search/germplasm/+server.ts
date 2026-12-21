import { GERMPLASM_SEARCH_FIELDS, searchGermplasm } from '$lib/server/brapi/germplasm';
import { searchHandler } from '$lib/server/brapi/search';
import type { RequestHandler } from './$types';

/** Searches the ARC's germplasm, synchronously: the 200 answer holds the results
 *  (`$lib/server/brapi/search.ts`). */
export const POST: RequestHandler = searchHandler(GERMPLASM_SEARCH_FIELDS, searchGermplasm);
