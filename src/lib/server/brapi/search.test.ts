/** The search body parser (`parseSearchRequest`), without a database: what a body may hold and what
 *  it parses into. The searches themselves are in `routes/[repo]/brapi/v2/search/search.test.ts`. */
import { describe, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { MAX_SEARCH_VALUES, filterFromParams, parseSearchRequest } from './search';

vi.mock('$lib/server/db', () => ({ db: {} }));
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const FIELDS = {
	externalReferenceIds: 'strings',
	germplasmNames: 'strings',
	observationLevels: 'levels',
	observationLevelRelationships: 'relationships',
	includeObservations: 'boolean',
	observationTimeStampRangeStart: 'timestamp'
} as const;

/** The status and message of the 400 that `body` gets. */
function rejection(body: unknown): { status: number; message: string } {
	try {
		parseSearchRequest(body, FIELDS);
	} catch (e) {
		if (isHttpError(e)) return { status: e.status, message: e.body.message };
		throw e;
	}
	throw new Error('accepted');
}

describe('parseSearchRequest', () => {
	it('reads lists, levels, booleans, timestamps and paging', () => {
		const parsed = parseSearchRequest(
			{
				germplasmNames: ['Seed-A', 'Seed-B'],
				observationLevels: [{ levelName: 'plot', levelOrder: 2 }],
				observationLevelRelationships: [{ levelCode: 'B1', observationUnitDbId: 'x' }],
				includeObservations: true,
				observationTimeStampRangeStart: '2024-04-01T00:00:00Z',
				page: 2,
				pageSize: 10
			},
			FIELDS
		);
		expect(parsed).toEqual({
			filter: {
				germplasmNames: ['Seed-A', 'Seed-B'],
				observationLevels: [{ levelName: 'plot', levelOrder: '2' }],
				observationLevelRelationships: [{ levelCode: 'B1', observationUnitDbId: 'x' }],
				includeObservations: true,
				observationTimeStampRangeStart: new Date('2024-04-01T00:00:00Z')
			},
			page: 2,
			pageSize: 10
		});
	});

	it('treats an empty object, null and empty lists as no filter, with the default paging', () => {
		for (const body of [
			{},
			{ germplasmNames: null, page: null },
			{ germplasmNames: [], observationLevels: [{}] }
		])
			expect(parseSearchRequest(body, FIELDS)).toEqual({ filter: {}, page: 0, pageSize: 1000 });
	});

	it('reads the deprecated externalReferenceIDs as externalReferenceIds, both lists together', () => {
		const { filter } = parseSearchRequest(
			{ externalReferenceIDs: ['a'], externalReferenceIds: ['b'] },
			FIELDS
		);
		expect(filter).toEqual({ externalReferenceIds: ['a', 'b'] });
	});

	it.each([
		['an array', [], /JSON object/],
		['a string', 'germplasmNames', /JSON object/],
		['null', null, /JSON object/],
		['an unknown field', { germplasmName: ['x'] }, /Unknown search field: "germplasmName"/],
		['a field of another endpoint', { studyDbIds: [] }, /Unknown search field/],
		[
			'a string for a list',
			{ germplasmNames: 'Seed-A' },
			/germplasmNames must be an array of strings/
		],
		['a number in a list', { germplasmNames: [1] }, /array of strings/],
		['a level that is not an object', { observationLevels: ['plot'] }, /array of objects/],
		['an unknown level field', { observationLevels: [{ name: 'plot' }] }, /no field "name"/],
		[
			'a levelOrder that is not an integer',
			{ observationLevels: [{ levelOrder: 'x' }] },
			/integer/
		],
		['a string for a boolean', { includeObservations: 'true' }, /true or false/],
		['a timestamp that is not one', { observationTimeStampRangeStart: 'spring' }, /ISO 8601/],
		['a negative page', { page: -1 }, /page must be an integer of at least 0/],
		['a pageSize of 0', { pageSize: 0 }, /pageSize must be an integer of at least 1/],
		['a pageSize as a string', { pageSize: '10' }, /pageSize/]
	])('answers 400 for %s', (_case, body, message) => {
		const { status, message: got } = rejection(body);
		expect(status).toBe(400);
		expect(got).toMatch(message);
	});

	it('names at most five unknown fields, shortened', () => {
		const body = Object.fromEntries(
			['a', 'b', 'c', 'd', 'e', 'f', 'x'.repeat(100)].map((k) => [k, []])
		);
		const { message } = rejection(body);
		expect(message).toContain('"a", "b", "c", "d", "e", ...');
		expect(message).not.toContain('x'.repeat(65));
	});

	it('refuses more filter values than one statement can carry', () => {
		const many = Array.from({ length: MAX_SEARCH_VALUES + 1 }, (_, i) => `n${i}`);
		expect(rejection({ germplasmNames: many }).message).toMatch(/at most 10000 filter values/);
		expect(
			parseSearchRequest({ germplasmNames: many.slice(1) }, FIELDS).filter.germplasmNames
		).toHaveLength(MAX_SEARCH_VALUES);
	});
});

describe('filterFromParams', () => {
	it('makes one-element lists of the GET parameters, and skips empty ones', () => {
		const params = new URLSearchParams({ germplasmName: 'Seed-A', externalReferenceId: '' });
		expect(
			filterFromParams<typeof FIELDS>(params, {
				germplasmName: 'germplasmNames',
				externalReferenceId: 'externalReferenceIds'
			})
		).toEqual({ germplasmNames: ['Seed-A'] });
	});

	it('takes the first of two spellings of one parameter', () => {
		const params = new URLSearchParams({ externalReferenceID: 'old', externalReferenceId: 'new' });
		expect(
			filterFromParams<typeof FIELDS>(params, {
				externalReferenceId: 'externalReferenceIds',
				externalReferenceID: 'externalReferenceIds'
			})
		).toEqual({ externalReferenceIds: ['new'] });
	});
});
