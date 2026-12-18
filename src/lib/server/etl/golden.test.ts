import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { transformRoCrate } from './transform';
import { loadEntities } from './load';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import {
	ENTITY_TABLES,
	resetData,
	rowIds,
	stageArc,
	tableCounts
} from '$lib/server/test-support/seed';

// A real ARC (the IPK Phenosphere maize benchmark, 4380 graph nodes), kept as one golden fixture next
// to the generated ones. The e-mail addresses and ORCIDs of the two registered contacts were replaced
// by placeholders; names, the publication and the data are as published. The raw file is
// fixtures/phenosphere-ro-crate.json.
const FIXTURE = new URL('../test-support/fixtures/phenosphere-ro-crate.json', import.meta.url);
const raw = readFileSync(FIXTURE, 'utf8');
const crate = () => JSON.parse(raw) as Record<string, unknown>;

// The phenotyping2016 assay's data file, byte for byte as published with the paper (its SHA-256 is
// the one the RO-Crate states). The other six assays' files are not in the repository, so they are
// reported as not downloaded.
const DATA_2016 = 'assays/phenotyping2016/dataset/41467_2023_41332_MOESM7_ESM.txt';
const dataFiles = () => [
	{
		path: DATA_2016,
		content: readFileSync(
			new URL('../test-support/fixtures/phenosphere-phenotyping2016.txt', import.meta.url)
		),
		error: null
	}
];

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);

const ARC_ID = 11;

