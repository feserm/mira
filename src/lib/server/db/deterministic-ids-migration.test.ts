/** Migration 0012_deterministic_ids on a database whose BrAPI rows have random ids: it empties the
 *  BrAPI tables and queues one rebuild per ARC, and the worker's Load gives every row its
 *  deterministic id (docs/write-back-plan.md W2). Starts from the real migrations up to 0011 and rows
 *  as the previous version wrote them. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { getTableName, is, sql } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { brapiId } from '$lib/server/brapi/ids';
import * as schema from '$lib/server/db/schema';
import * as brapiCore from '$lib/server/db/schema/brapi/core';
import * as brapiGermplasm from '$lib/server/db/schema/brapi/germplasm';
import * as brapiPhenotyping from '$lib/server/db/schema/brapi/phenotyping';
import { executeJob } from '$lib/server/etl/execute';
import { startRunner } from '$lib/server/etl/runner';
import { hasTestDb, testDbUrl } from '$lib/server/etl/test-db';
import { arcSpec, roCrate } from '$lib/server/test-support/arc-fixtures';
import { useTestDb } from '$lib/server/test-support/db-mock';
import { placeholderWithoutDb, type AppDb } from '$lib/server/test-support/dml-db';
import { migrationsUpTo } from '$lib/server/test-support/migrations';
import { waitFor } from '$lib/server/test-support/wait';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const BEFORE = '0011_api_token_scopes';
const BRAPI_TABLES = [brapiCore, brapiGermplasm, brapiPhenotyping].flatMap((module) =>
	Object.values(module).filter((value): value is PgTable => is(value, PgTable))
);
/** BrAPI tables with an arc_id and a source_id: the ones whose ids are deterministic. */
const ARC_SCOPED = BRAPI_TABLES.filter((table) => 'sourceId' in table && 'arcId' in table).map(
	(table) => getTableName(table)
);

describe.skipIf(!hasTestDb)('migration 0012_deterministic_ids (real Postgres)', () => {
	const name = `mira_test_${randomUUID().replace(/-/g, '')}`;
	let admin: postgres.Sql;
	let client: postgres.Sql;
	let db: AppDb;
	let oldFolder: string;
	const userId = 'u-importer';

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
		useTestDb(undefined);
		rmSync(oldFolder, { recursive: true, force: true });
		await client?.end({ timeout: 5 });
		await admin?.unsafe(`drop database if exists ${name} with (force)`);
		await admin?.end({ timeout: 5 });
	});

	const count = async (table: string, where = 'true') =>
		(await client.unsafe(`select count(*)::int as n from "${table}" where ${where}`))[0]
			.n as number;

	it('empties the BrAPI tables, queues a rebuild, and the rebuilt rows have deterministic ids', async () => {
		// --- A database as 0011 left it: ARC 1 loaded with random ids; ARC 2 being re-imported by a
		// worker of the previous version (whose Load would set random ids again).
		const crate = JSON.stringify(roCrate(arcSpec()));
		const oldTrialId = '00000000-0000-4000-8000-000000000001';
		await client.unsafe(`
			insert into "user" (id, name, email) values ('${userId}', 'Importer', 'importer@example.org');
			insert into ro_crate_staging (arc_id, path, raw_ro_crate, extract_status, extracted_by,
				transform_status, transformed_by, load_status, loaded_by) values
				(1, 'Group/One', '${crate}', 'success', '${userId}', 'success', '${userId}', 'success', '${userId}'),
				(2, 'Group/Two', '${crate}', 'success', '${userId}', 'success', '${userId}', 'success', '${userId}');
			insert into trial (id, arc_id, source_id, name) values ('${oldTrialId}', 1, 'INV1', 'One');
			insert into study (id, arc_id, source_id, name, trial_id) values
				('00000000-0000-4000-8000-0000000000b1', 1, 'S1', 'S1', '${oldTrialId}');
			insert into etl_job (arc_id, kind, requested_by, state, attempts, locked_by, lease_expires_at)
				values (2, 'full', '${userId}', 'running', 1, 'old-worker', now() + interval '5 minutes');
		`);

		await migrate(db, { migrationsFolder: 'drizzle' });

		for (const table of BRAPI_TABLES) {
			const [{ n }] = await db.execute<{ n: number }>(sql`select count(*)::int as n from ${table}`);
			expect(n, getTableName(table)).toBe(0);
		}
		const jobs =
			await client`select arc_id, kind, state, error from etl_job order by arc_id, state`;
		expect(jobs.map(({ arc_id, kind, state }) => [arc_id, kind, state])).toEqual([
			[1, 'transform', 'queued'],
			[2, 'transform', 'queued'],
			[2, 'full', 'failed']
		]);
		expect(jobs.find((j) => j.state === 'failed')!.error).toMatch(/migration 0012/);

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
		expect(await count('etl_job', `state = 'failed'`)).toBe(1);

		expect(ARC_SCOPED).toContain('observation');
		let checked = 0;
		for (const table of ARC_SCOPED) {
			const rows = await client.unsafe<{ id: string; arc_id: number; source_id: string }[]>(
				`select id::text as id, arc_id, source_id from "${table}"`
			);
			for (const row of rows) {
				expect(row.id, `${table} ${row.source_id}`).toBe(brapiId(row.arc_id, table, row.source_id));
				checked++;
			}
		}
		expect(await count('trial')).toBe(2);
		expect(await count('trial', `id = '${oldTrialId}'`)).toBe(0);
		expect(checked).toBeGreaterThan(10);
	});
});

placeholderWithoutDb('migration 0012_deterministic_ids (real Postgres)');
