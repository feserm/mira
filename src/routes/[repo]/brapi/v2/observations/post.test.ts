/** `POST /observations` (docs/write-back-plan.md W8), through the real handler against Postgres (DML-only
 *  role) and a stubbed PLANTdataHUB with a git repository (`stubGitlab(...).repo(...)`). The bodies are
 *  GridScore's own, from the anonymized capture A12 (`fixtures/gridscore/`), with this ARC's ids put in
 *  for the mock's. After every write the repository's files go through the real Transform, so the
 *  `observationDbId`s in the reply are checked against what an import serves. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApiToken } from '$lib/server/api-token';
import { resetArcAccessCache } from '$lib/server/arc-access';
import { brapiId } from '$lib/server/brapi/ids';
import { etlJob, roCrateStaging } from '$lib/server/db/schema';
import { loadEntities } from '$lib/server/etl/load';
import { observationSourceId, parseObservationDate } from '$lib/server/etl/observations';
import type { TransformResult } from '$lib/server/etl/transform';
import { setLogSink } from '$lib/server/log';
import {
	anonymousLocals,
	authenticatedLocals,
	bearer,
	callBrapi,
	type BrapiResult
} from '$lib/server/test-support/brapi-event';
import {
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN,
	type DatamapColumnSpec
} from '$lib/server/test-support/datamap-fixtures';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { stubGitlab, type GitlabStub } from '$lib/server/test-support/gitlab-stub';
import type { RepoStub } from '$lib/server/test-support/gitlab-repo-stub';
import { seedOidcLogin } from '$lib/server/test-support/oidc-seed';
import { stageArc } from '$lib/server/test-support/seed';
import {
	ARC_ID,
	arcFiles,
	assayPath,
	ciCrate,
	dataPath,
	importArc,
	studyDbId,
	unitDbId,
	variableDbId,
	type ArcFiles,
	type World
} from '$lib/server/test-support/write-fixtures';
import a12 from '$lib/server/test-support/fixtures/gridscore/a12-exports.json';
import { storeWriteCredential } from '$lib/server/write/credential';
import { Secret } from '$lib/server/write/secret';
import { POST } from './+server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);
// The writer waits up to 60 s for another write to the same ARC; here 300 ms, so "busy" is quick.
vi.mock('$lib/server/etl/queue', async (importOriginal) => {
	const queue = await importOriginal<typeof import('$lib/server/etl/queue')>();
	return {
		...queue,
		lockArcWrite: (...[tx, arcId]: Parameters<typeof queue.lockArcWrite>) =>
			queue.lockArcWrite(tx, arcId, 300)
	};
});

/* --- the GridScore trial (as in plan.test.ts) ------------------------------------------------ */

const col = (label: string, extra: Partial<DatamapColumnSpec> = {}): DatamapColumnSpec => ({
	label,
	header: label.replace(/ /g, '_'),
	...extra
});
const TRAITS = {
	'var-awn-tipping': col('Awn tipping'),
	'var-heading': col('Heading'),
	'var-maturity': col('Maturity'),
	'var-row-type': col('Row type', { unitText: '2;6;intermediate' }),
	'var-plant-height': PLANT_HEIGHT_COLUMN
} as const;
type TraitId = keyof typeof TRAITS;
const variableName = (id: TraitId) => TRAITS[id].header!;

type Posted = {
	observationUnitDbId: string;
	observationVariableDbId: string;
	studyDbId?: string;
	observationTimeStamp: string;
	value: string;
	collector?: string;
	uploadedBy?: string;
	[key: string]: unknown;
};

const STUDY = 'trial-2020';
const SCORES = dataPath('scoring', 'scores.txt');
const WORKBOOK = assayPath('scoring');
const EXPORTS = a12.exports as Posted[][];
const PLOTS = [...new Set(EXPORTS.flat().map((o) => o.observationUnitDbId)), 'plot-extra'].sort();

const world: World = {
	studies: [{ identifier: STUDY, samples: PLOTS }],
	assays: [
		{
			identifier: 'scoring',
			files: [
				{
					name: 'scores.txt',
					columns: [DATE_COLUMN, SAMPLE_COLUMN, ...Object.values(TRAITS)],
					rows: [['2019-07-01', PLOTS[0], '2019-06-01', '2019-06-10', '2019-07-20', '6', '98.5']],
					links: PLOTS.map((sample) => ({ sample }))
				}
			]
		}
	]
};

