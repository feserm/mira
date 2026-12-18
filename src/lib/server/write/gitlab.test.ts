/** The GitLab writer (docs/write-back-plan.md W7) against a stubbed PLANTdataHUB with a git repository
 *  (`gitlab-repo-stub.ts`, modelled on what the W7 spike measured) and Postgres (the write lock and the
 *  blocked files, as the DML-only role). What is proven: one commit per batch with `last_commit_id`, LFS
 *  files stay LFS, the token never reaches the storage host, a stale head is retried once, a protected
 *  branch and a failed commit leave nothing behind, and two writes to one ARC are serialized. */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { roCrateStaging } from '$lib/server/db/schema';
import { setLogSink } from '$lib/server/log';
import { readTable } from '$lib/server/etl/tabular';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN
} from '$lib/server/test-support/datamap-fixtures';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { stubGitlab, type GitlabStub } from '$lib/server/test-support/gitlab-stub';
import type { RepoStub } from '$lib/server/test-support/gitlab-repo-stub';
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
	unitsOf,
	variableDbId,
	type World
} from '$lib/server/test-support/write-fixtures';
import { readAssayWorkbook } from './assay-workbook';
import type { WriteCredential } from './credential';
import {
	assayWorkbookPaths,
	commitBatch,
	COMMIT_AUTHOR,
	lfsPointerText,
	parseLfsPointer,
	WriteConflict,
	WriteRefused,
	type CommitBatchInput
} from './gitlab';
import { BatchRejected, type ArcUnit, type PostedObservation } from './plan';
import { Secret } from './secret';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const BOT = { id: 900, username: 'service_account_project_7_abc', name: 'MIRA[bot]', bot: true };
const SECRET = 'glpat-the-very-secret-bot-token-7';
const SCORES = dataPath('scoring', 'scores.txt');
const WORKBOOK = assayPath('scoring');
const PLOTS = ['plot-1', 'plot-2', 'plot-3'];

const world: World = {
	studies: [{ identifier: 'trial', samples: PLOTS }],
	assays: [
		{
			identifier: 'scoring',
			files: [
				{
					name: 'scores.txt',
					columns: [DATE_COLUMN, SAMPLE_COLUMN, PLANT_HEIGHT_COLUMN],
					rows: [['2019-07-01', 'plot-1', '98.5']],
					links: PLOTS.map((sample) => ({ sample }))
				}
			]
		}
	]
};

const credential = (): WriteCredential => ({
	kind: 'project_service_account',
	source: 'project',
	secret: new Secret(SECRET),
	botUserId: BOT.id,
	botUsername: BOT.username,
	botName: BOT.name,
	expiresAt: new Date('2099-12-31')
});

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

/* --- pure parts ---------------------------------------------------------------------------- */

describe('assayWorkbookPaths', () => {
	it('lists the assays in the order the investigation names them', () => {
		const crate = JSON.parse(
			readFileSync('src/lib/server/test-support/fixtures/phenosphere-ro-crate.json', 'utf8')
		);
		expect(assayWorkbookPaths(crate)).toEqual(
			[
				'phenotyping2016',
				'phenotyping2017',
				'phenotyping2018',
				'phenotyping2019',
				'phenotypingGlasshouse',
				'phenotypingPhenosphere2016Sim',
				'phenotypingPhenosphereAvg'
			].map((a) => `assays/${a}/isa.assay.xlsx`)
		);
	});

	it('reads the crate the ARC CI builds (ARCtrl), and nothing from an empty one', async () => {
		const files = await arcFiles(world);
		expect(assayWorkbookPaths(await ciCrate(world, files))).toEqual([WORKBOOK]);
		expect(assayWorkbookPaths({})).toEqual([]);
		expect(assayWorkbookPaths(null)).toEqual([]);
	});
});

describe('LFS pointers', () => {
	it('writes the pointer Git LFS writes, and reads it back', () => {
		const pointer = { oid: 'a'.repeat(64), size: 11763 };
		const text = lfsPointerText(pointer);
		expect(text).toBe(
			`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 11763\n`
		);
		expect(parseLfsPointer(new TextEncoder().encode(text))).toEqual(pointer);
		expect(parseLfsPointer(new TextEncoder().encode('Sample\tDate\n'))).toBeUndefined();
		expect(
			parseLfsPointer(new TextEncoder().encode('version https://git-lfs.github.com/spec/v1\n'))
		).toBe('unreadable');
	});
});

/* --- against the stub and Postgres --------------------------------------------------------- */

