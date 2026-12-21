/** `POST /search/germplasm`, `/search/observationunits` and `/search/observations`, synchronous
 *  (`$lib/server/brapi/search.ts`): filters as lists, the same answers as the GET of one value, paging
 *  from the body, 400 for a body MIRA cannot honour, and ARC isolation. Access is in arc-access.test.ts,
 *  the body parser on its own in `$lib/server/brapi/search.test.ts`. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GENEBANK_PUI, REPOS, seedBrapiFixture } from '$lib/server/test-support/brapi-fixture';
import { callBrapi, type BrapiHandler } from '$lib/server/test-support/brapi-event';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { stubGitlab } from '$lib/server/test-support/gitlab-stub';
import { GET as germplasmGET } from '../germplasm/+server';
import { GET as observationUnitsGET } from '../observationunits/+server';
import { GET as observationsGET } from '../observations/+server';
import { GET as programsGET } from '../programs/+server';
import { POST as searchGermplasm } from './germplasm/+server';
import { POST as searchObservationUnits } from './observationunits/+server';
import { POST as searchObservations } from './observations/+server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const MALFORMED = 'not-a-uuid';

describe.skipIf(!hasTestDb)('BrAPI search (real Postgres, DML-only role)', () => {
	let t: DmlTestDb;
	beforeAll(async () => {
		stubGitlab({ unknownProjects: 'public' }); // every ARC is public: this suite is not about access
		t = await createDmlTestDb();
		useTestDb(t.db);
		await seedBrapiFixture(t);
	});
	afterAll(async () => {
		vi.unstubAllGlobals();
		useTestDb(undefined);
		await t?.drop();
	});

	const search = (handler: BrapiHandler, body: unknown, repo: string = REPOS.alpha) =>
		callBrapi(handler, { repo, method: 'POST', body });
	const found = async (handler: BrapiHandler, body: unknown, repo: string = REPOS.alpha) => {
		const res = await search(handler, body, repo);
		expect(res.status).toBe(200);
		return res.body.result.data as Record<string, unknown>[];
	};
	const names = async (handler: BrapiHandler, key: string, body: unknown, repo?: string) =>
		(await found(handler, body, repo)).map((row) => row[key]).sort();
	const get = async (handler: BrapiHandler, query: Record<string, string>) =>
		(await callBrapi(handler, { repo: REPOS.alpha, query })).body;

	describe('answers synchronously', () => {
		it.each([
			['germplasm', searchGermplasm, germplasmGET],
			['observationunits', searchObservationUnits, observationUnitsGET],
			['observations', searchObservations, observationsGET]
		] as const)(
			'/search/%s: 200 with the results, the same as the GET without filters',
			async (_entity, post, list) => {
				const res = await search(post, {});
				expect(res.status).toBe(200);
				expect(res.body.result).not.toHaveProperty('searchResultsDbId');
				expect(res.body).toEqual(await get(list, {}));
				expect(res.body.result.data.length).toBeGreaterThan(0);
			}
		);

		it('reads an empty body as a search without filters', async () => {
			const res = await callBrapi(searchGermplasm, { repo: REPOS.alpha, method: 'POST', body: '' });
			expect(res.status).toBe(200);
			expect(res.body.result.data).toHaveLength(2);
		});

		it('pages by the page and pageSize of the body', async () => {
			const all = await found(searchGermplasm, {});
			const res = await search(searchGermplasm, { page: 1, pageSize: 1 });
			expect(res.body.metadata.pagination).toEqual({
				currentPage: 1,
				pageSize: 1,
				totalCount: 2,
				totalPages: 2
			});
			expect(res.body.result.data).toEqual([all[1]]);
		});
	});

	describe('rejects a body it cannot honour with 400, in the BrAPI envelope', () => {
		it.each([
			['invalid JSON', '{"germplasmNames": ['],
			['a list where an object belongs', '[]'],
			['an unknown field', { germplasmName: 'Seed-A' }],
			['a value of the wrong type', { germplasmNames: 'Seed-A' }],
			['an invalid pageSize', { pageSize: 0 }]
		])('%s', async (_case, body) => {
			const res = await search(searchGermplasm, body);
			expect(res.status).toBe(400);
			expect(res.body.metadata.status[0]).toMatchObject({ messageType: 'ERROR' });
			expect(res.body).not.toHaveProperty('result');
		});
	});

	describe('POST /search/germplasm', () => {
		const germplasm = (body: unknown, repo?: string) =>
			names(searchGermplasm, 'germplasmName', body, repo);

		it('matches any value of a list, and every field given', async () => {
			expect(await germplasm({ germplasmNames: ['Seed-A', 'Seed-B'] })).toEqual([
				'Seed-A',
				'Seed-B'
			]);
			expect(await germplasm({ germplasmNames: ['Seed-A', 'no such seed'] })).toEqual(['Seed-A']);
			expect(await germplasm({ germplasmNames: ['Seed-A'], genus: ['Hordeum'] })).toEqual([]);
			expect(await germplasm({ genus: ['Zea', 'Hordeum'], species: ['vulgare'] })).toEqual([
				'Seed-B'
			]);
		});

		it('filters by the names of the studies, trials and programs the units belong to', async () => {
			expect(await germplasm({ studyNames: ['Greenhouse run'] })).toEqual(['Seed-A', 'Seed-B']);
			expect(await germplasm({ studyNames: ['Beta study one'] })).toEqual([]);
			expect(await germplasm({ trialNames: ['Drought trial'] })).toEqual(['Seed-A', 'Seed-B']);
			expect(await germplasm({ programNames: ['Group'] })).toEqual(['Seed-A', 'Seed-B']);
			expect(await germplasm({ trialNames: ['Beta trial'] })).toEqual([]);
		});

		it('filters by binomial name, PUI and external reference (also the deprecated spelling)', async () => {
			expect(await germplasm({ binomialNames: ['Zea mays', 'Oryza sativa'] })).toEqual(['Seed-A']);
			expect(await germplasm({ germplasmPUIs: [GENEBANK_PUI] })).toEqual(['Seed-A']);
			expect(await germplasm({ externalReferenceIDs: [GENEBANK_PUI] })).toEqual(['Seed-A']);
			expect(await germplasm({ externalReferenceIds: [GENEBANK_PUI] })).toEqual(['Seed-A']);
			expect(await germplasm({ externalReferenceSources: ['nowhere'] })).toEqual([]);
		});

		it('ignores ids that cannot be ids, and matches nothing when no id is left', async () => {
			const [seedA] = await found(searchGermplasm, { germplasmNames: ['Seed-A'] });
			expect(await germplasm({ germplasmDbIds: [seedA.germplasmDbId, MALFORMED] })).toEqual([
				'Seed-A'
			]);
			expect(await germplasm({ germplasmDbIds: [MALFORMED] })).toEqual([]);
			expect(await germplasm({ parentDbIds: [MALFORMED] })).toEqual([]);
		});

		it("never matches another ARC's germplasm, by name or by id", async () => {
			// gamma has a "Seed-A" of its own, beta a "Seed-C"
			const [gammaSeedA] = await found(searchGermplasm, {}, REPOS.gamma);
			expect(await germplasm({ germplasmDbIds: [gammaSeedA.germplasmDbId] })).toEqual([]);
			expect(await germplasm({ germplasmNames: ['Seed-C'] })).toEqual([]);
			const [alphaSeedA] = await found(searchGermplasm, { germplasmNames: ['Seed-A'] });
			expect(alphaSeedA.germplasmDbId).not.toBe(gammaSeedA.germplasmDbId);
			expect(alphaSeedA.species).toBe('mays');
		});

		it('gives what GET gives for the same single filter', async () => {
			const [seedB] = await found(searchGermplasm, { germplasmNames: ['Seed-B'] });
			const id = seedB.germplasmDbId as string;
			expect(await search(searchGermplasm, { germplasmDbIds: [id] })).toMatchObject({
				body: await get(germplasmGET, { germplasmDbId: id })
			});
		});
	});

	describe('POST /search/observationunits', () => {
		const units = (body: unknown) => names(searchObservationUnits, 'observationUnitName', body);

		it('filters by names, levels and variables observed', async () => {
			expect(await units({ observationUnitNames: ['Plot-1', 'Plot-2'] })).toEqual([
				'Plot-1',
				'Plot-2'
			]);
			expect(await units({ germplasmNames: ['Seed-B'] })).toEqual(['Plot-2']);
			expect(await units({ locationNames: ['Site X'], studyNames: ['Greenhouse run'] })).toEqual([
				'Plot-1',
				'Plot-2'
			]);
			expect(await units({ observationLevels: [{ levelName: 'plant' }] })).toEqual([]);
			expect(
				await units({ observationLevels: [{ levelName: 'plant' }, { levelName: 'plot' }] })
			).toEqual(['Plot-1', 'Plot-2']);
			expect(await units({ observationVariableNames: ['Tassel'] })).toEqual(['Plot-2']);
			expect(await units({ observationVariableNames: ['Plant_Height'] })).toEqual([
				'Plot-1',
				'Plot-2'
			]);
			expect(await units({ observationVariablePUIs: ['https://example.org/none'] })).toEqual([]);
			expect(await units({ commonCropNames: ['no crop'] })).toEqual([]);
		});

		it("filters by program through the unit's trial (Load records the program on the trial only)", async () => {
			const [group] = (await get(programsGET, {})).result.data;
			expect(await units({ programDbIds: [group.programDbId] })).toEqual(['Plot-1', 'Plot-2']);
			for (const [list, param] of [
				[germplasmGET, 'germplasmName'],
				[observationUnitsGET, 'observationUnitName']
			] as const) {
				const body = await get(list, { programDbId: group.programDbId });
				expect(body.result.data.map((r: Record<string, string>) => r[param]).sort()).toHaveLength(
					2
				);
			}
			expect(
				(await get(observationsGET, { programDbId: group.programDbId })).result.data
			).toHaveLength(5);
		});

		it('nests the observations of each unit with includeObservations, and only then', async () => {
			const [plot2] = await found(searchObservationUnits, {
				observationUnitNames: ['Plot-2'],
				includeObservations: true
			});
			const observations = plot2.observations as { observationVariableName: string }[];
			expect(observations.map((o) => o.observationVariableName).sort()).toEqual([
				'Plant_Height',
				'Plant_Height',
				'Tassel'
			]);
			const fromGet = await get(observationsGET, {
				observationUnitDbId: plot2.observationUnitDbId as string
			});
			expect(observations).toEqual(fromGet.result.data);

			const [plain] = await found(searchObservationUnits, { observationUnitNames: ['Plot-2'] });
			expect(plain).not.toHaveProperty('observations');
		});

		it('takes includeObservations on GET too, and refuses a value that is not a boolean', async () => {
			const body = await get(observationUnitsGET, { includeObservations: 'true' });
			expect(
				body.result.data.every((u: { observations: unknown[] }) => u.observations.length)
			).toBe(true);
			const bad = await callBrapi(observationUnitsGET, {
				repo: REPOS.alpha,
				query: { includeObservations: 'yes' }
			});
			expect(bad.status).toBe(400);
		});
	});

	describe('POST /search/observations', () => {
		const count = async (body: unknown) => (await found(searchObservations, body)).length;

		it('filters by lists of variables, units and germplasm', async () => {
			expect(await count({ observationVariableNames: ['Tassel'] })).toBe(1);
			expect(await count({ observationVariableNames: ['Tassel', 'Plant_Height'] })).toBe(5);
			const [tassel] = await found(searchObservations, { observationVariableNames: ['Tassel'] });
			expect(
				await count({
					observationUnitDbIds: [tassel.observationUnitDbId],
					observationVariableNames: ['Plant_Height']
				})
			).toBe(2);
			expect(await count({ germplasmNames: ['Seed-B'] })).toBe(3);
			expect(await count({ germplasmDbIds: [tassel.germplasmDbId, MALFORMED] })).toBe(3);
			expect(await count({ observationDbIds: [MALFORMED] })).toBe(0);
		});

		it("filters by the names of the unit's study, location, trial and program", async () => {
			for (const body of [
				{ studyNames: ['Greenhouse run'] },
				{ locationNames: ['Site X'] },
				{ trialNames: ['Drought trial'] },
				{ programNames: ['Group'] }
			])
				expect(await count(body)).toBe(5);
			expect(await count({ studyNames: ['Field run'] })).toBe(0);
			expect(await count({ locationNames: ['Site Y'] })).toBe(0); // beta's site
		});

		it('filters by time range and level', async () => {
			expect(await count({ observationTimeStampRangeStart: '2024-04-01T00:00:00Z' })).toBe(3);
			expect(
				await count({
					observationTimeStampRangeStart: '2024-03-01T00:00:00Z',
					observationTimeStampRangeEnd: '2024-03-31T23:59:59Z'
				})
			).toBe(2);
			expect(await count({ observationLevels: [{ levelName: 'plot' }] })).toBe(5);
			const bad = await search(searchObservations, { observationTimeStampRangeEnd: 'soon' });
			expect(bad.status).toBe(400);
		});

		it("never matches another ARC's observations", async () => {
			const [betaObservation] = await found(searchObservations, {}, REPOS.beta);
			expect(await count({ observationDbIds: [betaObservation.observationDbId] })).toBe(0);
			expect(
				await count({ observationVariableDbIds: [betaObservation.observationVariableDbId] })
			).toBe(0);
		});
	});
});

placeholderWithoutDb('BrAPI search');