describe('golden fixture: a real RO-Crate', () => {
	beforeAll(() => {
		// Transform makes no outbound calls; anything that tries gets nothing.
		vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
	});
	afterAll(() => vi.unstubAllGlobals());

	it('carries no real contact details', () => {
		expect(raw).not.toMatch(/ipk-gatersleben\.de/);
		expect(raw).toMatch(/0000-0000-0000-000[12]/);
	});

	describe('Transform', () => {
		// Parsing the crate takes seconds, so the tests below share one run.
		let r: Awaited<ReturnType<typeof transformRoCrate>>;
		beforeAll(async () => {
			r = await transformRoCrate(crate(), ARC_ID, dataFiles());
		}, 60_000);

		it('maps the investigation to one trial', async () => {
			expect(r.trials).toHaveLength(1);
			expect(r.trials[0]).toMatchObject({
				arcId: ARC_ID,
				sourceId: 'phenosphere-benchmark',
				name: 'Phenosphere Maize Benchmark Experiment'
			});
			expect(r.trials[0].publications?.[0]).toMatchObject({
				publicationPUI: '10.1038/s41467-023-41332-4'
			});
		});

		it('maps the seven studies, each with its dates, location and both contacts', async () => {
			expect(r.studies.map((s) => s.sourceId).sort()).toEqual([
				'field2016',
				'field2017',
				'field2018',
				'field2019',
				'glasshouse',
				'phenosphere2016Sim',
				'phenosphereAvg'
			]);
			const field2016 = r.studies.find((s) => s.sourceId === 'field2016')!;
			expect([field2016.startDate, field2016.endDate]).toEqual(['2016-04-27', '2016-09-13']);
			// the assay that takes the studies' samples is a phenotyping assay; field2017 has no samples
			expect(Object.fromEntries(r.studies.map((s) => [s.sourceId, s.studyType ?? null]))).toEqual({
				field2016: 'plant phenotyping protocol',
				field2017: null,
				field2018: 'plant phenotyping protocol',
				field2019: 'plant phenotyping protocol',
				glasshouse: 'plant phenotyping protocol',
				phenosphere2016Sim: 'plant phenotyping protocol',
				phenosphereAvg: 'plant phenotyping protocol'
			});
			// seven study locations, three distinct sites: one row per site within the ARC
			expect(r.locations).toHaveLength(3);
			expect(r.studyLocations).toHaveLength(7);
			expect(r.studyContacts).toHaveLength(14);
		});

		it('keeps the registered contacts, with the anonymised identifiers', async () => {
			expect(r.contacts).toHaveLength(3); // the two registered contacts plus a study-only contact
			const registered = r.contacts.filter((c) => r.trialContacts.includes(c.sourceId!));
			expect(registered.map((c) => [c.email, c.orcid]).sort()).toEqual([
				['person.one@example.org', '0000-0000-0000-0001'],
				['person.two@example.org', '0000-0000-0000-0002']
			]);
		});

		it('maps 11 maize accessions and ties every observation unit to its study and germplasm', async () => {
			expect(r.germplasm).toHaveLength(11);
			expect(r.germplasm.every((g) => g.genus === 'Zea' && g.species === 'Zea mays')).toBe(true);
			// The PUI is the genebank DOI where the ARC states one, else null (nothing is invented).
			expect(
				Object.fromEntries(r.germplasm.map((g) => [g.germplasmName, g.germplasmPui ?? null]))
			).toEqual({
				'ZEA 851': 'https://doi.org/10.25642/IPK/GBIS/70928',
				'ZEA 132': 'https://doi.org/10.25642/IPK/GBIS/33630',
				'ZEA 399': 'https://doi.org/10.25642/IPK/GBIS/70927',
				'ZEA 3660': 'https://doi.org/10.25642/IPK/GBIS/234225',
				'ZEA 324': 'https://doi.org/10.25642/IPK/GBIS/33799',
				'ZEA 332': 'https://doi.org/10.25642/IPK/GBIS/33807',
				B73: null,
				P148: null,
				S052: null,
				PHT77: null,
				N22: null
			});
			expect(r.observationUnits).toHaveLength(1035);
			expect(r.studyObservationUnits).toHaveLength(1035);
			expect(r.observationUnitGermplasm).toHaveLength(1035);
			expect(new Set(r.observationUnits.map((u) => u.sourceId)).size).toBe(1035);
		});

		it('reads the four variables of the datamap, named as in the data file', async () => {
			const variables = r.observationVariables.map((v) => [
				v.observationVariableName,
				r.traits.find((t) => t.sourceId === v.traitSourceId)?.traitPui,
				r.scales.find((s) => s.sourceId === v.scaleSourceId)?.dataType
			]);
			expect(variables).toEqual([
				['Plant_Height', 'https://bioregistry.io/TO:0000207', 'Numerical'],
				['Tassel', undefined, 'Nominal'],
				['V_Stage', undefined, 'Numerical'],
				// The term only the two phenosphere datamaps give is used, and reported.
				['Growth.Stage', 'https://bioregistry.io/TO:0000241', 'Numerical']
			]);
			expect(r.report.warnings).toEqual([
				// The ARC gives the field site different coordinates in different studies; one row per site.
				'Location "IPK field site|Leibniz IPK Gatersleben" appears more than once with different coordinates; the last occurrence was imported.',
				'"leaf number" has the term TO:0000241 in 2 of 7 datamap columns; the others have none. Imported as one variable with that term.'
			]);
		});

		it('places every row of the 2016 file on its sample, though the file leaves out the year', async () => {
			const report = r.report.dataFiles.find((f) => f.path === DATA_2016)!;
			expect(report).toMatchObject({
				rows: 3410,
				matchedBy: { rowSelector: 0, sampleName: 0, sampleNameWithoutToken: 3410 },
				droppedToken: '2016',
				skippedRows: [],
				// 3410 plant heights + 1442 tassels + 3404 + 3404 leaf stages; NA is no observation
				observations: 11660,
				warnings: ['110 values skipped, Tassel: not one of the scale categories (e.g. "0")']
			});
			expect(r.report.dataFiles.filter((f) => f.error)).toHaveLength(6);
			expect(new Set(r.observations.map((o) => o.observationUnitSourceId)).size).toBe(110);
			expect(r.studyObservationVariables.map((l) => l.studySourceId)).toEqual(
				Array(4).fill('field2016')
			);
		});

		it('keeps the values as published (hand-checked rows)', async () => {
			const value = (sample: string, date: string, name: string) =>
				r.observations.find(
					(o) =>
						o.observationUnitSourceId === sample &&
						o.observationTimestamp?.toISOString().startsWith(date) &&
						o.observationVariableSourceId ===
							r.observationVariables.find((v) => v.observationVariableName === name)?.sourceId
				)?.value;
			// last row: 13.09.16  ZEA 3660  5  1  171  Tassel  20  20  ZEA 3660-1-5
			expect(value('ZEA 3660-2016-1-5', '2016-09-13', 'Plant_Height')).toBe('171');
			expect(value('ZEA 3660-2016-1-5', '2016-09-13', 'Tassel')).toBe('tassel');
			expect(value('ZEA 3660-2016-1-5', '2016-09-13', 'V_Stage')).toBe('20');
			// 17.05.16  S052  4  1  11,5  NA  3  5,5  S052-1-4
			expect(value('S052-2016-1-4', '2016-05-17', 'Plant_Height')).toBe('11.5');
			expect(value('S052-2016-1-4', '2016-05-17', 'Growth.Stage')).toBe('5.5');
			expect(value('S052-2016-1-4', '2016-05-17', 'Tassel')).toBeUndefined();
		});

		it(
			'is deterministic: transforming twice gives the same entities',
			{ timeout: 60_000 },
			async () => {
				const strip = (r: Awaited<ReturnType<typeof transformRoCrate>>) =>
					JSON.stringify({
						trials: r.trials,
						studies: r.studies,
						contacts: r.contacts,
						germplasm: r.germplasm,
						units: r.observationUnits,
						variables: r.observationVariables,
						observations: r.observations
					});
				expect(strip(await transformRoCrate(crate(), ARC_ID, dataFiles()))).toBe(
					strip(await transformRoCrate(crate(), ARC_ID, dataFiles()))
				);
			}
		);
	});

	describe.skipIf(!hasTestDb)('Load (real Postgres, DML-only role)', { timeout: 120_000 }, () => {
		let t: DmlTestDb;
		beforeAll(async () => {
			t = await createDmlTestDb();
			useTestDb(t.db);
		});
		afterAll(async () => {
			useTestDb(undefined);
			await t?.drop();
		});
		beforeEach(async () => {
			await resetData(t.db);
		});

		const importIt = async (
			mutate?: (c: Record<string, unknown>) => void,
			files: ReturnType<typeof dataFiles> = dataFiles()
		) => {
			await stageArc(t.db, ARC_ID, 'group/phenosphere', t.userId);
			const c = crate();
			mutate?.(c);
			await loadEntities(await transformRoCrate(c, ARC_ID, files), ARC_ID);
		};

		it('writes the whole ARC', async () => {
			await importIt();
			const c = await tableCounts(t.db);
			expect({
				trial: c.trial,
				study: c.study,
				contact: c.contact,
				trial_contact: c.trial_contact,
				study_contact: c.study_contact,
				location: c.location,
				germplasm: c.germplasm,
				observation_unit: c.observation_unit,
				observation_variable: c.observation_variable,
				trait: c.trait,
				method: c.method,
				scale: c.scale,
				study_observation_variable: c.study_observation_variable,
				observation: c.observation
			}).toEqual({
				trial: 1,
				study: 7,
				contact: 3, // the two registered contacts plus a study-only contact
				trial_contact: 2,
				study_contact: 14,
				location: 3, // seven study locations, three distinct sites
				germplasm: 11,
				observation_unit: 1035,
				observation_variable: 4,
				trait: 4,
				method: 1,
				scale: 4,
				study_observation_variable: 4,
				observation: 11660
			});
		});

		it('re-importing the same ARC leaves every count and row id unchanged', async () => {
			await importIt();
			const counts = await tableCounts(t.db);
			const ids = await rowIds(t.db, ENTITY_TABLES);
			await importIt();
			expect(await tableCounts(t.db)).toEqual(counts);
			expect(await rowIds(t.db, ENTITY_TABLES)).toEqual(ids);
		});

		it('prunes the observations and variables of a data file that is gone', async () => {
			await importIt();
			await importIt(undefined, []);
			const c = await tableCounts(t.db);
			expect([c.observation, c.observation_variable, c.trait, c.scale, c.method]).toEqual([
				0, 0, 0, 0, 0
			]);
			expect([c.study_observation_variable, c.observation_unit]).toEqual([0, 1035]);
		});

		it('prunes a study, and its observation units, that was removed from the ARC', async () => {
			await importIt();
			const before = await tableCounts(t.db);
			await importIt((c) => {
				const graph = c['@graph'] as Record<string, unknown>[];
				const gone = 'studies/field2019/';
				const withoutRef = (v: unknown) =>
					Array.isArray(v) ? v.filter((x) => (x as { '@id'?: string })?.['@id'] !== gone) : v;
				c['@graph'] = graph
					.filter((n) => n['@id'] !== gone)
					.map((n) => (n['hasPart'] ? { ...n, hasPart: withoutRef(n['hasPart']) } : n));
			});
			const after = await tableCounts(t.db);
			expect(after.study).toBe(before.study - 1);
			expect(after.contact).toBe(before.contact);
			expect(after.germplasm).toBe(before.germplasm);
		});
	});
});

placeholderWithoutDb('Golden fixture: Load (real Postgres, DML-only role)');