const REPO = `lab/project-${ARC_ID}`;
const UNIMPORTED = { id: 8, repo: 'lab/project-8' } as const;
const BOT = { id: 900, username: 'service_account_project_7_abc', name: 'MIRA[bot]', bot: true };
const SECRET = 'glpat-the-very-secret-bot-token-7';
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!hasTestDb)('POST /observations (real Postgres, stubbed PLANTdataHUB)', () => {
	let t: DmlTestDb;
	let gitlab: GitlabStub;
	let repo: RepoStub;
	let initial: ArcFiles;
	let imported: TransformResult;
	let writer: string; // alice, member of the ARC, write scope
	let reader: string; // alice, read scope only
	let outsider: string; // bob, write scope, member of nothing
	let logs: string[];

	/** GridScore's body with this ARC's ids in place of the mock's. */
	const toArc = (body: Posted[]): Posted[] =>
		structuredClone(body).map((o) => ({
			...o,
			observationUnitDbId: unitDbId(o.observationUnitDbId),
			observationVariableDbId: variableDbId(
				imported,
				variableName(o.observationVariableDbId as TraitId)
			),
			studyDbId: studyDbId(STUDY)
		}));

	/** Who PLANTdataHUB says everyone is; the stub is new for every test. */
	function setUpGitlab() {
		gitlab = stubGitlab();
		gitlab.acceptToken('tok-alice');
		gitlab.acceptToken('tok-bob');
		gitlab.setUser(SECRET, BOT);
		gitlab.setPat(SECRET, { scopes: ['api'], expiresAt: inDays(200) });
		for (const id of [ARC_ID, UNIMPORTED.id]) {
			gitlab.setProject(id, { visibility: 'private', members: ['tok-alice', SECRET] });
			gitlab.setMember(id, BOT.id, 40);
			gitlab.setBranch(id, { name: 'main', pushLevel: 40 });
		}
	}

	const freshRepo = () =>
		(repo = gitlab.repo(
			ARC_ID,
			{
				[WORKBOOK]: initial.assays[0].content,
				[SCORES]: initial.dataFiles[0].content!,
				'.gitattributes': '**/dataset/** filter=lfs diff=lfs merge=lfs -text\n'
			},
			{ lfs: [SCORES] }
		));

	/** The ARC's files as they are now in the repository. */
	const repoFiles = (): ArcFiles => ({
		assays: [{ path: WORKBOOK, content: repo.content(WORKBOOK)! }],
		dataFiles: [{ path: SCORES, content: repo.content(SCORES)!, error: null }]
	});

	beforeAll(async () => {
		t = await createDmlTestDb();
		useTestDb(t.db);
		vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
		initial = await arcFiles(world);
		const crate = await ciCrate(world, initial);
		imported = await importArc(world, initial);
		await stageArc(t.db, ARC_ID, REPO);
		await loadEntities(imported, ARC_ID);
		await t.db
			.update(roCrateStaging)
			.set({ rawRoCrate: crate })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		await stageArc(t.db, UNIMPORTED.id, UNIMPORTED.repo); // staged, never extracted
		vi.unstubAllGlobals();

		await seedOidcLogin(t.db, 'alice', { accessToken: 'tok-alice' });
		await seedOidcLogin(t.db, 'bob', { accessToken: 'tok-bob' });
		writer = (await createApiToken('alice', 'w', 30, new Date(), { write: true })).token;
		reader = (await createApiToken('alice', 'r', 30)).token;
		outsider = (await createApiToken('bob', 'w', 30, new Date(), { write: true })).token;

		setUpGitlab();
		for (const id of [ARC_ID, UNIMPORTED.id]) {
			const stored = await storeWriteCredential(id, 'alice', new Secret(SECRET));
			expect(stored.ok).toBe(true);
		}
		vi.unstubAllGlobals();
	});
	afterAll(async () => {
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(async () => {
		resetArcAccessCache();
		await t.db.delete(etlJob);
		await t.db
			.update(roCrateStaging)
			.set({ writeBlockedFiles: [], writeReport: [] })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		logs = [];
		setLogSink((line) => logs.push(line));
		setUpGitlab();
		freshRepo();
	});
	afterEach(() => {
		// the service account's token is in no log line, whatever happened
		expect(logs.join('\n')).not.toContain(SECRET);
		setLogSink(undefined);
		vi.unstubAllGlobals();
	});

	async function post(
		body: unknown,
		opts: { repo?: string; token?: string; locals?: ReturnType<typeof anonymousLocals> } = {}
	): Promise<BrapiResult> {
		const res = await callBrapi(POST, {
			repo: opts.repo ?? REPO,
			locals: opts.locals ?? anonymousLocals(),
			headers: opts.locals ? {} : bearer(opts.token ?? writer),
			body
		});
		// the credential never reaches the client, in any answer
		expect(JSON.stringify(res)).not.toContain(SECRET);
		return res;
	}

	/** A structural failure: the status, and nothing committed. */
	async function refused(body: unknown, status: number, opts: Parameters<typeof post>[1] = {}) {
		const requests = repo.commitRequests();
		const res = await post(body, opts);
		expect(res.status).toBe(status);
		expect(res.body).not.toHaveProperty('result');
		expect(res.body.metadata.status[0]).toMatchObject({ messageType: 'ERROR' });
		expect(repo.commits().every((c) => c.authorName !== 'MIRA[bot]')).toBe(true);
		return { res, commitRequests: repo.commitRequests() - requests };
	}

	type Status = { message: string; messageType: string };
	const statusOf = (res: BrapiResult, type: string): Status[] =>
		(res.body.metadata.status as Status[]).filter((s) => s.messageType === type);

	/** observationDbId by (unit, variable, instant), as the ETL computes it from the repository now. */
	async function servedIds(): Promise<Map<string, string>> {
		const r = await importArc(world, repoFiles()); // Transform makes no outbound calls
		const ids = new Map<string, string>();
		for (const o of r.observations) {
			const info = o.additionalInfo as { sourceFile: string };
			expect(o.sourceId).toBe(
				observationSourceId(
					info.sourceFile,
					o.observationUnitSourceId,
					o.observationVariableSourceId,
					o.observationTimestamp!
				)
			);
			const key = `${brapiId(ARC_ID, 'observation_unit', o.observationUnitSourceId)}|${brapiId(ARC_ID, 'observation_variable', o.observationVariableSourceId)}|${o.observationTimestamp!.toISOString()}`;
			ids.set(key, brapiId(ARC_ID, 'observation', o.sourceId!));
		}
		return ids;
	}
	const keyOf = (o: Posted) =>
		`${o.observationUnitDbId}|${o.observationVariableDbId}|${parseObservationDate(o.observationTimeStamp)!.toISOString()}`;

	/** Every returned observation carries the id an import of the repository serves for it. */
	async function expectServedIds(res: BrapiResult) {
		const ids = await servedIds();
		for (const o of res.body.result.data as (Posted & { observationDbId: string })[]) {
			expect(o.observationDbId).toBe(ids.get(keyOf(o)));
		}
	}

	it('replays the A12 export sequence: one commit per export with something new, none otherwise', async () => {
		const commitsBy = () => repo.commits().filter((c) => c.authorName === 'MIRA[bot]').length;
		const ids = new Map<string, string>();
		const expectStableIds = (res: BrapiResult) => {
			for (const o of res.body.result.data as (Posted & { observationDbId: string })[]) {
				expect(ids.get(keyOf(o)) ?? o.observationDbId).toBe(o.observationDbId);
				ids.set(keyOf(o), o.observationDbId);
			}
		};

		// 1. first export: one commit, everything created. GridScore's traits hold one value per unit
		//    (`traitMType: 'single'`), so G01-r1-c1's four values from 2019 are replaced.
		const first = toArc(EXPORTS[0]);
		let res = await post(first);
		expect(res.status).toBe(200);
		expect(res.locals.write).toMatchObject({
			outcome: 'committed',
			posted: 5,
			created: 5,
			exists: 0,
			rejected: 0,
			replaced: 4
		});
		expect(commitsBy()).toBe(1);
		expect(statusOf(res, 'ERROR')).toEqual([]);
		expect(statusOf(res, 'INFO')[0].message).toMatch(
			/^5 observations written, 0 already in the ARC, 0 rejected, 4 earlier values replaced \(variables that hold one value per unit\)\. Written to the ARC in commit [0-9a-f]{8}\. .*appear in GET \/observations after MIRA has imported the ARC again, which it does by itself/
		);
		expect(repo.commits().at(-1)!.message).toMatch(
			/^Add 5 observations through MIRA write-back, replacing 4\n\n- [^\n]+: 2 rows \(rows 3-4\)\n- [^\n]+: 4 cells emptied in row 2\n/
		);
		// the worker waits for the ARC's CI after the commit, then re-imports (W9)
		const waits = () =>
			t.db
				.select({ commit: etlJob.commitSha, requestedBy: etlJob.requestedBy })
				.from(etlJob)
				.where(eq(etlJob.kind, 'await_ci'))
				.orderBy(etlJob.createdAt);
		expect(await waits()).toEqual([{ commit: repo.head(), requestedBy: 'alice' }]);
		// the posted objects, in order, with MIRA's identity swapped in
		expect(res.body.result.data).toEqual(
			first.map((o) => ({
				additionalInfo: {},
				externalReferences: [],
				...o,
				observationDbId: expect.stringMatching(/^[0-9a-f-]{36}$/),
				observationUnitName: EXPORTS[0][first.indexOf(o)].observationUnitDbId,
				observationVariableName: variableName(
					EXPORTS[0][first.indexOf(o)].observationVariableDbId as TraitId
				),
				studyDbId: studyDbId(STUDY)
			}))
		);
		expect(res.body.metadata.pagination).toMatchObject({ totalCount: 5 });
		expectStableIds(res);
		await expectServedIds(res);

		// 2. the same export unchanged: no commit, all present, the same ids
		res = await post(toArc(EXPORTS[1]));
		expect(res.status).toBe(200);
		expect(res.locals.write).toMatchObject({
			outcome: 'nothing',
			created: 0,
			exists: 5,
			replaced: 0
		});
		expect(commitsBy()).toBe(1);
		expect(statusOf(res, 'INFO')[0].message).toMatch(
			/0 observations written, 5 already.*no commit/
		);
		expect(await waits()).toHaveLength(1); // no commit, nothing to wait for
		expectStableIds(res);

		// 3. a new observation (export 4 of the capture): one commit with only it
		res = await post(toArc(EXPORTS[3]));
		expect(res.locals.write).toMatchObject({ outcome: 'committed', created: 1, exists: 5 });
		expect(commitsBy()).toBe(2);
		expect(res.body.result.data).toHaveLength(6);
		expectStableIds(res);
		await expectServedIds(res);
		const lastCommit = repo.commits().at(-1)!;
		expect(lastCommit.message).toMatch(/^Add 1 observation through MIRA write-back/);

		// 4. a correction (new timestamp, the old one no longer sent): the new value replaces the old
		res = await post(toArc(EXPORTS[4]));
		expect(res.locals.write).toMatchObject({
			outcome: 'committed',
			created: 1,
			exists: 5,
			replaced: 1
		});
		expect(commitsBy()).toBe(3);
		expectStableIds(res);
		await expectServedIds(res);
		const served = await servedIds();
		const [before, after] = toArc([EXPORTS[3][4], EXPORTS[4][4]]).map(keyOf);
		expect([served.has(before), served.has(after)]).toEqual([false, true]);
		expect(repo.commits().at(-1)!.message).toMatch(
			/^Add 1 observation through MIRA write-back, replacing 1\n[^]*\nReplaced by a later value \(the variable holds one value per unit\):\n- G03-r4-c3, Maturity: "2026-12-17" \(/
		);

		// 5. another value for a key the ARC has: that one rejected, the rest written
		const changed = toArc(EXPORTS[4]);
		changed[1].value = '2026-12-30'; // G01-r1-c1 Heading, was 2026-12-18
		const extra = {
			...changed[0],
			observationUnitDbId: unitDbId('plot-extra'),
			observationTimeStamp: '2026-12-18T09:00:00+0100'
		};
		res = await post([...changed, extra]);
		expect(res.status).toBe(200);
		expect(res.locals.write).toMatchObject({
			outcome: 'committed',
			posted: 7,
			created: 1,
			exists: 5,
			rejected: 1
		});
		expect(commitsBy()).toBe(4);
		expect(res.body.result.data).toHaveLength(6);
		expect(res.body.result.data.map((o: Posted) => o.value)).not.toContain('2026-12-30');
		expect(statusOf(res, 'ERROR')).toEqual([
			{
				messageType: 'ERROR',
				message: expect.stringMatching(
					/^Observation at index 1 \(conflict\): the ARC already has the value "2026-12-18".*Not written\.$/
				)
			}
		]);
		await expectServedIds(res);

		// the ARC page's write report has the rejection, by names; Transform does not touch it
		const [staging] = await t.db
			.select({ report: roCrateStaging.writeReport })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect(staging.report).toEqual([
			expect.objectContaining({
				kind: 'rejected',
				count: 1,
				message: expect.stringMatching(
					/^Not written \(conflict\): unit "G01-r1-c1", variable "Heading", time "2026-12-17T13:05:52\+0100": the ARC already has/
				)
			})
		]);
		expect(JSON.stringify(staging.report)).not.toContain('2026-12-30'); // no posted value

		// the same rejection on the next export is counted, not repeated
		res = await post([...changed, extra]);
		expect(res.locals.write).toMatchObject({ outcome: 'nothing', rejected: 1 });
		const [again] = await t.db
			.select({ report: roCrateStaging.writeReport })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect(again.report).toEqual([expect.objectContaining({ kind: 'rejected', count: 2 })]);
	});

	it("writes GridScore's uploadedBy and the token's owner into the commit trailers", async () => {
		const body = toArc(EXPORTS[0]).map((o) => ({ ...o, uploadedBy: 'ada.gridscore' }));
		const res = await post(body);
		expect(res.status).toBe(200);
		const message = repo.commits().at(-1)!.message;
		expect(message).toMatch(/\nUploaded-By: .+ \(MIRA token\)\n/);
		expect(message).toContain('Uploaded-By: ada.gridscore (client)');
	});

	it('names rejected observations by index and reason, and echoes the rest', async () => {
		const [good] = toArc(EXPORTS[0]);
		const res = await post([
			{ ...good, observationUnitDbId: brapiId(99, 'observation_unit', 'G01-r1-c1') },
			good,
			'not an observation',
			{ ...good, observationTimeStamp: 'yesterday' }
		]);
		expect(res.status).toBe(200);
		expect(res.body.result.data.map((o: Posted) => o.observationUnitName)).toEqual(['G01-r1-c1']);
		expect(statusOf(res, 'ERROR').map((s) => s.message.split(':')[0])).toEqual([
			'Observation at index 0 (unknown-unit)',
			'Observation at index 2 (unknown-unit)',
			'Observation at index 3 (invalid-timestamp)'
		]);
	});

	it('answers an empty array with no commit', async () => {
		const res = await post([]);
		expect(res.status).toBe(200);
		expect(res.body.result.data).toEqual([]);
		expect(repo.commitRequests()).toBe(0);
		expect(res.locals.write).toMatchObject({ outcome: 'nothing', posted: 0 });
	});

	/* --- who may write ------------------------------------------------------------------------ */

	it('refuses a read-only token with 403 before asking PLANTdataHUB', async () => {
		const { res } = await refused(toArc(EXPORTS[0]), 403, { token: reader });
		expect(res.body.message).toMatch(/cannot write/);
		expect(gitlab.projectCalls()).toHaveLength(0);
		expect(res.locals.write).toBeUndefined();
	});

	it('refuses a session cookie with 403', async () => {
		const { res } = await refused(toArc(EXPORTS[0]), 403, { locals: authenticatedLocals('alice') });
		expect(res.body.message).toMatch(/API token/);
	});

	it('answers an unknown repo and an unreadable ARC with the same 404', async () => {
		const denied = (await refused(toArc(EXPORTS[0]), 404, { token: outsider })).res;
		const unknown = (await refused(toArc(EXPORTS[0]), 404, { repo: 'No/Such-Arc' })).res;
		expect(JSON.stringify(denied.body)).toBe(
			JSON.stringify(unknown.body).replaceAll('No/Such-Arc', REPO)
		);
	});

	it('answers 403 with the fix when write-back is not ready', async () => {
		gitlab.setPat(SECRET, { scopes: ['read_api'], expiresAt: inDays(200) });
		const { res, commitRequests } = await refused(toArc(EXPORTS[0]), 403);
		expect(res.body.message).toMatch(/Fix: /);
		expect(commitRequests).toBe(0);
		expect(res.locals.write).toMatchObject({ outcome: 'refused' });
	});

	it('answers 403 with the fix when the bot may not push to the protected branch', async () => {
		gitlab.setMember(ARC_ID, BOT.id, 30); // Developer; main is for Maintainers
		const { res, commitRequests } = await refused(toArc(EXPORTS[0]), 403);
		expect(res.body.message).toMatch(/Fix: .*Maintainer/);
		expect(commitRequests).toBe(0);
	});

	it('answers 403 with the fix when PLANTdataHUB refuses the commit itself', async () => {
		repo.failNextCommit(403, 'You are not allowed to push into this branch');
		const { res } = await refused(toArc(EXPORTS[0]), 403);
		expect(res.body.message).toMatch(/not allowed to push.*Fix: .*Nothing was written/);
		expect(res.locals.write).toMatchObject({ outcome: 'refused' });
	});

	/* --- structural failures write nothing ----------------------------------------------------- */

	it('answers 409 for an ARC MIRA never imported', async () => {
		const { res } = await refused(toArc(EXPORTS[0]), 409, { repo: UNIMPORTED.repo });
		expect(res.body.message).toMatch(/has not imported this ARC/);
		expect(res.locals.write).toMatchObject({ outcome: 'rejected' });
	});

	it('answers 422 for a batch that would write to a blocked LFS file, and reports it', async () => {
		// a commit left the data file stored in git (were it a pointer again, the block would be lifted)
		repo = gitlab.repo(ARC_ID, {
			[WORKBOOK]: initial.assays[0].content,
			[SCORES]: initial.dataFiles[0].content!
		});
		await t.db
			.update(roCrateStaging)
			.set({
				writeBlockedFiles: [
					{ path: SCORES, commit: 'c'.repeat(40), reason: 'stored in git.', at: '2026-12-18' }
				]
			})
			.where(eq(roCrateStaging.arcId, ARC_ID));
		const { res } = await refused(toArc(EXPORTS[0]), 422);
		expect(res.body.message).toMatch(/^The batch was not written: MIRA stopped writing to/);
		const [staging] = await t.db
			.select({ report: roCrateStaging.writeReport })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect(staging.report).toEqual([expect.objectContaining({ kind: 'batch-rejected' })]);
	});

	it('answers 409 when the ARC changed under the batch twice', async () => {
		const text = new TextDecoder().decode(initial.dataFiles[0].content!);
		let pushes = 0;
		const push = () =>
			repo.pushElsewhere(
				{ [SCORES]: `${text}2020-07-0${++pushes}\tplot-extra\t\t\t\t\t7${pushes}\n` },
				{ lfs: true }
			);
		repo.onCommit(() => {
			push();
			repo.onCommit(push);
		});
		const { res, commitRequests } = await refused(toArc(EXPORTS[0]), 409);
		expect(commitRequests).toBe(2);
		expect(res.body.message).toMatch(/changed twice/);
		expect(res.locals.write).toMatchObject({ outcome: 'conflict' });
	});

	it('answers 503 with Retry-After while another write holds the ARC', async () => {
		let release!: () => void;
		const released = new Promise<void>((r) => (release = r));
		let locked!: () => void;
		const isLocked = new Promise<void>((r) => (locked = r));
		const holder = t.client.begin(async (tx) => {
			await tx`select pg_advisory_xact_lock(${0x4d57}, ${ARC_ID})`;
			locked();
			await released;
		});
		await isLocked;
		try {
			const { res, commitRequests } = await refused(toArc(EXPORTS[0]), 503);
			expect(commitRequests).toBe(0);
			expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
			expect(res.locals.write).toMatchObject({ outcome: 'conflict' });
		} finally {
			release();
			await holder;
		}
	});

	it('answers 503 with Retry-After when PLANTdataHUB does not answer', async () => {
		repo.failNextCommit(502, 'Bad Gateway');
		const res = await post(toArc(EXPORTS[0]));
		expect(res.status).toBe(503);
		expect(res.body.message).toMatch(/PLANTdataHUB did not answer.*Retrying is safe/);
		expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
		expect(repo.commits().filter((c) => c.authorName === 'MIRA[bot]')).toHaveLength(0);
		expect(res.locals.write).toMatchObject({ outcome: 'unavailable' });
	});

	/* --- the body ------------------------------------------------------------------------------ */

	it('refuses a body that is not an array (400), and one over 5 MB (413)', async () => {
		expect((await refused({ observations: [] }, 400)).commitRequests).toBe(0);
		const big = JSON.stringify([{ pad: 'x'.repeat(5 * 1024 * 1024) }]);
		expect((await refused(big, 413)).commitRequests).toBe(0);
	});
});

placeholderWithoutDb('POST /observations');
