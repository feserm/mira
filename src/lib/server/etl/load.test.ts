import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
	contact,
	germplasm,
	location,
	observation,
	observationUnit,
	program,
	study,
	trial
} from '$lib/server/db/schema';
import {
	arcSpec,
	GREENHOUSE_COMMENTS,
	ORCID_ONLY,
	POE,
	QUILL,
	ROE,
	roCrate,
	type ArcSpec
} from '$lib/server/test-support/arc-fixtures';
import { PLANT_HEIGHT_COLUMN, DATE_COLUMN } from '$lib/server/test-support/datamap-fixtures';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type AppDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import {
	ENTITY_TABLES,
	importArc,
	resetData,
	rowIds,
	stageArc,
	tableCounts,
	type GroupSpec
} from '$lib/server/test-support/seed';
import { waitFor } from '$lib/server/test-support/wait';
import { brapiId } from '$lib/server/brapi/ids';
import { loadEntities } from './load';
import { lockArc } from './queue';
import { transformRoCrate, type TransformResult } from './transform';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);

const emptyResult = (over: Partial<TransformResult> = {}): TransformResult => ({
	trials: [],
	studies: [],
	contacts: [],
	trialContacts: [],
	studyContacts: [],
	locations: [],
	studyLocations: [],
	germplasm: [],
	observationUnits: [],
	studyObservationUnits: [],
	observationUnitGermplasm: [],
	traits: [],
	methods: [],
	scales: [],
	observationVariables: [],
	studyObservationVariables: [],
	observations: [],
	images: [],
	events: [],
	report: { variables: 0, observations: 0, dataFiles: [], warnings: [] },
	...over
});

