/** `POST /observationunits`, resolve only (docs/write-back-plan.md W5), through the real handler against
 *  Postgres (DML-only role) and a stubbed PLANTdataHUB. The bodies are GridScore's own, from the
 *  anonymized captures A12 and B2 (`fixtures/gridscore/`), with MIRA's study id put in for the mock's. */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createApiToken } from '$lib/server/api-token';
import { resetArcAccessCache } from '$lib/server/arc-access';
import { observationUnit, study } from '$lib/server/db/schema';
import { arcSpec, type MaterialSpec } from '$lib/server/test-support/arc-fixtures';
import {
	anonymousLocals,
	authenticatedLocals,
	bearer,
	callBrapi,
	type BrapiResult
} from '$lib/server/test-support/brapi-event';
import { useTestDb } from '$lib/server/test-support/db-mock';
import { envModule } from '$lib/server/test-support/env-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { stubGitlab, type GitlabStub } from '$lib/server/test-support/gitlab-stub';
import { seedOidcLogin } from '$lib/server/test-support/oidc-seed';
import { importArc, tableCounts } from '$lib/server/test-support/seed';
import { POST } from './+server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

type Unit = Record<string, unknown> & {
	studyDbId: string;
	observationUnitPosition: { positionCoordinateX: string; positionCoordinateY: string };
};
const fixture = (name: string) =>
	JSON.parse(
		readFileSync(
			new URL(`../../../../../lib/server/test-support/fixtures/gridscore/${name}`, import.meta.url),
			'utf8'
		)
	);
const A12: Unit[][] = fixture('a12-units.json').exports;
const B2: Unit[] = fixture('b2-units.json').units;

const ARCS = { grid: 21, other: 22, b2: 23 } as const;
const REPOS = { grid: 'Lab/Grid', other: 'Lab/Other', b2: 'Lab/B2' } as const;

const material = (sample: string, row: number, column: number): MaterialSpec => ({
	source: `Source-${sample}`, // one source per plot: Row and Column describe the input node, so a shared source would merge them
	genus: 'Hordeum',
	species: 'vulgare',
	sample,
	row: String(row),
	column: String(column)
});
const position = (u: Unit) =>
	[
		Number(u.observationUnitPosition.positionCoordinateY),
		Number(u.observationUnitPosition.positionCoordinateX)
	] as const;

