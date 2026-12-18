/** The re-import after a write-back commit (docs/write-back-plan.md W9): the `await_ci` job against a real
 *  Postgres (DML-only role) and the GitLab stub's repository and CI (`gitlab-repo-stub.ts`). The commit is
 *  a push to the stub's repository, as the writer's would be; the end-to-end cases run the real worker
 *  dispatch (`workerExecute`) under the real runner, so the import that follows is the real Extract,
 *  Transform and Load. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { etlJob, roCrateDataFile, roCrateStaging, type EtlJob } from '$lib/server/db/schema';
import { setLogSink } from '$lib/server/log';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import {
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN
} from '$lib/server/test-support/datamap-fixtures';
import { stubGitlab, type GitlabStub } from '$lib/server/test-support/gitlab-stub';
import type { RepoStub } from '$lib/server/test-support/gitlab-repo-stub';
import { stageArc } from '$lib/server/test-support/seed';
import {
	ARC_ID,
	arcFiles,
	assayPath,
	ciCrate,
	dataPath,
	type ArcFiles,
	type World
} from '$lib/server/test-support/write-fixtures';
import { storeWriteCredential } from '$lib/server/write/credential';
import { Secret } from '$lib/server/write/secret';
import { checkCiWait } from './ci-wait';
import * as queue from './queue';
import { startRunner, type Runner } from './runner';
import { workerExecute } from './worker-execute';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const REPO = `lab/project-${ARC_ID}`;
const BOT = { id: 900, username: 'service_account_project_7_abc', name: 'MIRA[bot]', bot: true };
const SECRET = 'glpat-the-very-secret-bot-token-w9';
/** Polls until `get` gives a value (the real runner works in the background). */
async function until<T>(get: () => Promise<T | undefined>, what: string, ms = 10_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = await get();
		if (value !== undefined) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const SCORES = dataPath('scoring', 'scores.txt');
const WORKBOOK = assayPath('scoring');
const world: World = {
	studies: [{ identifier: 'trial', samples: ['plot-1', 'plot-2'] }],
	assays: [
		{
			identifier: 'scoring',
			files: [
				{
					name: 'scores.txt',
					columns: [DATE_COLUMN, SAMPLE_COLUMN, PLANT_HEIGHT_COLUMN],
					rows: [['2019-07-01', 'plot-1', '98.5']],
					links: [{ sample: 'plot-1' }, { sample: 'plot-2' }]
				}
			]
		}
	]
};

describe.skipIf(!hasTestDb)('re-import after a write-back commit (W9)', () => {
	let t: DmlTestDb;
	let gitlab: GitlabStub;
	let repo: RepoStub;
	let files: ArcFiles;
	let logs: string[];
	const runners: Runner[] = [];

	/** The crate the CI builds for `sha`: the ARC's, marked with the commit, so every build differs. */
	const crateFor = async (sha: string) =>
		JSON.stringify({ ...(await ciCrate(world, files)), 'mira:testBuiltFrom': sha });

	/** A commit on the default branch, as the writer makes one. */
	const write = () =>
		repo.pushElsewhere({
			[SCORES]: `${Buffer.from(repo.content(SCORES)!).toString()}\n`
		});

	const jobs = (kind: EtlJob['kind']) =>
		t.db
			.select()
			.from(etlJob)
			.where(and(eq(etlJob.arcId, ARC_ID), eq(etlJob.kind, kind)))
			.orderBy(etlJob.createdAt);
	const reload = async (id: string) =>
		(await t.db.select().from(etlJob).where(eq(etlJob.id, id)))[0];
	const staging = async () =>
		(await t.db.select().from(roCrateStaging).where(eq(roCrateStaging.arcId, ARC_ID)))[0];
	const awaitCi = (commit: string) =>
		queue.enqueueCiWait(t.db, { arcId: ARC_ID, commitSha: commit, requestedBy: t.userId });
	/** One check, as the worker makes it, with the bot's token. */
	const check = (job: EtlJob, opts: { now?: Date; timeoutSeconds?: number } = {}) =>
		checkCiWait(job, { getToken: async () => new Secret(SECRET), ...opts });

	function startWorker(id: string): Runner {
		const runner = startRunner({
			db: t.db,
			workerId: id,
			concurrency: 2,
			leaseSeconds: 30,
			pollSeconds: 0.05,
			retryDelaySeconds: 0,
			shutdownTimeoutSeconds: 5,
			log: () => {},
			execute: workerExecute
		});
		runners.push(runner);
		return runner;
	}

	beforeAll(async () => {
		t = await createDmlTestDb();
		useTestDb(t.db);
		files = await arcFiles(world);
	});
	afterAll(async () => {
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(async () => {
		logs = [];
		setLogSink((line) => logs.push(line));
		gitlab = stubGitlab();
		gitlab.setUser(SECRET, BOT);
		gitlab.setPat(SECRET, { scopes: ['api'], expiresAt: inDays(200) });
		gitlab.setProject(ARC_ID, { visibility: 'private', members: [SECRET] });
		gitlab.setMember(ARC_ID, BOT.id, 40);
		gitlab.setBranch(ARC_ID, { name: 'main', pushLevel: 40 });
		repo = gitlab.repo(ARC_ID, {
			[WORKBOOK]: files.assays[0].content,
			[SCORES]: files.dataFiles[0].content!
		});
		await t.db.delete(etlJob);
		await stageArc(t.db, ARC_ID, REPO, t.userId);
		await t.db
			.update(roCrateStaging)
			.set({ crateCommit: null, writeReport: [] })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		expect((await storeWriteCredential(ARC_ID, t.userId, new Secret(SECRET))).ok).toBe(true);
	});
	afterEach(async () => {
		await Promise.all(runners.splice(0).map((r) => r.stop()));
		// the service account's token is in no log line and no job row, whatever happened
		expect(logs.join('\n')).not.toContain(SECRET);
		const rows = await t.db.select().from(etlJob);
		expect(JSON.stringify(rows)).not.toContain(SECRET);
		setLogSink(undefined);
		vi.unstubAllGlobals();
	});

	it('pipeline success: queues a full import that extracts the commit with the bot token', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		const pipeline = repo.runPipeline(commit, {
			crate: 'success',
			crateBody: await crateFor(commit)
		});
		// a later push whose crate is not built yet: the import reads the files the crate was built from
		const atCommit = Buffer.from(repo.content(SCORES)!).toString();
		repo.pushElsewhere({ [SCORES]: `${atCommit}2019-07-02\tplot-2\t77\n` });

		startWorker('w1');
		const imported = await until(
			async () => {
				const [full] = await jobs('full');
				return full?.state === 'succeeded' ? full : undefined;
			},
			'the import',
			20_000
		);

		expect(imported).toMatchObject({ commitSha: commit, requestedBy: t.userId });
		expect(await reload(wait.id)).toMatchObject({ state: 'succeeded', pipelineId: pipeline });
		expect((await reload(wait.id)).crateBuiltAt).not.toBeNull();
		const row = await staging();
		expect(row).toMatchObject({
			crateCommit: commit,
			extractStatus: 'success',
			loadStatus: 'success'
		});
		expect(row.rawRoCrate).toMatchObject({ 'mira:testBuiltFrom': commit });
		const [file] = await t.db
			.select()
			.from(roCrateDataFile)
			.where(eq(roCrateDataFile.arcId, ARC_ID));
		expect(file.content?.toString()).toBe(atCommit);
		// every PLANTdataHUB call of the import went with the ARC's write credential
		expect(gitlab.projectCalls().map((c) => c.token)).toEqual([SECRET]);
	});

	it('finds the pipeline through GET /pipelines?sha= too, and waits while the crate job runs', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		// no pipeline yet: wait, with the shortest backoff
		expect(await check(wait)).toEqual({ ok: true, again: { afterSeconds: 5 } });

		const pipeline = repo.runPipeline(commit);
		const running = await check(wait, { now: new Date(wait.createdAt.getTime() + 60_000) });
		expect(running).toEqual({
			ok: true,
			again: { afterSeconds: 15 },
			progress: { pipelineId: pipeline }
		});
		expect(await jobs('full')).toHaveLength(0);
	});

	it('pipeline failure: the wait fails, the ARC page and the write report say why, nothing is queued', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		const pipeline = repo.runPipeline(commit, { crate: 'failed' });

		startWorker('w1');
		const ended = await until(async () => {
			const job = await reload(wait.id);
			return job.state === 'failed' ? job : undefined;
		}, 'the wait to fail');

		expect(ended.error).toMatch(
			new RegExp(`"ARC RO-Crate" failed for commit ${commit.slice(0, 8)} \\(.*/-/jobs/\\d+\\)`)
		);
		expect(ended.error).toMatch(/start the import on the ARC's page/);
		expect(ended.pipelineId).toBe(pipeline);
		expect(ended.attempts).toBe(1);
		expect((await staging()).writeReport).toEqual([
			expect.objectContaining({ kind: 'ci-failed', message: ended.error })
		]);
		expect(await jobs('full')).toHaveLength(0);
	});

	it('a pipeline without the crate job fails the wait once it has ended', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		repo.withoutCrateJob(true);
		repo.runPipeline(commit);

		const outcome = await check(wait);
		expect(outcome).toMatchObject({ ok: false, transient: false });
		expect(outcome.ok === false && 'error' in outcome && outcome.error).toMatch(
			/has no job "ARC RO-Crate"/
		);
	});

	it('timeout: a crate job still running after the time allowed fails the wait as ci-timeout', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		repo.runPipeline(commit);
		const later = new Date(wait.createdAt.getTime() + 601_000);

		expect(await check(wait, { now: new Date(wait.createdAt.getTime() + 599_000) })).toMatchObject({
			ok: true,
			again: { afterSeconds: 30 }
		});
		const outcome = await check(wait, { now: later });
		expect(outcome).toMatchObject({ ok: false, transient: false });
		expect(outcome.ok === false && 'error' in outcome && outcome.error).toMatch(
			/did not rebuild the RO-Crate for commit .* within 10 minutes.*is running/
		);
		expect((await staging()).writeReport).toEqual([
			expect.objectContaining({ kind: 'ci-timeout' })
		]);
		// no pipeline at all within the time is a timeout too
		const lonely = await awaitCi(write());
		const none = await check(lonely, { now: later });
		expect(none.ok === false && 'error' in none && none.error).toMatch(/No CI pipeline started/);
	});

	it('a re-run of the crate job counts by its newest run', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		const pipeline = repo.runPipeline(commit, { crate: 'failed' });
		repo.setCrateJob(pipeline, 'running', { retry: true });

		expect(await check(wait)).toMatchObject({ ok: true, again: {} });
		repo.setCrateJob(pipeline, 'success', { crateBody: await crateFor(commit) });
		const done = await check({ ...wait, pipelineId: pipeline });
		expect(done).toMatchObject({ ok: true, progress: { pipelineId: pipeline } });
		expect(done.ok && done.again).toBeFalsy();
		expect(await jobs('full')).toHaveLength(1);
	});

	it('two writes while an import is queued give one import', async () => {
		const first = write();
		const second = write();
		const [a, b] = [await awaitCi(first), await awaitCi(second)];
		repo.runPipeline(first, { crate: 'success', crateBody: await crateFor(first) });
		repo.runPipeline(second, { crate: 'success', crateBody: await crateFor(second) });

		const outcomes = [await check(a), await check(b)];
		for (const outcome of outcomes) expect(outcome.ok && outcome.again).toBeFalsy();
		const full = await jobs('full');
		expect(full).toHaveLength(1);
		expect(full[0]).toMatchObject({ state: 'queued', commitSha: first });
	});

	it('a write while an import from an older commit runs gives a second import once it has ended', async () => {
		const older = write();
		const { job: running } = await queue.enqueue(t.db, {
			arcId: ARC_ID,
			kind: 'full',
			requestedBy: t.userId
		});
		const claimed = await queue.claim(t.db, 'busy-worker', 60);
		expect(claimed?.id).toBe(running.id);

		const commit = write();
		const wait = await awaitCi(commit);
		repo.runPipeline(commit, { crate: 'success', crateBody: await crateFor(commit) });

		// the running import may have read the crate from before the commit: wait for it
		const first = await check(wait);
		expect(first).toMatchObject({ ok: true, again: { afterSeconds: 10 } });
		expect(first.ok && first.progress?.crateBuiltAt).toBeInstanceOf(Date);
		expect(await jobs('full')).toHaveLength(1);

		// it ends, having read the older commit's crate
		await t.db
			.update(roCrateStaging)
			.set({ crateCommit: older })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		const claim = { ...claimed!, workerId: 'busy-worker' };
		expect(await queue.complete(t.db, claim)).toBe(true);

		const again = await check({ ...wait, crateBuiltAt: new Date(), pipelineId: 1 });
		expect(again.ok && again.again).toBeFalsy();
		const full = await jobs('full');
		expect(full).toHaveLength(2);
		expect(full[1]).toMatchObject({ state: 'queued', commitSha: commit });
	});

	it('an import already at the write (or past it) gives none', async () => {
		const commit = write();
		const later = write(); // someone pushed after MIRA's commit, and MIRA imported that
		const wait = await awaitCi(commit);
		repo.runPipeline(commit, { crate: 'success', crateBody: await crateFor(commit) });

		for (const extracted of [commit, later]) {
			await t.db
				.update(roCrateStaging)
				.set({ crateCommit: extracted })
				.where(eq(roCrateStaging.arcId, ARC_ID));
			const outcome = await check(wait);
			expect(outcome).toMatchObject({ ok: true });
			expect(outcome.ok && outcome.again).toBeFalsy();
		}
		expect(await jobs('full')).toHaveLength(0);

		// an import from before the commit is not enough
		const before = repo.commits()[0].id;
		await t.db
			.update(roCrateStaging)
			.set({ crateCommit: before })
			.where(eq(roCrateStaging.arcId, ARC_ID));
		await check(wait);
		expect(await jobs('full')).toHaveLength(1);
	});

	it('survives a restart in the middle of polling: a stopped worker, then a dead one', async () => {
		const commit = write();
		const wait = await awaitCi(commit);
		const pipeline = repo.runPipeline(commit);

		// worker A checks once and puts the wait back (no attempt counted), then shuts down
		const a = startWorker('worker-a');
		const snoozed = await until(async () => {
			const job = await reload(wait.id);
			return job.state === 'queued' && job.pipelineId === pipeline ? job : undefined;
		}, 'the first check');
		expect(snoozed.attempts).toBe(0);
		await a.stop();

		// the crate is built meanwhile; a worker claims the wait and dies holding it
		repo.setCrateJob(pipeline, 'success', { crateBody: await crateFor(commit) });
		await t.db
			.update(etlJob)
			.set({ runAfter: sql`now()` })
			.where(eq(etlJob.id, wait.id));
		const dead = await queue.claim(t.db, 'worker-dead', 1);
		expect(dead?.id).toBe(wait.id);

		// worker B takes over once the lease has expired, and the import follows
		startWorker('worker-b');
		const imported = await until(
			async () => {
				const [full] = await jobs('full');
				return full?.state === 'succeeded' ? full : undefined;
			},
			'the import',
			20_000
		);
		expect(imported.commitSha).toBe(commit);
		expect(await reload(wait.id)).toMatchObject({ state: 'succeeded', lockedBy: null });
		expect((await staging()).crateCommit).toBe(commit);
	});

	it('a wait never blocks an import someone starts, and is not "the latest import"', async () => {
		const wait = await awaitCi(write());
		const { created } = await queue.enqueue(t.db, {
			arcId: ARC_ID,
			kind: 'full',
			requestedBy: t.userId
		});
		expect(created).toBe(true);
		const latest = await queue.getLatestJob(t.db, ARC_ID);
		expect(latest?.kind).toBe('full');
		expect((await queue.getLatestCiWait(t.db, ARC_ID))?.id).toBe(wait.id);
	});
});

placeholderWithoutDb('re-import after a write-back commit (W9)');
