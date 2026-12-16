/** Migration 0010_per_arc_entities on a database that already holds imported ARCs: it empties the
 *  BrAPI tables (whose formerly shared rows cannot be given an arc_id), queues one rebuild per ARC,
 *  and the worker then rebuilds every ARC from its staged RO-Crate. Starts from the real migrations
 *  up to 0009 and data written in that schema, as a deployed database would be. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTableName, is, sql } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import * as schema from '$lib/server/db/schema';
import * as brapiCore from '$lib/server/db/schema/brapi/core';
import * as brapiGermplasm from '$lib/server/db/schema/brapi/germplasm';
import * as brapiPhenotyping from '$lib/server/db/schema/brapi/phenotyping';
import { hasTestDb, testDbUrl } from '$lib/server/etl/test-db';
import { executeJob } from '$lib/server/etl/execute';
import { startRunner } from '$lib/server/etl/runner';
import { arcSpec, roCrate } from '$lib/server/test-support/arc-fixtures';
import { callBrapi } from '$lib/server/test-support/brapi-event';
import { useTestDb } from '$lib/server/test-support/db-mock';
import { stubGitlab } from '$lib/server/test-support/gitlab-stub';
import { placeholderWithoutDb, type AppDb } from '$lib/server/test-support/dml-db';
import { waitFor } from '$lib/server/test-support/wait';
import { GET as germplasmGET } from '../../../routes/[repo]/brapi/v2/germplasm/+server';
import { GET as trialsGET } from '../../../routes/[repo]/brapi/v2/trials/+server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const BEFORE = '0009_germplasm_nullable_pui_crop';
/** Every table the migration empties: the BrAPI tables, and nothing else. */
const BRAPI_TABLES = [brapiCore, brapiGermplasm, brapiPhenotyping].flatMap((module) =>
	Object.values(module).filter((value): value is PgTable => is(value, PgTable))
);

/** The repo's migrations up to and including `tag`, as a folder drizzle's migrator can read. */
function migrationsUpTo(tag: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'mira-migrations-'));
	const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
	const last = journal.entries.findIndex((e: { tag: string }) => e.tag === tag);
	if (last < 0) throw new Error(`no migration ${tag}`);
	journal.entries = journal.entries.slice(0, last + 1);
	cpSync('drizzle', dir, { recursive: true });
	writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify(journal));
	return dir;
}