describe.skipIf(!hasTestDb)('POST /observationunits (real Postgres, stubbed PLANTdataHUB)', () => {
	let t: DmlTestDb;
	let gitlab: GitlabStub;
	let writer: string; // alice, member of every ARC, write scope
	let reader: string; // alice, read scope only
	let outsider: string; // bob, write scope, member of nothing
	let errors: ReturnType<typeof vi.spyOn>;
	const studyIds: Record<string, string> = {};
	const unitIds: Record<string, string> = {}; // by sample name, of ARC grid

	beforeAll(async () => {
		t = await createDmlTestDb();
		useTestDb(t.db);
		// grid: the A12 plots (row 1 col 1, row 6 col 3, row 4 col 3), one more plot, and two samples at row 5 col 5
		await importArc(t.db, {
			arcId: ARCS.grid,
			path: REPOS.grid,
			userId: t.userId,
			spec: arcSpec({
				identifier: 'INV-GRID',
				studies: [
					{
						identifier: 'S1',
						title: 'Grid study',
						materials: [
							material('Plot-r1-c1', 1, 1),
							material('Plot-r6-c3', 6, 3),
							material('Plot-r4-c3', 4, 3),
							material('Plot-r2-c2', 2, 2),
							material('Plot-r5-c5-a', 5, 5),
							material('Plot-r5-c5-b', 5, 5)
						]
					}
				]
			})
		});
		// other: a different ARC with a plot at row 1 col 1 as well
		await importArc(t.db, {
			arcId: ARCS.other,
			path: REPOS.other,
			userId: t.userId,
			spec: arcSpec({
				identifier: 'INV-OTHER',
				studies: [
					{ identifier: 'O1', title: 'Other study', materials: [material('Other-r1-c1', 1, 1)] }
				]
			})
		});
		// b2: one plot per position of the trimmed B2 body
		await importArc(t.db, {
			arcId: ARCS.b2,
			path: REPOS.b2,
			userId: t.userId,
			spec: arcSpec({
				identifier: 'INV-B2',
				studies: [
					{
						identifier: 'B2',
						title: 'B2 study',
						materials: B2.map((u) => {
							const [row, column] = position(u);
							return material(`B2-r${row}-c${column}`, row, column);
						})
					}
				]
			})
		});
		for (const [arc, identifier] of [
			['grid', 'S1'],
			['other', 'O1'],
			['b2', 'B2']
		] as const) {
			const [row] = await t.db
				.select({ id: study.id })
				.from(study)
				.where(and(eq(study.arcId, ARCS[arc]), eq(study.sourceId, identifier)));
			studyIds[arc] = row.id;
		}
		for (const u of await t.db
			.select()
			.from(observationUnit)
			.where(eq(observationUnit.arcId, ARCS.grid)))
			unitIds[u.observationUnitName!] = u.id;

		await seedOidcLogin(t.db, 'alice', { accessToken: 'tok-alice' });
		await seedOidcLogin(t.db, 'bob', { accessToken: 'tok-bob' });
		writer = (await createApiToken('alice', 'w', 30, new Date(), { write: true })).token;
		reader = (await createApiToken('alice', 'r', 30)).token;
		outsider = (await createApiToken('bob', 'w', 30, new Date(), { write: true })).token;
	});
	afterAll(async () => {
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(() => {
		resetArcAccessCache();
		errors = vi.spyOn(console, 'log').mockImplementation(() => {});
		gitlab = stubGitlab();
		gitlab.acceptToken('tok-alice');
		gitlab.acceptToken('tok-bob');
		for (const id of Object.values(ARCS))
			gitlab.setProject(id, { visibility: 'private', members: ['tok-alice'] });
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		errors.mockRestore();
	});

	/** Every table's row count, and every unit and study row with its xmin (which any UPDATE changes,
	 *  even one that writes the same values). */
	async function snapshot() {
		return {
			counts: await tableCounts(t.db),
			units: await t.db.execute(
				sql`select id, xmin::text as xmin, to_jsonb(u) as row from observation_unit u order by id`
			),
			studies: await t.db.execute(
				sql`select id, xmin::text as xmin, to_jsonb(s) as row from study s order by id`
			)
		};
	}

	/** The posted units with MIRA's study id in place of the mock's `study-1`. */
	const inStudy = (units: Unit[], studyId: string): Unit[] =>
		structuredClone(units).map((u) => ({ ...u, studyDbId: studyId }));

	async function post(body: unknown, opts: { repo?: string; token?: string } = {}) {
		const before = await snapshot();
		const res = await callBrapi(POST, {
			repo: opts.repo ?? REPOS.grid,
			locals: anonymousLocals(),
			headers: bearer(opts.token ?? writer),
			body
		});
		expect(await snapshot()).toEqual(before); // never creates, never changes
		return res;
	}

	const errorsOf = (res: BrapiResult) =>
		(res.body.metadata.status as { message: string; messageType: string }[]).filter(
			(s) => s.messageType === 'ERROR'
		);

	it('answers every A12 export with the posted units, each with MIRA identity swapped in', async () => {
		for (const exported of A12) {
			const units = inStudy(exported, studyIds.grid);
			const res = await post(units);
			expect(res.status).toBe(200);
			expect(errorsOf(res)).toEqual([]);
			const expected = units.map((u) => {
				const [row, column] = position(u);
				const name = `Plot-r${row}-c${column}`;
				return {
					additionalInfo: {},
					externalReferences: [],
					...u,
					observationUnitDbId: unitIds[name],
					observationUnitName: name,
					observations: null
				};
			});
			expect(res.body.result.data).toEqual(expected);
			expect(res.body.metadata.pagination).toMatchObject({ totalCount: units.length });
		}
	});

	it('keeps every field GridScore sent, in its order, except the nested observations', async () => {
		const [unit] = inStudy(A12[3], studyIds.grid);
		expect((unit.observations as unknown[]).length).toBeGreaterThan(0);
		const res = await post([unit]);
		const [reply] = res.body.result.data;
		const { observations, ...rest } = unit;
		void observations;
		expect(reply).toMatchObject(rest);
		expect(reply.observations).toBeNull();
		expect(reply.germplasmName).toBe(unit.germplasmName); // GridScore's label, not the stored germplasm
	});

	it('resolves the whole trimmed B2 body (24 plots) in its order', async () => {
		const units = inStudy(B2, studyIds.b2);
		const res = await post(units, { repo: REPOS.b2 });
		expect(res.status).toBe(200);
		expect(errorsOf(res)).toEqual([]);
		expect(res.body.result.data).toHaveLength(24);
		expect(res.body.result.data.map((u: Unit) => [u.observationUnitName, ...position(u)])).toEqual(
			units.map((u) => [`B2-r${position(u)[0]}-c${position(u)[1]}`, ...position(u)])
		);
	});

	it('leaves out a unit that matches nothing, names it in metadata.status, and answers the rest', async () => {
		const [known] = inStudy(A12[0], studyIds.grid);
		const nowhere = structuredClone(known);
		nowhere.observationUnitPosition = {
			...nowhere.observationUnitPosition,
			positionCoordinateX: '9',
			positionCoordinateY: '9'
		};
		const res = await post([nowhere, known]);
		expect(res.status).toBe(200);
		expect(res.body.result.data.map((u: Unit) => u.observationUnitName)).toEqual(['Plot-r1-c1']);
		expect(errorsOf(res)).toEqual([
			{
				messageType: 'ERROR',
				message: expect.stringMatching(
					/^Observation unit at index 0: no observation unit .* positionCoordinateX 9, positionCoordinateY 9.*does not create units/
				)
			}
		]);
	});

	it('leaves out a unit with two units at its position', async () => {
		const [unit] = inStudy(A12[0], studyIds.grid);
		unit.observationUnitPosition = {
			...unit.observationUnitPosition,
			positionCoordinateX: '5',
			positionCoordinateY: '5'
		};
		const res = await post([unit]);
		expect(res.status).toBe(200);
		expect(res.body.result.data).toEqual([]);
		expect(errorsOf(res)).toEqual([
			{
				messageType: 'ERROR',
				message: expect.stringMatching(/index 0: 2 observation units .* cannot tell/)
			}
		]);
	});

	it("does not resolve a unit of another ARC's study, even at a position that exists there", async () => {
		const [unit] = inStudy(A12[0], studyIds.other); // row 1 col 1: Other-r1-c1 exists in ARC other
		const res = await post([unit]);
		expect(res.status).toBe(200);
		expect(res.body.result.data).toEqual([]);
		expect(errorsOf(res)).toHaveLength(1);
		expect(JSON.stringify(res.body)).not.toContain('Other-r1-c1');
	});

	it('names units without a study or a position, and a study id that is no id', async () => {
		const [unit] = inStudy(A12[0], studyIds.grid);
		const res = await post([
			{ ...unit, studyDbId: undefined },
			{ ...unit, observationUnitPosition: { positionCoordinateX: '1' } },
			{ ...unit, studyDbId: 'study-1' },
			'not a unit'
		]);
		expect(res.status).toBe(200);
		expect(res.body.result.data).toEqual([]);
		expect(errorsOf(res).map((s) => s.message.slice(0, 30))).toEqual([
			'Observation unit at index 0: n',
			'Observation unit at index 1: n',
			'Observation unit at index 2: n',
			'Observation unit at index 3: n'
		]);
	});

	it('refuses a body that is not an array (400) or not JSON (400)', async () => {
		expect((await post({ units: [] })).status).toBe(400);
		expect((await post('{not json')).status).toBe(400);
	});

	it('refuses a body over 5 MB with 413, also when content-length does not say so', async () => {
		const big = JSON.stringify([{ pad: 'x'.repeat(5 * 1024 * 1024) }]);
		const res = await post(big);
		expect(res.status).toBe(413);
		expect(res.body.metadata.status[0]).toMatchObject({ messageType: 'ERROR' });
	});

	describe('WRITE_RESOLVE_DELAY_MS (GridScore workaround)', () => {
		afterEach(() => {
			envModule.config.writeResolveDelayMs = 0;
		});

		it('holds the answer back by the configured time, and answers the same', async () => {
			const units = inStudy(A12[0], studyIds.grid);
			const quick = await post(units);
			envModule.config.writeResolveDelayMs = 300;
			const started = performance.now();
			const held = await post(units);
			expect(performance.now() - started).toBeGreaterThanOrEqual(290); // timer granularity
			expect(held.status).toBe(200);
			expect(held.body).toEqual(quick.body);
		});

		it('does not hold back a refusal', async () => {
			envModule.config.writeResolveDelayMs = 5000;
			const started = performance.now();
			const res = await post(inStudy(A12[0], studyIds.grid), { token: reader });
			expect(res.status).toBe(403);
			expect(performance.now() - started).toBeLessThan(2000);
		});
	});

	it('refuses a read-only token with 403, before reading the body or asking PLANTdataHUB', async () => {
		const res = await post(inStudy(A12[0], studyIds.grid), { token: reader });
		expect(res.status).toBe(403);
		expect(res.body).not.toHaveProperty('result');
		expect(gitlab.projectCalls()).toHaveLength(0);
	});

	it('refuses a session cookie with 403, even of a member with a write token', async () => {
		const before = await snapshot();
		const res = await callBrapi(POST, {
			repo: REPOS.grid,
			locals: authenticatedLocals('alice'),
			body: inStudy(A12[0], studyIds.grid)
		});
		expect(res.status).toBe(403);
		expect(res.body.message).toMatch(/API token/);
		expect(await snapshot()).toEqual(before);
	});

	it('answers a write token without access to the ARC exactly as for an unknown ARC', async () => {
		const body = inStudy(A12[0], studyIds.grid);
		const denied = await post(body, { token: outsider });
		const unknown = await post(body, { token: outsider, repo: 'No/Such-Arc' });
		expect(denied.status).toBe(404);
		expect(denied.body).not.toHaveProperty('result');
		expect(JSON.stringify(denied.body)).toBe(
			JSON.stringify(unknown.body).replaceAll('No/Such-Arc', REPOS.grid)
		);
	});
});

placeholderWithoutDb('POST /observationunits');
