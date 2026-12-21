/**
 * BrAPI search (`POST /search/{entity}`), answered synchronously: the results come back in the 200
 * answer, paged by the `page`/`pageSize` of the body, and MIRA never hands out a `searchResultsDbId`
 * (so `GET /search/{entity}/{searchResultsDbId}` is not offered). An ARC is small enough that a
 * search costs what the matching GET costs.
 *
 * A search body is the GET filters as lists: `germplasmDbIds` for `germplasmDbId`, plus a few filters
 * GET does not have (names, PUIs). The GET handlers and the search handlers of one entity build the
 * same filter object (GET as one-element lists, `filterFromParams`) and run the same query, so the two
 * cannot drift apart. Within one field the values are alternatives (any of them); fields combine with
 * AND. An absent, `null` or empty field does not filter.
 *
 * A body field MIRA does not know is a 400, not ignored: an ignored filter would answer more than the
 * client asked for, and it could not tell.
 */
import { and, eq, inArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { RequestEvent } from '@sveltejs/kit';
import { db } from '$lib/server/db';
import { resolveReadableArc } from '$lib/server/brapi/arc';
import { authenticateBrapi, brapiError } from '$lib/server/brapi/auth';
import { parseJsonBody, readBodyText } from '$lib/server/brapi/body';
import {
	DEFAULT_PAGE_SIZE,
	brapiJson,
	brapiListResponse,
	isDbId
} from '$lib/server/brapi/response';

/** The largest search body read. 10,000 ids are about 400 KB of JSON. */
export const MAX_SEARCH_BODY_BYTES = 1024 * 1024;
/** The most filter values one search may hold, all fields together. Each is a query parameter, and
 *  Postgres takes at most 65,535 of them in one statement. */
export const MAX_SEARCH_VALUES = 10_000;

/** One `observationLevels` entry: matches a unit whose own level has every field given. */
export interface Level {
	levelName?: string;
	levelOrder?: string;
	levelCode?: string;
}
/** One `observationLevelRelationships` entry: matches a unit with an ancestor level that has every
 *  field given. */
export interface LevelRelationship extends Level {
	observationUnitDbId?: string;
}

type Kinds = {
	strings: string[];
	levels: Level[];
	relationships: LevelRelationship[];
	boolean: boolean;
	timestamp: Date;
};
/** The body fields one search endpoint accepts, by kind. `page` and `pageSize` are always accepted. */
export type SearchFields = Readonly<Record<string, keyof Kinds>>;
/** The filter a search body (or a GET query) parses into. */
export type SearchFilter<S extends SearchFields> = { -readonly [K in keyof S]?: Kinds[S[K]] };

export interface SearchRequest<S extends SearchFields> {
	filter: SearchFilter<S>;
	page: number;
	pageSize: number;
}

/** The external reference filters every search request schema has. */
export const EXTERNAL_REFERENCE_FIELDS = {
	externalReferenceIds: 'strings',
	externalReferenceSources: 'strings'
} as const satisfies SearchFields;

/** Deprecated spellings, read as the field they name. */
const ALIASES: Record<string, string> = { externalReferenceIDs: 'externalReferenceIds' };

const LEVEL_KEYS = new Set(['levelName', 'levelOrder', 'levelCode']);
const RELATIONSHIP_KEYS = new Set([...LEVEL_KEYS, 'observationUnitDbId']);

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

/** A key from the body, shortened so an error never carries much of what the client sent. */
const quote = (key: string) => JSON.stringify(key.length > 64 ? `${key.slice(0, 64)}...` : key);

function parsePaging(name: string, value: unknown, min: number): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min)
		brapiError(400, `${name} must be an integer of at least ${min}`);
	return value;
}

function parseLevels(key: string, value: unknown, allowed: Set<string>): LevelRelationship[] {
	if (!Array.isArray(value)) brapiError(400, `${key} must be an array of objects`);
	const levels: LevelRelationship[] = [];
	for (const entry of value) {
		if (!isObject(entry)) brapiError(400, `${key} must be an array of objects`);
		const level: Record<string, string> = {};
		for (const [field, v] of Object.entries(entry)) {
			if (!allowed.has(field))
				brapiError(
					400,
					`${key} entries have no field ${quote(field)}; known: ${[...allowed].join(', ')}`
				);
			if (v === null) continue;
			if (field === 'levelOrder' ? !Number.isInteger(v) : typeof v !== 'string')
				brapiError(
					400,
					`${key}.${field} must be ${field === 'levelOrder' ? 'an integer' : 'a string'}`
				);
			level[field] = String(v);
		}
		// An entry without fields would match every unit, which is the same as no filter.
		if (Object.keys(level).length) levels.push(level);
	}
	return levels;
}

