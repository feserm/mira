import {
	OBSERVATION_UNIT_SEARCH_FIELDS,
	searchObservationUnits
} from '$lib/server/brapi/observation-units';
import { searchHandler } from '$lib/server/brapi/search';
import type { RequestHandler } from './$types';

/** Searches the ARC's observation units, synchronously: the 200 answer holds the results
 *  (`$lib/server/brapi/search.ts`). */
export const POST: RequestHandler = searchHandler(
	OBSERVATION_UNIT_SEARCH_FIELDS,
	searchObservationUnits
);