// Real Postgres, as the DML-only app role. Set TEST_DATABASE_URL to run (docs/testing.md).
describe.skipIf(!hasTestDb)('Load (real Postgres, DML-only role)', () => {
	let t: DmlTestDb;

	beforeAll(async () => {
		// Transform makes no outbound calls; anything that tries gets nothing.
		vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
		t = await createDmlTestDb();
		useTestDb(t.db);
	});
	afterAll(async () => {
		vi.unstubAllGlobals();
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(async () => {
		await resetData(t.db);
	});

	const count = async (table: string) => (await tableCounts(t.db))[table];
	const GROUP = { path: 'plants/group', name: 'Group' };
	/** `group: null` imports the ARC as if Extract had recorded no GitLab group. */
	const importFixture = (arcId: number, spec?: ArcSpec, group: GroupSpec | null = GROUP) =>
		importArc(t.db, {
			arcId,
			path: `group/arc-${arcId}`,
			spec,
			userId: t.userId,
			group: group ?? undefined
		});

	describe('what one import writes', () => {
		it('writes the fixture ARC into the entity tables and links them', async () => {
			await importFixture(1);
			const counts = await tableCounts(t.db);
			expect(counts).toMatchObject({
				trial: 1,
				study: 2,
				contact: 4, // Rich, Pat, Quinn, Ona: Rich and Pat appear twice in the ARC but once here
				trial_contact: 3,
				study_contact: 3,
				location: 1,
				germplasm: 2,
				observation_unit: 2
			});

			const [s1] = await t.db.select().from(study).where(eq(study.sourceId, 'S1'));
			const [s2] = await t.db.select().from(study).where(eq(study.sourceId, 'S2'));
			const [site] = await t.db.select().from(location);
			expect(s1.locationId).toBe(site.id);
			expect(s2.locationId).toBeNull();

			const units = await t.db.select().from(observationUnit);
			const [seedA] = await t.db
				.select()
				.from(germplasm)
				.where(sql`${germplasm.germplasmName} = 'Seed-A'`);
			const plot1 = units.find((u) => u.sourceId === 'Plot-1')!;
			const [theTrial] = await t.db.select().from(trial);
			expect(plot1).toMatchObject({
				studyId: s1.id,
				germplasmId: seedA.id,
				locationId: site.id,
				trialId: theTrial.id,
				arcId: 1
			});
			expect(s1.trialId).toBe(theTrial.id);
		});

		it('refuses studies without exactly one trial, and writes nothing', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			const orphan = emptyResult({
				studies: [{ arcId: 1, sourceId: 'S1', name: 'S1' }]
			});
			await expect(loadEntities(orphan, 1)).rejects.toThrow(/exactly one trial/);
			expect(await count('study')).toBe(0);
		});
	});

	describe('program', () => {
		const programs = () => t.db.select().from(program).orderBy(program.arcId);
		const trialOf = async (arcId: number) =>
			(await t.db.select().from(trial).where(eq(trial.arcId, arcId)))[0];

		it("makes the ARC's GitLab group its program, and points the trial at it", async () => {
			await importFixture(1);
			const [row, ...rest] = await programs();
			expect(rest).toEqual([]);
			expect(row).toMatchObject({ arcId: 1, sourceId: 'plants/group', name: 'Group' });
			expect((await trialOf(1)).programId).toBe(row.id);
		});

		it('gives two ARCs of the same group a program each', async () => {
			await importFixture(1);
			await importFixture(2, arcSpec({ identifier: 'INV2' }));
			const rows = await programs();
			expect(rows.map((r) => [r.arcId, r.name])).toEqual([
				[1, 'Group'],
				[2, 'Group']
			]);
			expect(rows[0].id).not.toBe(rows[1].id);
		});

		it('follows the project into another group, and drops the program when no group is known', async () => {
			await importFixture(1);
			await importFixture(1, undefined, { path: 'plants/other', name: 'Other' });
			const [moved, ...rest] = await programs();
			expect(rest).toEqual([]);
			expect(moved).toMatchObject({ sourceId: 'plants/other', name: 'Other' });
			expect((await trialOf(1)).programId).toBe(moved.id);

			await importFixture(1, undefined, null);
			expect(await programs()).toEqual([]);
			expect((await trialOf(1)).programId).toBeNull();
		});
	});

	describe('idempotency', () => {
		it('importing the same ARC twice leaves every table unchanged, with the same row ids', async () => {
			await importFixture(1);
			const countsAfterFirst = await tableCounts(t.db);
			const idsAfterFirst = await rowIds(t.db, ENTITY_TABLES);
			// guard against a vacuous test: something was actually written
			expect(countsAfterFirst.study).toBeGreaterThan(0);
			expect(idsAfterFirst.contact.length).toBeGreaterThan(0);

			await importFixture(1);

			expect(await tableCounts(t.db)).toEqual(countsAfterFirst);
			expect(await rowIds(t.db, ENTITY_TABLES)).toEqual(idsAfterFirst);
		});

		it('importing ten times in a row is still the same data', async () => {
			await importFixture(1);
			const counts = await tableCounts(t.db);
			for (let i = 0; i < 9; i++) await importFixture(1);
			expect(await tableCounts(t.db)).toEqual(counts);
		});

		it('updates changed fields in place instead of adding rows', async () => {
			await importFixture(1);
			const countsBefore = await tableCounts(t.db);
			const idsBefore = await rowIds(t.db, ENTITY_TABLES);

			const changed = arcSpec({ title: 'Drought trial (revised)' });
			changed.studies[0] = {
				...changed.studies[0],
				title: 'Greenhouse run (revised)',
				comments: { ...GREENHOUSE_COMMENTS, 'End date of study': '2024-06-15' },
				materials: [
					{ source: 'Seed-A', genus: 'Zea', species: 'mexicana', sample: 'Plot-1' },
					{ source: 'Seed-B', genus: 'Hordeum', species: 'vulgare', sample: 'Plot-2' }
				]
			};
			// same ORCID, new e-mail: the same person, so the same contact row. Rich appears twice in the
			// ARC (investigation and S1), and the last occurrence wins, so both carry the new e-mail.
			const richNow = { ...ROE, email: 'rich.roe@new.example.org' };
			changed.contacts = [richNow, POE, QUILL];
			changed.studies[0].contacts = [richNow, ORCID_ONLY];
			await importFixture(1, changed);

			expect(await tableCounts(t.db)).toEqual(countsBefore);
			expect(await rowIds(t.db, ENTITY_TABLES)).toEqual(idsBefore);

			const [theTrial] = await t.db.select().from(trial);
			const [s1] = await t.db.select().from(study).where(eq(study.sourceId, 'S1'));
			const [seedA] = await t.db
				.select()
				.from(germplasm)
				.where(sql`${germplasm.germplasmName} = 'Seed-A'`);
			const [rich] = await t.db.select().from(contact).where(eq(contact.orcid, ROE.orcid!));
			expect(theTrial.name).toBe('Drought trial (revised)');
			expect(s1).toMatchObject({ name: 'Greenhouse run (revised)', endDate: '2024-06-15' });
			expect(seedA.species).toBe('mexicana');
			expect(rich.email).toBe('rich.roe@new.example.org');
		});

		// The ARC is the source of truth: Load prunes what the ARC no longer contains.
		it('removes a study that was deleted from the ARC on re-import', async () => {
			await importFixture(1);
			const withoutS2 = arcSpec();
			withoutS2.studies = withoutS2.studies.filter((s) => s.identifier !== 'S2');
			await importFixture(1, withoutS2);
			expect(await count('study')).toBe(1);
		});

		it('prunes the removed study and contact links, and only in its own ARC', async () => {
			await importFixture(1);
			await importFixture(2, arcSpec({ identifier: 'INV2', title: 'Second trial' }));
			const before = await tableCounts(t.db);

			const withoutS2 = arcSpec();
			withoutS2.studies = withoutS2.studies.filter((s) => s.identifier !== 'S2');
			withoutS2.contacts = withoutS2.contacts.filter((c) => c.email !== POE.email);
			await importFixture(1, withoutS2);
			const after = await tableCounts(t.db);

			expect(after.study).toBe(before.study - 1);
			expect(after.trial_contact).toBe(before.trial_contact - 1);
			// Pat was on the investigation and on S2 only, so ARC 1 no longer names Pat at all
			expect(after.contact).toBe(before.contact - 1);
			expect(after.trial).toBe(before.trial);
			const [{ n }] = await t.db.execute<{ n: number }>(
				sql`select count(*)::int as n from study where arc_id = 2`
			);
			expect(n).toBe(2);
		});

		it('is a no-op for an unchanged re-import (nothing pruned)', async () => {
			await importFixture(1);
			const before = await tableCounts(t.db);
			await importFixture(1);
			expect(await tableCounts(t.db)).toEqual(before);
		});
	});

	// docs/adr/0005-faithful-arc-view.md: every row belongs to one ARC, and loading one ARC never
	// changes what another serves.
	describe('per ARC', () => {
		it('gives every ARC its own contacts, locations and germplasm, even when they are identical', async () => {
			await importFixture(1);
			await importFixture(2, arcSpec({ identifier: 'INV2', title: 'Second trial' }));

			const counts = await tableCounts(t.db);
			expect(counts).toMatchObject({
				trial: 2,
				study: 4,
				contact: 8,
				location: 2,
				germplasm: 4,
				observation_unit: 4,
				trial_contact: 6
			});
			// every link and reference stays inside its own ARC
			const [{ n }] = await t.db.execute<{ n: number }>(sql`
				select count(*)::int as n from trial_contact tc
				join trial on trial.id = tc.trial_id join contact on contact.id = tc.contact_id
				where trial.arc_id <> contact.arc_id`);
			expect(n).toBe(0);
			const [{ m }] = await t.db.execute<{ m: number }>(sql`
				select count(*)::int as m from observation_unit ou
				left join germplasm g on g.id = ou.germplasm_id left join location l on l.id = ou.location_id
				where g.arc_id <> ou.arc_id or l.arc_id <> ou.arc_id`);
			expect(m).toBe(0);
		});

		// MIRA invents no PUI: with none in the ARC it is null.
		it('stores a null PUI and crop name when the ARC states none', async () => {
			await importFixture(1);
			const rows = await t.db
				.select({ pui: germplasm.germplasmPui, crop: germplasm.commonCropName })
				.from(germplasm);
			expect(rows).toEqual(Array(2).fill({ pui: null, crop: null }));
		});

		// The same accession (same PUI), person (same ORCID) and site (same name and institute) in two
		// ARCs, described differently: each ARC keeps what it says, and re-importing one leaves the
		// other's rows exactly as they were.
		it('keeps passport data, contact and site per ARC, and a re-import of one leaves the other byte-identical', async () => {
			const PUI = 'https://doi.org/10.25642/IPK/GBIS/70928';
			const spec = (
				identifier: string,
				species: string,
				email: string,
				country: string
			): ArcSpec => {
				const s = arcSpec({ identifier, contacts: [{ ...ROE, email }] });
				s.studies = [
					{
						...s.studies[0],
						contacts: [],
						comments: { ...GREENHOUSE_COMMENTS, 'Geographic location (country)': country },
						materials: [
							{ source: 'Seed-A', genus: 'Zea', species, sample: 'Plot-1', externalId: PUI }
						]
					}
				];
				return s;
			};
			await importFixture(1, spec('INV1', 'mays', 'rich@one.example.org', 'Germany'));
			await importFixture(2, spec('INV2', 'mexicana', 'rich@two.example.org', 'Austria'));

			const arcRows = async (arcId: number) => ({
				germplasm: await t.db.select().from(germplasm).where(eq(germplasm.arcId, arcId)),
				contact: await t.db.select().from(contact).where(eq(contact.arcId, arcId)),
				location: await t.db.select().from(location).where(eq(location.arcId, arcId))
			});
			const one = await arcRows(1);
			const two = await arcRows(2);
			expect(one.germplasm.map((g) => [g.germplasmPui, g.species])).toEqual([[PUI, 'mays']]);
			expect(two.germplasm.map((g) => [g.germplasmPui, g.species])).toEqual([[PUI, 'mexicana']]);
			expect(one.contact.map((c) => [c.orcid, c.email])).toEqual([
				[ROE.orcid, 'rich@one.example.org']
			]);
			expect(two.contact.map((c) => [c.orcid, c.email])).toEqual([
				[ROE.orcid, 'rich@two.example.org']
			]);
			expect(one.location.map((l) => [l.name, l.countryName])).toEqual([['Site X', 'Germany']]);
			expect(two.location.map((l) => [l.name, l.countryName])).toEqual([['Site X', 'Austria']]);

			// ARC 2's maintainer updates the passport data, the contact and the site
			await importFixture(2, spec('INV2', 'diploperennis', 'rich@three.example.org', 'Italy'));
			expect(await arcRows(1)).toEqual(one); // every column, timestamps included
			const twoAgain = await arcRows(2);
			expect(twoAgain.germplasm[0]).toMatchObject({
				id: two.germplasm[0].id,
				species: 'diploperennis'
			});
			expect(twoAgain.contact[0]).toMatchObject({
				id: two.contact[0].id,
				email: 'rich@three.example.org'
			});
			expect(twoAgain.location[0]).toMatchObject({ id: two.location[0].id, countryName: 'Italy' });
		});

		it('keeps arc-scoped rows of one ARC intact when another ARC is re-imported', async () => {
			await importFixture(1);
			await importFixture(2, arcSpec({ identifier: 'INV2' }));
			const arcOne = await t.db.select().from(study).where(eq(study.arcId, 1));
			await importFixture(2, arcSpec({ identifier: 'INV2', title: 'Renamed' }));
			expect(await t.db.select().from(study).where(eq(study.arcId, 1))).toEqual(arcOne);
		});

		it('prunes a germplasm, contact and location the ARC no longer names, and only in that ARC', async () => {
			await importFixture(1);
			await importFixture(2, arcSpec({ identifier: 'INV2' }));
			const before = await tableCounts(t.db);

			const smaller = arcSpec();
			smaller.contacts = smaller.contacts.filter((c) => c !== QUILL);
			smaller.studies[0] = {
				...smaller.studies[0],
				comments: { 'Start date of study': '2024-03-01' }, // no site fields: no location
				materials: smaller.studies[0].materials!.filter((m) => m.source === 'Seed-A')
			};
			await importFixture(1, smaller);

			const after = await tableCounts(t.db);
			expect(after.germplasm).toBe(before.germplasm - 1);
			expect(after.contact).toBe(before.contact - 1);
			expect(after.location).toBe(before.location - 1);
			const names = async (arcId: number) => ({
				germplasm: (
					await t.db
						.select({ n: germplasm.germplasmName })
						.from(germplasm)
						.where(eq(germplasm.arcId, arcId))
				)
					.map((r) => r.n)
					.sort(),
				contact: (
					await t.db.select({ n: contact.name }).from(contact).where(eq(contact.arcId, arcId))
				)
					.map((r) => r.n)
					.sort(),
				location: (
					await t.db.select({ n: location.name }).from(location).where(eq(location.arcId, arcId))
				).map((r) => r.n)
			});
			expect(await names(1)).toEqual({
				germplasm: ['Seed-A'],
				contact: ['Ona Orc', 'Pat Poe', 'Rich Roe'],
				location: []
			});
			expect((await names(2)).germplasm).toEqual(['Seed-A', 'Seed-B']);
			expect((await names(2)).location).toEqual(['Site X']);
		});
	});

	describe('contact links', () => {
		const RICH = `orcid:${ROE.orcid}`;

		it('links a contact to the trial and to its studies exactly once, however often it repeats', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			await loadEntities(
				emptyResult({
					trials: [{ arcId: 1, sourceId: 'T1', name: 'T' }],
					studies: [
						{ arcId: 1, sourceId: 'S1', name: 'S1' },
						{ arcId: 1, sourceId: 'S2', name: 'S2' }
					],
					contacts: [{ arcId: 1, sourceId: RICH, name: 'Rich Roe', orcid: ROE.orcid }],
					trialContacts: [RICH, RICH],
					studyContacts: [
						{ studySourceId: 'S1', contactSourceId: RICH },
						{ studySourceId: 'S1', contactSourceId: RICH },
						{ studySourceId: 'S2', contactSourceId: RICH }
					]
				}),
				1
			);
			expect(await count('contact')).toBe(1);
			expect(await count('trial_contact')).toBe(1);
			expect(await count('study_contact')).toBe(2);
		});

		it('refuses a link to a contact the result does not contain, and writes nothing', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			await expect(
				loadEntities(
					emptyResult({
						trials: [{ arcId: 1, sourceId: 'T1', name: 'T' }],
						trialContacts: ['email:nobody@example.org']
					}),
					1
				)
			).rejects.toThrow(/Contact "email:nobody@example.org" not found/);
			expect(await count('trial')).toBe(0);
		});

		// Gaining an ORCID changes the contact's sourceId (email: -> orcid:): a new row replaces the
		// old one, which is pruned. Within one ARC that is the same person, still listed once.
		it('replaces a contact that gains an ORCID between two imports', async () => {
			await importFixture(1);
			const withOrcid = arcSpec();
			const patNow = { ...POE, orcid: '0000-0004-0000-0001' };
			withOrcid.contacts = [ROE, patNow, QUILL];
			withOrcid.studies[1] = { ...withOrcid.studies[1], contacts: [patNow] };
			await importFixture(1, withOrcid);
			const pats = await t.db.select().from(contact).where(eq(contact.email, POE.email!));
			expect(pats.map((c) => [c.sourceId, c.orcid])).toEqual([
				['orcid:0000-0004-0000-0001', '0000-0004-0000-0001']
			]);
			expect(await count('contact')).toBe(4);
		});
	});

	describe('atomicity', () => {
		// The last thing Load writes is `event` rows; a row without its NOT NULL event_type fails there,
		// after the trial, contacts, locations, studies and observation units were already written.
		const poisoned = async (spec: ArcSpec, arcId = 1) => {
			const result = await transformRoCrate(roCrate(spec), arcId);
			result.events = [{ arcId, sourceId: 'bad-event' } as never];
			return result;
		};

		it('leaves no partial data when the last write of a first import fails', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			const before = await tableCounts(t.db);
			await expect(loadEntities(await poisoned(arcSpec()), 1)).rejects.toThrow(
				/event_type|null value/
			);
			expect(await tableCounts(t.db)).toEqual(before);
		});

		it('leaves the previous import untouched when a re-import fails midway', async () => {
			await importFixture(1);
			const counts = await tableCounts(t.db);
			const ids = await rowIds(t.db, ENTITY_TABLES);
			const namesBefore = (
				await t.db.select({ n: study.name }).from(study).orderBy(study.sourceId)
			).map((s) => s.n);

			const changed = arcSpec({ title: 'Should not appear' });
			changed.studies[0] = { ...changed.studies[0], title: 'Should not appear either' };
			changed.contacts = [
				...changed.contacts,
				{ firstName: 'New', lastName: 'Person', email: 'new@example.org' }
			];
			await expect(loadEntities(await poisoned(changed), 1)).rejects.toThrow();

			expect(await tableCounts(t.db)).toEqual(counts);
			expect(await rowIds(t.db, ENTITY_TABLES)).toEqual(ids);
			expect(
				(await t.db.select({ n: study.name }).from(study).orderBy(study.sourceId)).map((s) => s.n)
			).toEqual(namesBefore);
			const [theTrial] = await t.db.select().from(trial);
			expect(theTrial.name).toBe('Drought trial');
		});

		it('a failed Load does not block the next one', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			await expect(loadEntities(await poisoned(arcSpec()), 1)).rejects.toThrow();
			await loadEntities(await transformRoCrate(roCrate(arcSpec()), 1), 1);
			expect(await count('trial')).toBe(1);
		});
	});

	describe('concurrency', () => {
		const waitingAdvisoryLocks = async () => {
			const [row] = await t.db.execute<{ n: number }>(sql`
				select count(*)::int as n from pg_locks
				where locktype = 'advisory' and not granted
				  and database = (select oid from pg_database where datname = current_database())`);
			return row.n;
		};

		/** Holds the per-ARC Load lock in an open transaction until `release()` is called. */
		async function holdArcLock(arcId: number) {
			let release!: () => void;
			const released = new Promise<void>((r) => (release = r));
			let acquired!: () => void;
			const hasLock = new Promise<void>((r) => (acquired = r));
			const tx = t.db.transaction(async (inner) => {
				await lockArc(inner, arcId);
				acquired();
				await released;
			});
			await hasLock;
			return { release, done: tx };
		}

		it('a Load waits for the per-ARC lock and writes nothing until it is free', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			const result = await transformRoCrate(roCrate(arcSpec()), 1);
			const holder = await holdArcLock(1);
			let settled = false;
			const load = loadEntities(result, 1).finally(() => (settled = true));
			try {
				await waitFor(
					async () => settled || (await waitingAdvisoryLocks()) > 0,
					'Load to queue on the lock'
				);
				expect(settled).toBe(false);
				expect(await count('trial')).toBe(0);
			} finally {
				holder.release();
				await holder.done;
			}
			await load;
			expect(await count('trial')).toBe(1);
		});

		it('different ARCs do not block each other', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			await stageArc(t.db, 2, 'group/arc-2');
			const holder = await holdArcLock(1);
			try {
				await loadEntities(await transformRoCrate(roCrate(arcSpec({ identifier: 'INV2' })), 2), 2);
				expect(await count('trial')).toBe(1);
			} finally {
				holder.release();
				await holder.done;
			}
		});

		it('two simultaneous Loads of one ARC end with one consistent version of the data', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			const version = async (tag: string) => {
				const spec = arcSpec({ title: `trial ${tag}` });
				spec.studies[0] = {
					...spec.studies[0],
					title: `study ${tag}`,
					materials: [{ source: 'Seed-A', genus: 'Zea', species: tag, sample: 'Plot-1' }]
				};
				return transformRoCrate(roCrate(spec), 1);
			};
			const [a, b] = [await version('a'), await version('b')];
			await Promise.all([loadEntities(a, 1), loadEntities(b, 1)]);

			const counts = await tableCounts(t.db);
			expect(counts).toMatchObject({
				trial: 1,
				study: 2,
				contact: 4,
				germplasm: 1,
				observation_unit: 1
			});
			const [theTrial] = await t.db.select().from(trial);
			const [s1] = await t.db
				.select()
				.from(study)
				.where(and(eq(study.arcId, 1), eq(study.sourceId, 'S1')));
			const [seedA] = await t.db
				.select()
				.from(germplasm)
				.where(sql`${germplasm.germplasmName} = 'Seed-A'`);
			const tag = theTrial.name.endsWith('a') ? 'a' : 'b';
			expect([s1.name, seedA.species]).toEqual([`study ${tag}`, tag]);
		});
	});
	// docs/write-back-plan.md W2: a row's DbId is brapiId(arcId, table, sourceId), so it does not depend
	// on which database the ARC was loaded into, and the write path can name it before the import.
	describe('deterministic ids', () => {
		const withObservations = {
			path: 'assays/pheno/dataset/data.txt',
			columns: [DATE_COLUMN, PLANT_HEIGHT_COLUMN],
			rows: [
				['2026-12-17T11:36:12+0100', '10'],
				['2026-12-17', '9']
			],
			samples: [
				{ name: 'Plot-1', rows: '2' },
				{ name: 'Plot-2', rows: '3' }
			]
		};
		const importWithObservations = (arcId: number) =>
			importArc(t.db, {
				arcId,
				path: `group/arc-${arcId}`,
				spec: arcSpec(),
				userId: t.userId,
				datamaps: [withObservations],
				group: GROUP
			});

		/** Every arc-scoped table Load writes (link tables have no arc_id and no source id). */
		const ARC_SCOPED = ENTITY_TABLES.filter(
			(table) => !['trial_contact', 'study_contact', 'study_observation_variable'].includes(table)
		);
		const rowsOf = async (db: AppDb, table: string) =>
			[
				...(await db.execute<{ id: string; arc_id: number; source_id: string }>(
					sql.raw(`select id::text as id, arc_id, source_id from "${table}"`)
				))
			].sort((a, b) => a.id.localeCompare(b.id));

		it('gives every arc-scoped row the id brapiId(arcId, table, sourceId)', async () => {
			await importWithObservations(1);
			for (const table of ARC_SCOPED) {
				const rows = await rowsOf(t.db, table);
				expect(rows.length, table).toBeGreaterThan(0);
				for (const row of rows) {
					expect(row.id, `${table} ${row.source_id}`).toBe(
						brapiId(row.arc_id, table, row.source_id)
					);
				}
			}
		});

		it('gives the same ARC the same ids in two empty databases', async () => {
			await importWithObservations(1);
			const here = Object.fromEntries(
				await Promise.all(ARC_SCOPED.map(async (table) => [table, await rowsOf(t.db, table)]))
			);

			const other = await createDmlTestDb();
			try {
				useTestDb(other.db);
				await importArc(other.db, {
					arcId: 1,
					path: 'group/arc-1',
					spec: arcSpec(),
					userId: other.userId,
					datamaps: [withObservations],
					group: GROUP
				});
				for (const table of ARC_SCOPED) {
					expect(await rowsOf(other.db, table), table).toEqual(here[table]);
				}
			} finally {
				useTestDb(t.db);
				await other.drop();
			}
		});

		it('gives two ARCs with the same source ids different ids', async () => {
			await importWithObservations(1);
			await importWithObservations(2);
			for (const table of ARC_SCOPED) {
				const rows = await rowsOf(t.db, table);
				const sourceIds = (arcId: number) =>
					rows
						.filter((r) => r.arc_id === arcId)
						.map((r) => r.source_id)
						.sort();
				expect(sourceIds(2), table).toEqual(sourceIds(1)); // the same source ids ...
				expect(new Set(rows.map((r) => r.id)).size, table).toBe(rows.length); // ... no shared id
			}
		});

		it('keeps the ids on a re-import, and gives the same ids again after the tables were emptied', async () => {
			await importWithObservations(1);
			const ids = await rowIds(t.db, ARC_SCOPED);
			await importWithObservations(1);
			expect(await rowIds(t.db, ARC_SCOPED)).toEqual(ids);

			await resetData(t.db);
			await importWithObservations(1);
			expect(await rowIds(t.db, ARC_SCOPED)).toEqual(ids);
		});

		it('refuses a row without a source id, and writes nothing', async () => {
			await stageArc(t.db, 1, 'group/arc-1');
			await expect(
				loadEntities(emptyResult({ trials: [{ arcId: 1, sourceId: null, name: 'T' }] }), 1)
			).rejects.toThrow(/trial row of ARC 1 has no sourceId/);
			expect(await count('trial')).toBe(0);
		});
	});

	describe('observations: time of day and collector', () => {
		const spec = arcSpec({
			studies: [
				{
					identifier: 'S1',
					title: 'Field',
					materials: ['P-1', 'P-2'].map((sample) => ({
						source: 'Seed-A',
						genus: 'Zea',
						species: 'mays',
						sample
					}))
				}
			]
		});
		const datamap = {
			path: 'assays/pheno/dataset/data.txt',
			columns: [DATE_COLUMN, PLANT_HEIGHT_COLUMN],
			// Two sessions of P-1 on one day (rows 2 and 3, as appended write-backs would be), and an older
			// row of P-2 with a date only, linked to the whole file.
			rows: [
				['2026-12-17T11:36:12+0100', '10'],
				['2026-12-17T13:01:10+0100', '12'],
				['2026-12-17', '9']
			],
			samples: [
				{ name: 'P-1', rows: '2', collector: 'Ada Field' },
				{ name: 'P-1', rows: '3', collector: 'Ben Plot' },
				{ name: 'P-2', rows: '4' }
			]
		};
		const stored = async () =>
			(await t.db.select().from(observation).where(eq(observation.arcId, 1))).map((o) => ({
				value: o.value,
				collector: o.collector,
				at: o.observationTimestamp?.toISOString()
			}));

		it('stores the instant, to the second, and the collector, and a re-import changes nothing', async () => {
			await importArc(t.db, { arcId: 1, path: 'group/arc-1', spec, datamaps: [datamap] });
			const first = await stored();
			expect(first).toEqual(
				expect.arrayContaining([
					{ value: '10', collector: 'Ada Field', at: '2026-12-17T10:36:12.000Z' },
					{ value: '12', collector: 'Ben Plot', at: '2026-12-17T12:01:10.000Z' },
					{ value: '9', collector: null, at: '2026-12-17T00:00:00.000Z' }
				])
			);
			expect(first).toHaveLength(3);
			const ids = await rowIds(t.db, ['observation']);

			await importArc(t.db, { arcId: 1, path: 'group/arc-1', spec, datamaps: [datamap] });
			expect(await stored()).toHaveLength(3);
			expect(await rowIds(t.db, ['observation'])).toEqual(ids);
		});
	});
});

placeholderWithoutDb('Load (real Postgres, DML-only role)');