/**
 * Checks a parsed search body against the fields of one endpoint. Throws 400 (BrAPI envelope) for
 * anything that is not a JSON object, for unknown fields, for a value of the wrong type and for more
 * than `MAX_SEARCH_VALUES` values.
 */
export function parseSearchRequest<S extends SearchFields>(
	body: unknown,
	fields: S
): SearchRequest<S> {
	if (!isObject(body)) brapiError(400, 'The body must be a JSON object of search filters');

	const filter: Record<string, unknown> = {};
	let page = 0;
	let pageSize = DEFAULT_PAGE_SIZE;
	let values = 0;
	const unknown: string[] = [];

	for (const [given, value] of Object.entries(body)) {
		const key = ALIASES[given] ?? given;
		if (value === null) continue;
		if (key === 'page') {
			page = parsePaging('page', value, 0);
			continue;
		}
		if (key === 'pageSize') {
			pageSize = parsePaging('pageSize', value, 1);
			continue;
		}
		const kind = Object.hasOwn(fields, key) ? fields[key] : undefined;
		switch (kind) {
			case undefined:
				unknown.push(given);
				break;
			case 'strings': {
				if (!Array.isArray(value) || !value.every((v) => typeof v === 'string'))
					brapiError(400, `${given} must be an array of strings`);
				// `externalReferenceIDs` and `externalReferenceIds` together: both lists count.
				const list = [...((filter[key] as string[] | undefined) ?? []), ...value];
				if (list.length) filter[key] = list;
				values += value.length;
				break;
			}
			case 'levels':
			case 'relationships': {
				const levels = parseLevels(
					given,
					value,
					kind === 'levels' ? LEVEL_KEYS : RELATIONSHIP_KEYS
				);
				if (levels.length) filter[key] = levels;
				values += levels.length;
				break;
			}
			case 'boolean':
				if (typeof value !== 'boolean') brapiError(400, `${given} must be true or false`);
				filter[key] = value;
				break;
			case 'timestamp': {
				const date = typeof value === 'string' ? new Date(value) : undefined;
				if (!date || Number.isNaN(date.getTime()))
					brapiError(400, `${given} must be an ISO 8601 timestamp`);
				filter[key] = date;
				break;
			}
		}
	}

	if (unknown.length)
		brapiError(
			400,
			`Unknown search field${unknown.length > 1 ? 's' : ''}: ${unknown.slice(0, 5).map(quote).join(', ')}${unknown.length > 5 ? ', ...' : ''}`
		);
	if (values > MAX_SEARCH_VALUES)
		brapiError(400, `A search may hold at most ${MAX_SEARCH_VALUES} filter values, not ${values}`);
	return { filter: filter as SearchFilter<S>, page, pageSize };
}

/** Reads and checks the body of a `POST /search/{entity}`. An empty body is a search without filters. */
export async function readSearchRequest<S extends SearchFields>(
	request: Request,
	fields: S
): Promise<SearchRequest<S>> {
	const text = await readBodyText(request, MAX_SEARCH_BODY_BYTES);
	return parseSearchRequest(text.trim() === '' ? {} : parseJsonBody(text), fields);
}

/**
 * The `POST` handler of `/search/{entity}`: a read, so any caller who may read the ARC may search it,
 * with a token of either scope or the session cookie, like the GET. Always answers 200 with the
 * page of results (never 202).
 */
export function searchHandler<S extends SearchFields, T>(
	fields: S,
	search: (
		arcId: number,
		filter: SearchFilter<S>,
		page: number,
		pageSize: number
	) => Promise<{ data: T[]; totalCount: number }>
) {
	return async (event: RequestEvent<{ repo: string }>): Promise<Response> => {
		await authenticateBrapi(event);
		const arcId = await resolveReadableArc(event);
		const { filter, page, pageSize } = await readSearchRequest(event.request, fields);
		const { data, totalCount } = await search(arcId, filter, page, pageSize);
		return brapiJson(brapiListResponse(data, page, pageSize, totalCount));
	};
}

type StringKeys<S extends SearchFields> = {
	[K in keyof S]: S[K] extends 'strings' ? K : never;
}[keyof S];

