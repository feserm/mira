import { OBSERVATION_SEARCH_FIELDS, searchObservations } from '$lib/server/brapi/observations';
import { searchHandler } from '$lib/server/brapi/search';
import type { RequestHandler } from './$types';

/** Searches the ARC's observations, synchronously: the 200 answer holds the results
 *  (`$lib/server/brapi/search.ts`). */
export const POST: RequestHandler = searchHandler(OBSERVATION_SEARCH_FIELDS, searchObservations);