describe.skipIf(!hasTestDb)('migration 0010_per_arc_entities (real Postgres)', () => {
	const name = `mira_test_${randomUUID().replace(/-/g, '')}`;
	let admin: postgres.Sql;
	let client: postgres.Sql;
	let db: AppDb;
	let oldFolder: string;
	const userId = 'u-importer';
	const otherUser = 'u-requester';

	beforeAll(async () => {
		admin = postgres(testDbUrl!, { max: 1, onnotice: () => {} });
		await admin.unsafe(`create database ${name}`);
		const url = new URL(testDbUrl!);
		url.pathname = `/${name}`;
		client = postgres(url.toString(), { max: 10, onnotice: () => {} });
		db = drizzle(client, { schema });
		useTestDb(db);
		oldFolder = migrationsUpTo(BEFORE);
		await migrate(db, { migrationsFolder: oldFolder });
	});
	afterAll(async () => {
		vi.unstubAllGlobals();
		useTestDb(undefined);
		rmSync(oldFolder, { recursive: true, force: true });
		await client?.end({ timeout: 5 });
		await admin?.unsafe(`drop database if exists ${name} with (force)`);
		await admin?.end({ timeout: 5 });
	});

	const count = async (table: string, where = 'true') =>
		(await client.unsafe(`select count(*)::int as n from "${table}" where ${where}`))[0]
			.n as number;

	it('empties the BrAPI tables, queues one rebuild per extracted ARC, and the worker rebuilds them', async () => {
		// --- A database as 0009 left it: ARCs 1 and 2 imported and sharing a contact, a site and a
		// germplasm row (ARC 1 with no extracted_by); ARC 3's Extract failed; ARC 4 was being
		// re-imported by a worker of the previous version.
		const crate = JSON.stringify(roCrate(arcSpec()));
		await client.unsafe(`
			insert into "user" (id, name, email) values
				('${userId}', 'Importer', 'importer@example.org'),
				('${otherUser}', 'Requester', 'requester@example.org');
			insert into ro_crate_staging (arc_id, path, raw_ro_crate, extract_status, extracted_by,
				transform_status, transformed_by, load_status, loaded_by) values
				(1, 'Group/One', '${crate}', 'success', null, 'success', '${userId}', 'success', '${userId}'),
				(2, 'Group/Two', '${crate}', 'success', '${userId}', 'success', '${userId}', 'success', '${userId}'),
				(3, 'Group/Three', null, 'failed', '${userId}', 'pending', null, 'pending', null),
				(4, 'Group/Four', '${crate}', 'success', '${userId}', 'success', '${userId}', 'success', '${userId}');
			insert into trial (id, arc_id, source_id, name) values
				('00000000-0000-4000-8000-000000000001', 1, 'INV1', 'One'),
				('00000000-0000-4000-8000-000000000002', 2, 'INV1', 'Two');
			insert into contact (id, name, orcid) values
				('00000000-0000-4000-8000-0000000000c1', 'Rich Roe', '0000-0001-2345-6789');
			insert into trial_contact (trial_id, contact_id) values
				('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000c1'),
				('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000c1');
			insert into location (id, name, institute_name) values
				('00000000-0000-4000-8000-0000000000a1', 'Site X', 'Example Institute');
			insert into study (id, arc_id, source_id, name, trial_id, location_id) values
				('00000000-0000-4000-8000-0000000000b1', 1, 'S1', 'S1', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1'),
				('00000000-0000-4000-8000-0000000000b2', 2, 'S1', 'S1', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1');
			insert into germplasm (id, germplasm_name, germplasm_pui, common_crop_name) values
				('00000000-0000-4000-8000-0000000000d1', 'Seed-A', '1:Seed-A', 'Maize');
			insert into observation_unit (arc_id, source_id, study_id, germplasm_id) values
				(1, 'Plot-1', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000d1'),
				(2, 'Plot-1', '00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000d1');
			insert into etl_job (arc_id, kind, requested_by, state, created_at) values
				(1, 'full', '${userId}', 'succeeded', now() - interval '2 days'),
				(1, 'full', '${otherUser}', 'succeeded', now() - interval '1 day');
			insert into etl_job (arc_id, kind, requested_by, state) values (2, 'load', '${userId}', 'queued');
			insert into etl_job (arc_id, kind, requested_by, state, attempts, locked_by, lease_expires_at)
				values (4, 'full', '${userId}', 'running', 1, 'old-worker', now() + interval '5 minutes');
		`);
		const queuedLoad = (
			await client`select id from etl_job where arc_id = 2 and state = 'queued'`
		)[0].id;

		// --- The migration, as the deploy's migration Job applies it.
		await migrate(db, { migrationsFolder: 'drizzle' });

		expect(BRAPI_TABLES).toHaveLength(36);
		for (const table of BRAPI_TABLES) {
			const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from ${table}`);
			expect(n, getTableName(table)).toBe(0);
		}
		expect(await count('user')).toBe(2);
		expect(await count('ro_crate_staging', 'raw_ro_crate is not null')).toBe(3);
		expect(
			await client`select arc_id, transform_status, load_status, transformed_by, loaded_by
				from ro_crate_staging order by arc_id`
		).toEqual(
			[1, 2, 3, 4].map((arc_id) => ({
				arc_id,
				transform_status: 'pending',
				load_status: 'pending',
				transformed_by: null,
				loaded_by: null
			}))
		);

		const jobs = await client`select id, arc_id, kind, state, requested_by, error from etl_job
			where state in ('queued', 'running') or (arc_id = 4 and state = 'failed') order by arc_id, state`;
		expect(
			jobs.map(({ arc_id, kind, state, requested_by }) => [arc_id, kind, state, requested_by])
		).toEqual([
			// no extracted_by: whoever requested the ARC's latest job
			[1, 'transform', 'queued', otherUser],
			// the queued load job became a transform job; no second one
			[2, 'transform', 'queued', userId],
			// ARC 3 was never extracted: nothing to rebuild from
			// the old worker's job is stopped, and the ARC queued again (enum order: queued < failed)
			[4, 'transform', 'queued', userId],
			[4, 'full', 'failed', userId]
		]);
		expect(jobs.find((j) => j.arc_id === 2)!.id).toBe(queuedLoad);
		expect(jobs.find((j) => j.state === 'failed')!.error).toMatch(/migration 0010/);

		// --- The worker. Transform makes no outbound calls, so the rebuild needs only the database.
		const runner = startRunner({
			db,
			workerId: 'new-worker',
			concurrency: 2,
			leaseSeconds: 30,
			pollSeconds: 0.05,
			retryDelaySeconds: 0,
			shutdownTimeoutSeconds: 5,
			log: () => {},
			execute: (job, beginStep) =>
				executeJob(job.kind, job.arcId, {
					userId: job.requestedBy,
					getToken: async () => {
						throw new Error('a rebuild must not need PLANTdataHUB');
					},
					beginStep
				})
		});
		try {
			await waitFor(
				async () => (await count('etl_job', `state in ('queued', 'running')`)) === 0,
				'the rebuild jobs to finish'
			);
		} finally {
			await runner.stop();
		}
		expect(await count('etl_job', `state = 'failed'`)).toBe(1); // only the one the migration stopped
		expect(
			await client`select arc_id, transform_status, load_status from ro_crate_staging
				where extract_status = 'success' order by arc_id`
		).toEqual(
			[1, 2, 4].map((arc_id) => ({ arc_id, transform_status: 'success', load_status: 'success' }))
		);

		// --- Every rebuilt ARC serves its data again, from rows of its own.
		stubGitlab({ unknownProjects: 'public' });
		for (const repo of ['Group/One', 'Group/Two', 'Group/Four']) {
			const germplasm = (await callBrapi(germplasmGET, { repo })).body.result.data;
			expect(germplasm.map((g: { germplasmName: string }) => g.germplasmName).sort()).toEqual([
				'Seed-A',
				'Seed-B'
			]);
			expect(germplasm.every((g: { germplasmPUI: string | null }) => g.germplasmPUI === null)).toBe(
				true
			);
			const [trial] = (await callBrapi(trialsGET, { repo })).body.result.data;
			expect(trial.trialName).toBe('Drought trial');
			expect(trial.contacts).toHaveLength(3);
		}
		expect(await count('germplasm')).toBe(6);
		expect(await count('contact')).toBe(12);
		expect(await count('location')).toBe(3);
	});
});

placeholderWithoutDb('migration 0010_per_arc_entities (real Postgres)');