describe.skipIf(!hasTestDb)('commitBatch (stubbed PLANTdataHUB, Postgres)', () => {
	let t: DmlTestDb;
	let gitlab: GitlabStub;
	let repo: RepoStub;
	let logs: string[];
	let crate: Record<string, unknown>;
	let units: ArcUnit[];
	let heightId: string;
	let initial: Awaited<ReturnType<typeof arcFiles>>;

	const observation = (plot: string, value: string, at = '2026-12-17T11:36:12+0100') => ({
		observationUnitDbId: unitDbId(plot),
		observationVariableDbId: heightId,
		studyDbId: studyDbId('trial'),
		observationTimeStamp: at,
		value,
		collector: 'Field Person'
	});

	const input = (observations: PostedObservation[]): CommitBatchInput => ({
		arcId: ARC_ID,
		credential: credential(),
		rawRoCrate: crate,
		units,
		observations,
		uploadedBy: { tokenOwner: 'Ada Lovelace', client: ['ada.gridscore'] }
	});

	/** A fresh repository with the world's files, the data file in LFS or not. */
	const freshRepo = (lfs: boolean) =>
		(repo = gitlab.repo(
			ARC_ID,
			{
				[WORKBOOK]: initial.assays[0].content,
				[SCORES]: initial.dataFiles[0].content!,
				'.gitattributes': '**/dataset/** filter=lfs diff=lfs merge=lfs -text\n'
			},
			{ lfs: lfs ? [SCORES] : [] }
		));

	beforeAll(async () => {
		t = await createDmlTestDb();
		useTestDb(t.db);
		await stageArc(t.db, ARC_ID, `lab/project-${ARC_ID}`);
		vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
		initial = await arcFiles(world);
		crate = await ciCrate(world, initial);
		const imported = await importArc(world, initial);
		units = unitsOf(imported);
		heightId = variableDbId(imported, PLANT_HEIGHT_COLUMN.header ?? PLANT_HEIGHT_COLUMN.label);
		vi.unstubAllGlobals();
	});
	afterAll(async () => {
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(async () => {
		await t.db
			.update(roCrateStaging)
			.set({ writeBlockedFiles: [] })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		logs = [];
		setLogSink((line) => logs.push(line));
		gitlab = stubGitlab();
		gitlab.setUser(SECRET, BOT);
		gitlab.setProject(ARC_ID, { visibility: 'private', members: [SECRET] });
		gitlab.setMember(ARC_ID, BOT.id, 40);
	});
	afterEach(() => {
		// the token is in no log line, whatever happened
		expect(logs.join('\n')).not.toContain(SECRET);
		setLogSink(undefined);
		vi.unstubAllGlobals();
	});

	it('a plain data file: one commit with both files, then nothing to do for the same batch', async () => {
		freshRepo(false);
		const before = repo.head();
		const result = await commitBatch(
			input([observation('plot-2', '101'), observation('plot-3', '87')])
		);

		expect(result.kind).toBe('committed');
		if (result.kind !== 'committed') return;
		expect(result).toMatchObject({ head: before, attempts: 1, lfsFiles: [], blocked: [] });
		const commits = repo.commits();
		expect(commits).toHaveLength(2);
		const commit = commits[1];
		expect(commit.id).toBe(result.commit);
		expect(commit.parent).toBe(before);
		expect(commit.paths.sort()).toEqual([WORKBOOK, SCORES].sort());
		expect(commit.authorName).toBe(COMMIT_AUTHOR);
		expect(commit.authorEmail).toBe(`${BOT.username}@noreply.gitlab.test`);
		expect(commit.message).toMatch(/^Add 2 observations through MIRA write-back\n/);
		expect(commit.message).toContain(`- ${SCORES}: 2 rows (rows 3-4)`);
		expect(commit.message).toContain('Uploaded-By: Ada Lovelace (MIRA token)');
		expect(commit.message).toContain('Uploaded-By: ada.gridscore (client)');
		expect(commit.message).toMatch(/\nVia: MIRA \d+\.\d+\.\d+$/);
		expect(commit.message).not.toContain('[skip ci]');

		// what was committed is the plan's content: old rows unchanged, new rows appended
		expect(repo.isPointer(SCORES)).toBe(false);
		expect(text(repo.stored(SCORES))).toBe(text(result.plan.dataFiles[0].content));
		expect(readTable(repo.stored(SCORES)!).slice(2)).toEqual([
			['2026-12-17T11:36:12+0100', 'plot-2', '101'],
			['2026-12-17T11:36:12+0100', 'plot-3', '87']
		]);
		const assay = await readAssayWorkbook(repo.stored(WORKBOOK)!);
		expect(assay.Tables[0].RowCount).toBe(PLOTS.length + 2);

		const again = await commitBatch(
			input([observation('plot-2', '101'), observation('plot-3', '87')])
		);
		expect(again.kind).toBe('nothing-to-do');
		expect(again.plan.outcomes.map((o) => o.status)).toEqual(['exists', 'exists']);
		expect(repo.commits()).toHaveLength(2);
		expect(repo.commitRequests()).toBe(1);
	});

	it('an LFS data file stays LFS: the object is uploaded, the pointer committed, no token to storage', async () => {
		freshRepo(true);
		const result = await commitBatch(input([observation('plot-2', '101')]));
		expect(result.kind).toBe('committed');
		if (result.kind !== 'committed') return;
		expect(result.lfsFiles).toEqual([SCORES]);
		expect(result.blocked).toEqual([]);
		expect(result.unchecked).toEqual([]);

		// as stored: a pointer, to the planned content, which is in LFS storage
		const planned = result.plan.dataFiles[0].content;
		expect(repo.isPointer(SCORES)).toBe(true);
		expect(text(repo.content(SCORES))).toBe(text(planned));
		expect(parseLfsPointer(repo.stored(SCORES)!)).toMatchObject({ size: planned.length });
		// the workbook is no LFS file and is committed as bytes
		expect(repo.isPointer(WORKBOOK)).toBe(false);

		// the old content was read through the storage host, without the token
		const storage = repo.storageRequests();
		expect(storage.length).toBeGreaterThan(0);
		for (const r of storage) expect(r).toMatchObject({ authorization: null, privateToken: null });

		// batch with Basic auth as the bot; the upload without Transfer-Encoding; no verify offered
		const lfs = repo.lfsRequests();
		expect(lfs.map((r) => r.kind)).toEqual(['batch', 'upload']);
		const [user] = Buffer.from(lfs[0].headers.authorization.slice(6), 'base64')
			.toString()
			.split(':');
		expect(user).toBe(BOT.username);
		expect(lfs[1].headers['transfer-encoding']).toBeUndefined();
	});

	it('uses the verify action when it is offered', async () => {
		freshRepo(true);
		repo.offerVerify(true);
		expect((await commitBatch(input([observation('plot-2', '101')]))).kind).toBe('committed');
		expect(repo.lfsRequests().map((r) => r.kind)).toEqual(['batch', 'upload', 'verify']);
	});

	it('a commit that fails after the upload leaves an orphan object; the retry reuses it', async () => {
		freshRepo(true);
		const head = repo.head();
		repo.failNextCommit(502, 'Bad Gateway');
		await expect(commitBatch(input([observation('plot-2', '101')]))).rejects.toThrow(
			/PLANTdataHUB did not answer/
		);
		expect(repo.head()).toBe(head);
		const objects = repo.lfsObjects().size;
		expect(objects).toBe(2); // the original and the orphan

		const retry = await commitBatch(input([observation('plot-2', '101')]));
		expect(retry.kind).toBe('committed');
		expect(repo.lfsObjects().size).toBe(objects);
		// the second batch request offered no upload: the object was already there
		expect(repo.lfsRequests().map((r) => r.kind)).toEqual(['batch', 'upload', 'batch']);
	});

	it('a stale head is planned again once, on top of what the other push wrote', async () => {
		freshRepo(true);
		const other = `${text(initial.dataFiles[0].content!)}2020-07-01\tplot-3\t77\n`;
		repo.onCommit(() => repo.pushElsewhere({ [SCORES]: other }, { lfs: true }));

		const result = await commitBatch(input([observation('plot-2', '101')]));
		expect(result.kind).toBe('committed');
		if (result.kind !== 'committed') return;
		expect(result.attempts).toBe(2);
		expect(repo.commitRequests()).toBe(2);
		expect(repo.commits().map((c) => c.message.split('\n')[0])).toEqual([
			'initial commit',
			'a push from elsewhere',
			'Add 1 observation through MIRA write-back'
		]);
		// the other push's row is kept, ours comes after it
		expect(readTable(repo.content(SCORES)!).slice(1)).toEqual([
			['2019-07-01', 'plot-1', '98.5'],
			['2020-07-01', 'plot-3', '77'],
			['2026-12-17T11:36:12+0100', 'plot-2', '101']
		]);
		expect(result.plan.dataFiles[0].rows[0].row).toBe(4);
		expect(repo.isPointer(SCORES)).toBe(true);
	});

	it('stale twice is a conflict, and nothing of MIRA is committed', async () => {
		freshRepo(false);
		let pushes = 0;
		const push = () =>
			repo.pushElsewhere({
				[SCORES]: `${text(initial.dataFiles[0].content!)}2020-07-0${++pushes}\tplot-3\t7${pushes}\n`
			});
		repo.onCommit(() => {
			push();
			repo.onCommit(push);
		});
		const error = await commitBatch(input([observation('plot-2', '101')])).catch((e) => e);
		expect(error).toBeInstanceOf(WriteConflict);
		expect(error.reason).toBe('stale');
		expect(repo.commitRequests()).toBe(2);
		expect(repo.commits().every((c) => c.authorName !== COMMIT_AUTHOR)).toBe(true);
	});

	it('a branch the bot may not push to is refused with the fix, nothing committed', async () => {
		freshRepo(false);
		gitlab.setMember(ARC_ID, BOT.id, 30); // Developer; main is protected for Maintainers
		const error = await commitBatch(input([observation('plot-2', '101')])).catch((e) => e);
		expect(error).toBeInstanceOf(WriteRefused);
		expect(error.message).toContain('You are not allowed to push into this branch');
		expect(error.fix).toMatch(/Maintainer/);
		expect(repo.commits()).toHaveLength(1);
	});

	it('a token PLANTdataHUB no longer accepts is refused before anything is read', async () => {
		freshRepo(false);
		gitlab.rejectToken(SECRET);
		await expect(commitBatch(input([observation('plot-2', '101')]))).rejects.toBeInstanceOf(
			WriteRefused
		);
		expect(repo.commitRequests()).toBe(0);
	});

	it('a missing LFS object rejects the batch: repeats in that file could not be ruled out', async () => {
		freshRepo(false);
		// a pointer whose object was never uploaded
		repo.pushElsewhere({ [SCORES]: lfsPointerText({ oid: 'b'.repeat(64), size: 10 }) });
		await expect(commitBatch(input([observation('plot-2', '101')]))).rejects.toThrow(BatchRejected);
		expect(repo.commitRequests()).toBe(0);
	});

	it('a file that stops being LFS is blocked, shown, refused, and written again once it is LFS', async () => {
		freshRepo(true);
		repo.convertPointerUpdates(true);
		const result = await commitBatch(input([observation('plot-2', '101')]));
		expect(result.kind).toBe('committed');
		if (result.kind !== 'committed') return;
		expect(repo.isPointer(SCORES)).toBe(false);
		expect(result.blocked).toEqual([
			expect.objectContaining({ path: SCORES, commit: result.commit })
		]);
		const [row] = await t.db
			.select({ blocked: roCrateStaging.writeBlockedFiles })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect(row.blocked.map((b) => b.path)).toEqual([SCORES]);
		expect(logs.some((l) => l.includes('no longer stored in Git LFS'))).toBe(true);

		// refused while the file is outside LFS
		repo.convertPointerUpdates(false);
		const heads = repo.commits().length;
		await expect(commitBatch(input([observation('plot-3', '90')]))).rejects.toThrow(
			/MIRA stopped writing to assays\/scoring\/dataset\/scores\.txt/
		);
		expect(repo.commits()).toHaveLength(heads);

		// the owner puts it back into LFS: writes go on, and the block is gone
		repo.pushElsewhere({ [SCORES]: repo.content(SCORES)! }, { lfs: true });
		const later = await commitBatch(input([observation('plot-3', '90')]));
		expect(later.kind).toBe('committed');
		expect(repo.isPointer(SCORES)).toBe(true);
		const [after] = await t.db
			.select({ blocked: roCrateStaging.writeBlockedFiles })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect(after.blocked).toEqual([]);
	});

	it('two simultaneous exports of the same batch make one commit', async () => {
		freshRepo(true);
		const batch = [observation('plot-2', '101'), observation('plot-3', '87')];
		const results = await Promise.all([commitBatch(input(batch)), commitBatch(input(batch))]);
		expect(results.map((r) => r.kind).sort()).toEqual(['committed', 'nothing-to-do']);
		expect(repo.commits()).toHaveLength(2);
		expect(readTable(repo.content(SCORES)!)).toHaveLength(4);
	});

	it('waits for a write to the same ARC that another pod holds the lock for', async () => {
		freshRepo(false);
		let release!: () => void;
		const released = new Promise<void>((r) => (release = r));
		let locked!: () => void;
		const isLocked = new Promise<void>((r) => (locked = r));
		// another pod: its own connection, holding the ARC's write lock
		const holder = t.client.begin(async (tx) => {
			await tx`select pg_advisory_xact_lock(${0x4d57}, ${ARC_ID})`;
			locked();
			await released;
		});
		await isLocked;
		let done = false;
		const write = commitBatch(input([observation('plot-2', '101')])).then((r) => {
			done = true;
			return r;
		});
		await new Promise((r) => setTimeout(r, 300));
		expect(done).toBe(false);
		expect(repo.commitRequests()).toBe(0);
		release();
		await holder;
		expect((await write).kind).toBe('committed');
	});

	it('an ARC that was never imported is rejected', async () => {
		freshRepo(false);
		await expect(commitBatch({ ...input([]), arcId: 4242 })).rejects.toThrow(/not been imported/);
	});
});

placeholderWithoutDb('commitBatch (stubbed PLANTdataHUB, Postgres)');