/**
 * The list filters of a GET query: each query parameter named in `names` becomes a one-element list
 * of the search field it maps to. An empty parameter does not filter. Two parameters that map to the
 * same field (a deprecated spelling) give the first one present.
 */
export function filterFromParams<S extends SearchFields>(
	params: URLSearchParams,
	names: Readonly<Record<string, StringKeys<S>>>
): SearchFilter<S> {
	const filter: Record<string, string[]> = {};
	for (const [param, key] of Object.entries(names)) {
		const value = params.get(param);
		if (value && !filter[key as string]) filter[key as string] = [value];
	}
	return filter as SearchFilter<S>;
}

/** GET's external reference parameters, for `filterFromParams`. */
export const EXTERNAL_REFERENCE_PARAMS = {
	externalReferenceId: 'externalReferenceIds',
	externalReferenceID: 'externalReferenceIds',
	externalReferenceSource: 'externalReferenceSources'
} as const;

// ---------------------------------------------------------------------------------------------------
// Filter builders. Each returns undefined for "no filter", which `and()` drops.

/** `column` is any of `values`. */
export function anyOf(column: AnyPgColumn | SQL, values: string[] | undefined): SQL | undefined {
	// (one overload per kind of column: the union needs telling which)
	return values?.length ? inArray(column as SQL, values) : undefined;
}

/**
 * A filter on DbIds. Every id MIRA hands out is a UUID, so a value that is not one matches nothing;
 * passing it on would make Postgres reject the query with a 500. When no value is a UUID the filter
 * matches nothing at all.
 */
export function withDbIds(
	values: string[] | undefined,
	build: (ids: string[]) => SQL | undefined
): SQL | undefined {
	if (!values?.length) return undefined;
	const ids = values.filter(isDbId);
	return ids.length ? build(ids) : sql`false`;
}

/** `column` (a uuid) is any of the ids in `values`. */
export function anyDbId(column: AnyPgColumn, values: string[] | undefined): SQL | undefined {
	return withDbIds(values, (ids) => inArray(column, ids));
}

type ArcTable = PgTable & { id: AnyPgColumn; arcId: AnyPgColumn };

/** The ids of the ARC's rows of `table` that satisfy `where`, as a subquery. */
export function idsWhere(table: ArcTable, arcId: number, where: SQL | undefined): SQLWrapper {
	return db
		.select({ id: table.id })
		.from(table)
		.where(and(eq(table.arcId, arcId), where));
}

/** `column` points at a row of `table` (in the same ARC) whose `field` is any of `values`: how the
 *  name and PUI filters (`studyNames`, `observationVariablePUIs`, ...) are answered. */
export function refersTo(
	column: AnyPgColumn,
	table: ArcTable,
	field: AnyPgColumn,
	arcId: number,
	values: string[] | undefined
): SQL | undefined {
	return values?.length
		? inArray(column, idsWhere(table, arcId, inArray(field, values)))
		: undefined;
}

const list = (values: string[]) =>
	sql.join(
		values.map((v) => sql`${v}`),
		sql`, `
	);

/** `externalReferenceIds` and `externalReferenceSources` on a jsonb `externalReferences` column: one
 *  of the references has any of the ids and any of the sources. */
export function externalReferenceMatch(
	column: AnyPgColumn,
	filter: { externalReferenceIds?: string[]; externalReferenceSources?: string[] }
): SQL | undefined {
	const { externalReferenceIds: ids, externalReferenceSources: sources } = filter;
	if (!ids?.length && !sources?.length) return undefined;
	return sql`exists (
		select 1 from jsonb_array_elements(coalesce(${column}, '[]'::jsonb)) as ref
		where ${and(
			ids?.length ? sql`ref->>'referenceId' in (${list(ids)})` : undefined,
			sources?.length ? sql`ref->>'referenceSource' in (${list(sources)})` : undefined
		)}
	)`;
}

/** GET's `externalReferenceId` (or its deprecated spelling `externalReferenceID`) and
 *  `externalReferenceSource` parameters, on a jsonb `externalReferences` column. */
export function externalReferenceFilter(
	params: URLSearchParams,
	column: AnyPgColumn
): SQL | undefined {
	return externalReferenceMatch(
		column,
		filterFromParams<typeof EXTERNAL_REFERENCE_FIELDS>(params, EXTERNAL_REFERENCE_PARAMS)
	);
}

/** Any of several alternatives; undefined when there are none. */
export function anyOfConditions(conditions: (SQL | undefined)[]): SQL | undefined {
	return conditions.length ? or(...conditions) : undefined;
}
