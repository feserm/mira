/** Endpoint-specific behaviour: fields, filters, sorting and the BrAPI shapes. Cross-cutting rules
 *  (auth, [repo], envelope, pagination, ARC isolation) are in contract.test.ts. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { contact, germplasm, location, observationUnit, study } from '$lib/server/db/schema';
import {
	ARC_IDS,
	GENEBANK_PUI,
	REPOS,
	seedBrapiFixture
} from '$lib/server/test-support/brapi-fixture';
import { callBrapi, type BrapiHandler } from '$lib/server/test-support/brapi-event';
import { useTestDb } from '$lib/server/test-support/db-mock';
import { envModule } from '$lib/server/test-support/env-mock';
import { stubGitlab } from '$lib/server/test-support/gitlab-stub';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { GET as germplasmGET } from './germplasm/+server';
import { GET as locationsGET } from './locations/+server';
import { GET as observationUnitsGET } from './observationunits/+server';
import { GET as observationsGET } from './observations/+server';
import { GET as variablesGET } from './variables/+server';
import { GET as programsGET } from './programs/+server';
import { GET as serverinfoGET } from './serverinfo/+server';
import { GET as studiesGET } from './studies/+server';
import { GET as studyTypesGET } from './studytypes/+server';
import { GET as trialsGET } from './trials/+server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const ROE_ORCID = '0000-0001-2345-6789';

describe.skipIf(!hasTestDb)('BrAPI handlers: endpoints (real Postgres, DML-only role)', () => {
	let t: DmlTestDb;
	beforeAll(async () => {
		stubGitlab({ unknownProjects: 'public' }); // every ARC is public: these suites are not about access
		t = await createDmlTestDb();
		useTestDb(t.db);
		await seedBrapiFixture(t);
	});
	afterAll(async () => {
		vi.unstubAllGlobals();
		useTestDb(undefined);
		await t?.drop();
	});

	const get = (
		handler: BrapiHandler,
		query: Record<string, string | number | boolean> = {},
		repo: string = REPOS.alpha
	) => callBrapi(handler, { repo, query });
	const data = async (handler: BrapiHandler, query = {}, repo: string = REPOS.alpha) =>
		(await get(handler, query, repo)).body.result.data;
	/** The germplasm one ARC's observation units use, by accession name. */
	const germplasmOf = async (arc: keyof typeof ARC_IDS, name: string) => {
		const [row] = await t.db
			.select({ id: germplasm.id })
			.from(germplasm)
			.innerJoin(observationUnit, eq(observationUnit.germplasmId, germplasm.id))
			.where(and(eq(observationUnit.arcId, ARC_IDS[arc]), eq(germplasm.germplasmName, name)));
		return row;
	};

	describe('GET /trials', () => {
		it("returns the ARC's trial with the BrAPI trial fields", async () => {
			const [theTrial, ...rest] = await data(trialsGET);
			expect(rest).toHaveLength(0);
			expect(theTrial).toMatchObject({
				trialName: 'Drought trial',
				trialDescription: 'Barley and maize under drought',
				publications: [
					{
						publicationPUI: '10.1234/example',
						publicationReference: 'Roe R, Poe P. A drought paper.'
					}
				],
				datasetAuthorships: [{ license: 'CC-BY-4.0' }],
				additionalInfo: { miappeVersion: '1.1' },
				externalReferences: [],
				programName: 'Group'
			});
			expect(typeof theTrial.trialDbId).toBe('string');
			const [theProgram] = await data(programsGET);
			expect(theTrial.programDbId).toBe(theProgram.programDbId);
			expect(await data(trialsGET, { programDbId: theProgram.programDbId })).toHaveLength(1);
		});

		it('has no program when no GitLab group is known for the ARC', async () => {
			const [theTrial] = await data(trialsGET, {}, REPOS.gamma);
			expect(theTrial).toMatchObject({ programDbId: null, programName: null });
		});

		it("lists the trial's contacts with their identity fields", async () => {
			const [theTrial] = await data(trialsGET);
			const byName = Object.fromEntries(
				theTrial.contacts.map((c: { name: string }) => [c.name, c])
			);
			expect(Object.keys(byName).sort()).toEqual(['Pat Poe', 'Quinn Quill', 'Rich Roe']);
			expect(byName['Rich Roe']).toMatchObject({
				orcid: ROE_ORCID,
				email: 'rich.roe@example.org',
				type: 'Principal investigator',
				instituteName: 'Example Institute'
			});
			expect(byName['Quinn Quill']).toMatchObject({ orcid: null, email: null });
			expect(typeof byName['Rich Roe'].contactDbId).toBe('string');
		});

		it('filters by name, contact and study, and returns nothing when they do not match', async () => {
			expect(await data(trialsGET, { trialName: 'Drought trial' })).toHaveLength(1);
			expect(await data(trialsGET, { trialName: 'Beta trial' })).toHaveLength(0);

			const [rich] = await t.db.select().from(contact).where(eq(contact.orcid, ROE_ORCID));
			expect(await data(trialsGET, { contactDbId: rich.id })).toHaveLength(1);
			const [bea] = await t.db
				.select()
				.from(contact)
				.where(eq(contact.email, 'bea.beta@example.org'));
			expect(await data(trialsGET, { contactDbId: bea.id })).toHaveLength(0);

			const [s1] = await t.db.select().from(study).where(eq(study.sourceId, 'S1'));
			expect(await data(trialsGET, { studyDbId: s1.id })).toHaveLength(1);
		});

		it('rejects invalid active, sortBy, sortOrder and date parameters with 400', async () => {
			for (const query of <Record<string, string>[]>[
				{ active: 'maybe' },
				{ sortBy: 'colour' },
				{ sortOrder: 'sideways' },
				{ searchDateRangeStart: '01.01.2024' },
				{ searchDateRangeEnd: 'soon' }
			]) {
				expect((await get(trialsGET, query)).status, JSON.stringify(query)).toBe(400);
			}
		});

		it('accepts every documented sortBy value and either sort order', async () => {
			for (const sortBy of [
				'trialDbId',
				'trialName',
				'programDbId',
				'programName',
				'startDate',
				'endDate',
				'locationDbId'
			]) {
				for (const sortOrder of ['asc', 'DESC']) {
					expect(
						(await get(trialsGET, { sortBy, sortOrder })).status,
						`${sortBy} ${sortOrder}`
					).toBe(200);
				}
			}
		});
	});

	describe('GET /studies', () => {
		it("returns the ARC's studies with BrAPI study fields, links and reshaped values", async () => {
			const studies = await data(studiesGET, { sortBy: 'studyName' });
			expect(studies.map((s: { studyName: string }) => s.studyName)).toEqual([
				'Field run',
				'Greenhouse run'
			]);
			const greenhouse = studies[1];
			expect(greenhouse).toMatchObject({
				studyCode: 'S1',
				studyDescription: 'First study',
				startDate: '2024-03-01',
				endDate: '2024-05-30',
				culturalPractices: 'Watered twice a week',
				trialName: 'Drought trial',
				locationName: 'Site X',
				observationLevels: [
					{ levelName: 'field', levelOrder: 0 },
					{ levelName: 'plot', levelOrder: 1 },
					{ levelName: 'plant', levelOrder: 2 }
				],
				seasons: [],
				dataLinks: [],
				environmentParameters: []
			});
			// the variables the study measured (the alpha datamap: plant height and tassel)
			const variables = await data(variablesGET, { studyDbId: greenhouse.studyDbId });
			expect([...greenhouse.observationVariableDbIds].sort()).toEqual(
				variables.map((v: { observationVariableDbId: string }) => v.observationVariableDbId).sort()
			);
			expect(variables).toHaveLength(2);
			expect(studies[0].observationVariableDbIds).toEqual([]);
			expect(typeof greenhouse.studyDbId).toBe('string');
			expect(greenhouse.trialDbId).toEqual(studies[0].trialDbId);
			expect(greenhouse.contacts.map((c: { name: string }) => c.name).sort()).toEqual([
				'Ona Orc',
				'Rich Roe'
			]);
			expect(studies[0].locationDbId).toBeNull();
			expect(studies[0].locationName).toBeNull();
		});

		it('sorts by studyName ascending and descending', async () => {
			const names = async (sortOrder: string) =>
				(await data(studiesGET, { sortBy: 'studyName', sortOrder })).map(
					(s: { studyName: string }) => s.studyName
				);
			expect(await names('asc')).toEqual(['Field run', 'Greenhouse run']);
			expect(await names('desc')).toEqual(['Greenhouse run', 'Field run']);
		});

		it('pages through the sorted list without gaps or repeats', async () => {
			const page = async (n: number) =>
				(await data(studiesGET, { sortBy: 'studyName', pageSize: 1, page: n })).map(
					(s: { studyName: string }) => s.studyName
				);
			expect([...(await page(0)), ...(await page(1)), ...(await page(2))]).toEqual([
				'Field run',
				'Greenhouse run'
			]);
		});

		it('filters by name, code, type-independent ids and location', async () => {
			expect(await data(studiesGET, { studyName: 'Field run' })).toHaveLength(1);
			expect(await data(studiesGET, { studyCode: 'S1' })).toHaveLength(1);
			expect(await data(studiesGET, { studyCode: 'B1' })).toHaveLength(0); // beta's code
			const [site] = await t.db.select().from(location).where(eq(location.name, 'Site X'));
			const atSite = await data(studiesGET, { locationDbId: site.id });
			expect(atSite.map((s: { studyCode: string }) => s.studyCode)).toEqual(['S1']);
			const seedA = await germplasmOf('alpha', 'Seed-A');
			expect(
				(await data(studiesGET, { germplasmDbId: seedA.id })).map(
					(s: { studyCode: string }) => s.studyCode
				)
			).toEqual(['S1']);
		});

		it('rejects invalid sortBy, sortOrder and active with 400', async () => {
			for (const query of <Record<string, string>[]>[
				{ sortBy: 'colour' },
				{ sortOrder: 'up' },
				{ active: 'yes' }
			]) {
				expect((await get(studiesGET, query)).status, JSON.stringify(query)).toBe(400);
			}
		});
	});

	describe('GET /locations', () => {
		it('returns the location with its GeoJSON point in [longitude, latitude] order', async () => {
			const [site] = await data(locationsGET);
			expect(site).toMatchObject({
				locationName: 'Site X',
				instituteName: 'Example Institute',
				countryName: 'Germany',
				coordinates: { type: 'Feature', geometry: { type: 'Point', coordinates: [11.3, 51.8] } },
				externalReferences: [],
				additionalInfo: {},
				parentLocationDbId: null
			});
		});

		it('filters by name and type', async () => {
			expect(await data(locationsGET, { locationName: 'Site X' })).toHaveLength(1);
			expect(await data(locationsGET, { locationName: 'Site Y' })).toHaveLength(0);
			expect(await data(locationsGET, { locationType: 'Field' })).toHaveLength(0);
		});
	});

	describe('GET /observationunits', () => {
		it('returns units with their study, trial, location and germplasm names', async () => {
			const units = await data(observationUnitsGET);
			expect(
				units.map((u: { observationUnitName: string }) => u.observationUnitName).sort()
			).toEqual(['Plot-1', 'Plot-2']);
			const plot1 = units.find(
				(u: { observationUnitName: string }) => u.observationUnitName === 'Plot-1'
			);
			expect(plot1).toMatchObject({
				studyName: 'Greenhouse run',
				trialName: 'Drought trial',
				locationName: 'Site X',
				germplasmName: 'Seed-A',
				observationUnitPosition: { observationLevel: { levelName: 'plot' } },
				treatments: [],
				// the material's external ID sits on the sample's row in the fixture
				externalReferences: [{ referenceId: GENEBANK_PUI }]
			});
			expect(typeof plot1.studyDbId).toBe('string');
			expect(typeof plot1.germplasmDbId).toBe('string');
		});

		it('filters by name, level and germplasm', async () => {
			expect(await data(observationUnitsGET, { observationUnitName: 'Plot-2' })).toHaveLength(1);
			expect(await data(observationUnitsGET, { observationUnitName: 'Beta-Plot-1' })).toHaveLength(
				0
			);
			expect(await data(observationUnitsGET, { observationUnitLevelName: 'plot' })).toHaveLength(2);
			expect(await data(observationUnitsGET, { observationUnitLevelName: 'plant' })).toHaveLength(
				0
			);
			const seedB = await germplasmOf('alpha', 'Seed-B');
			const forSeedB = await data(observationUnitsGET, { germplasmDbId: seedB.id });
			expect(forSeedB.map((u: { observationUnitName: string }) => u.observationUnitName)).toEqual([
				'Plot-2'
			]);
		});
	});

	describe('GET /variables', () => {
		it('returns each variable with its trait, method and scale', async () => {
			const variables = await data(variablesGET);
			const byName = Object.fromEntries(
				variables.map((v: { observationVariableName: string }) => [v.observationVariableName, v])
			);
			expect(Object.keys(byName).sort()).toEqual(['Plant_Height', 'Tassel']);
			expect(byName.Plant_Height).toMatchObject({
				observationVariablePUI: null,
				synonyms: ['plant height'],
				trait: { traitName: 'plant height', traitPUI: 'https://bioregistry.io/TO:0000207' },
				method: { methodName: 'Not described' },
				scale: { scaleName: 'centimeter', dataType: 'Numerical', units: 'centimeter' },
				externalReferences: [],
				additionalInfo: {}
			});
			expect(byName.Tassel.scale).toMatchObject({
				dataType: 'Nominal',
				validValues: { categories: [{ value: 'tassel', label: 'tassel' }] }
			});
			for (const v of variables) {
				expect(typeof v.trait.traitDbId).toBe('string');
				expect(typeof v.method.methodDbId).toBe('string');
				expect(typeof v.scale.scaleDbId).toBe('string');
			}
		});

		it('filters by name, trait, scale and study', async () => {
			expect(await data(variablesGET, { observationVariableName: 'Tassel' })).toHaveLength(1);
			expect(
				await data(variablesGET, { traitPUI: 'https://bioregistry.io/TO:0000207' })
			).toHaveLength(1);
			expect(await data(variablesGET, { scaleName: 'centimeter' })).toHaveLength(1);
			expect(await data(variablesGET, { traitName: 'no such trait' })).toHaveLength(0);
			const [fieldRun] = await data(studiesGET, { studyName: 'Field run' });
			expect(await data(variablesGET, { studyDbId: fieldRun.studyDbId })).toEqual([]);
		});

		it('gives each ARC its own variable, even for the same datamap column', async () => {
			const [alpha] = await data(variablesGET, { observationVariableName: 'Plant_Height' });
			const [beta] = await data(
				variablesGET,
				{ observationVariableName: 'Plant_Height' },
				REPOS.beta
			);
			expect(beta.observationVariableDbId).not.toBe(alpha.observationVariableDbId);
			expect(beta.trait.traitDbId).not.toBe(alpha.trait.traitDbId);
		});
	});

	describe('GET /observations', () => {
		type Obs = Record<string, string | null> & { additionalInfo: Record<string, unknown> };

		it('returns the values with their unit, variable, germplasm and study', async () => {
			const observations: Obs[] = await data(observationsGET);
			expect(
				observations
					.map((o) => [
						o.observationUnitName,
						o.observationVariableName,
						o.observationTimeStamp,
						o.value
					])
					.sort()
			).toEqual([
				['Plot-1', 'Plant_Height', '2024-03-10T00:00:00.000Z', '10'],
				['Plot-1', 'Plant_Height', '2024-04-10T00:00:00.000Z', '30'],
				['Plot-2', 'Plant_Height', '2024-03-10T00:00:00.000Z', '12.5'],
				['Plot-2', 'Plant_Height', '2024-04-10T00:00:00.000Z', '41'],
				['Plot-2', 'Tassel', '2024-04-10T00:00:00.000Z', 'tassel']
			]);
			const [units, [greenhouse]] = [
				await data(observationUnitsGET),
				await data(studiesGET, { studyName: 'Greenhouse run' })
			];
			const plot2 = units.find(
				(u: { observationUnitName: string }) => u.observationUnitName === 'Plot-2'
			);
			const tassel = observations.find((o) => o.observationVariableName === 'Tassel')!;
			expect(tassel).toMatchObject({
				observationUnitDbId: plot2.observationUnitDbId,
				germplasmDbId: plot2.germplasmDbId,
				germplasmName: 'Seed-B',
				studyDbId: greenhouse.studyDbId,
				season: null,
				externalReferences: [],
				additionalInfo: { sourceFile: 'assays/pheno/dataset/alpha.tsv', sourceRow: 5 }
			});
		});

		it('filters by unit, variable, germplasm, study, level and time range', async () => {
			const all: Obs[] = await data(observationsGET);
			const tassel = all.find((o) => o.observationVariableName === 'Tassel')!;
			const count = async (query: Record<string, string>) =>
				(await data(observationsGET, query)).length;

			expect(await count({ observationUnitDbId: tassel.observationUnitDbId! })).toBe(3);
			expect(await count({ observationVariableDbId: tassel.observationVariableDbId! })).toBe(1);
			expect(await count({ germplasmDbId: tassel.germplasmDbId! })).toBe(3);
			expect(await count({ studyDbId: tassel.studyDbId! })).toBe(5);
			expect(await count({ observationUnitLevelName: 'plot' })).toBe(5);
			expect(await count({ observationUnitLevelName: 'plant' })).toBe(0);
			expect(await count({ observationTimeStampRangeStart: '2024-04-01T00:00:00Z' })).toBe(3);
			expect(
				await count({
					observationTimeStampRangeStart: '2024-03-01T00:00:00Z',
					observationTimeStampRangeEnd: '2024-03-31T23:59:59Z'
				})
			).toBe(2);
		});

		it('answers 400 for a timestamp that is not one', async () => {
			const res = await get(observationsGET, { observationTimeStampRangeStart: 'last spring' });
			expect(res.status).toBe(400);
		});
	});

	describe('GET /germplasm', () => {
		it("returns the ARC's germplasm with taxonomy, and null for what the ARC does not state", async () => {
			const rows = await data(germplasmGET, {});
			const byName = Object.fromEntries(
				rows.map((g: { germplasmName: string }) => [g.germplasmName, g])
			);
			expect(Object.keys(byName).sort()).toEqual(['Seed-A', 'Seed-B']);
			expect(byName['Seed-A']).toMatchObject({
				germplasmPUI: GENEBANK_PUI,
				commonCropName: null,
				genus: 'Zea',
				species: 'mays',
				donors: [],
				synonyms: [],
				externalReferences: [{ referenceId: GENEBANK_PUI }]
			});
			expect(byName['Seed-B']).toMatchObject({ germplasmPUI: null, commonCropName: null });
		});

		// Same PUI, different passport data: each repo serves what its own ARC states (ADR 0005).
		it('serves each ARC its own version of an accession that another ARC also has', async () => {
			const seedA = async (repo: string) =>
				(await data(germplasmGET, { germplasmPUI: GENEBANK_PUI }, repo)) as {
					germplasmDbId: string;
					species: string;
				}[];
			const [inAlpha, inGamma] = [await seedA(REPOS.alpha), await seedA(REPOS.gamma)];
			expect(inAlpha.map((g) => g.species)).toEqual(['mays']);
			expect(inGamma.map((g) => g.species)).toEqual(['mexicana']);
			expect(inAlpha[0].germplasmDbId).not.toBe(inGamma[0].germplasmDbId);
			expect(await seedA(REPOS.beta)).toEqual([]);
		});

		it("does not show another ARC's germplasm even when the accession name is the same", async () => {
			// gamma also has a "Seed-A"; alpha must only ever see its own
			const ids = (rows: { germplasmDbId: string }[]) => rows.map((g) => g.germplasmDbId).sort();
			expect(ids(await data(germplasmGET))).toEqual(
				[
					(await germplasmOf('alpha', 'Seed-A')).id,
					(await germplasmOf('alpha', 'Seed-B')).id
				].sort()
			);
			expect(ids(await data(germplasmGET, {}, REPOS.gamma))).toEqual([
				(await germplasmOf('gamma', 'Seed-A')).id
			]);
		});

		it('filters by name, genus, species and binomial name', async () => {
			expect(await data(germplasmGET, { germplasmName: 'Seed-B' })).toHaveLength(1);
			expect(await data(germplasmGET, { genus: 'Zea' })).toHaveLength(1);
			expect(await data(germplasmGET, { species: 'vulgare' })).toHaveLength(1);
			expect(await data(germplasmGET, { binomialName: 'Hordeum vulgare' })).toHaveLength(1);
			expect(await data(germplasmGET, { binomialName: 'Oryza sativa' })).toHaveLength(0); // beta's
		});
	});

	describe('GET /programs', () => {
		it("returns the ARC's GitLab group as its one program", async () => {
			const [theProgram, ...rest] = await data(programsGET);
			expect(rest).toHaveLength(0);
			expect(theProgram).toEqual({
				programDbId: expect.any(String),
				programName: 'Group',
				abbreviation: null,
				commonCropName: null,
				documentationURL: null,
				fundingInformation: null,
				leadPersonDbId: null,
				leadPersonName: null,
				objective: null,
				programType: null,
				externalReferences: [],
				additionalInfo: {}
			});
		});

		it('gives each ARC of the same group its own program', async () => {
			const [alpha] = await data(programsGET);
			const [beta] = await data(programsGET, {}, REPOS.beta);
			expect(beta.programName).toBe('Group');
			expect(beta.programDbId).not.toBe(alpha.programDbId);
			expect(await data(programsGET, {}, REPOS.gamma)).toEqual([]);
		});

		it('filters by id, name and type', async () => {
			const [{ programDbId }] = await data(programsGET);
			expect(await data(programsGET, { programDbId })).toHaveLength(1);
			expect(await data(programsGET, { programName: 'Group' })).toHaveLength(1);
			expect(await data(programsGET, { programName: 'Other' })).toHaveLength(0);
			expect(await data(programsGET, { programType: 'STANDARD' })).toHaveLength(0);
			expect(await data(programsGET, { programType: 'nonsense' })).toHaveLength(0);
		});
	});

	describe('GET /studytypes', () => {
		it('is empty while no study of the ARC states a type', async () => {
			const { status, body } = await get(studyTypesGET);
			expect(status).toBe(200);
			expect(body.result.data).toEqual([]);
			expect(body.metadata.pagination.totalCount).toBe(0);
		});

		it("lists each type the ARC's studies state once, and none of another ARC's", async () => {
			try {
				// both of alpha's studies
				await t.db
					.update(study)
					.set({ studyType: 'Yield trial' })
					.where(eq(study.arcId, ARC_IDS.alpha));
				await t.db
					.update(study)
					.set({ studyType: 'Beta type' })
					.where(eq(study.arcId, ARC_IDS.beta));
				const { body } = await get(studyTypesGET);
				expect(body.result.data).toEqual(['Yield trial']);
				expect(body.metadata.pagination.totalCount).toBe(1);
			} finally {
				await t.db.update(study).set({ studyType: null });
			}
		});
	});

	describe('GET /serverinfo', () => {
		it('returns the calls this server implements in the single-result envelope', async () => {
			const { status, body } = await get(serverinfoGET);
			expect(status).toBe(200);
			expect(body.metadata).toEqual({ datafiles: [], status: [] });
			for (const call of body.result.calls) {
				expect(call).toEqual({
					service: expect.any(String),
					methods: ['observations', 'observationunits'].includes(call.service)
						? ['GET', 'POST']
						: call.service.startsWith('search/')
							? ['POST']
							: ['GET'],
					versions: ['2.1'],
					contentTypes: expect.any(Array)
				});
			}
			const services = body.result.calls.map((c: { service: string }) => c.service);
			expect(services).toEqual(
				expect.arrayContaining([
					'serverinfo',
					'programs',
					'trials',
					'studies',
					'studytypes',
					'locations',
					'observationunits',
					'search/germplasm',
					'search/observationunits',
					'search/observations'
				])
			);
		});

		it('advertises POST for the write endpoints only while write-back is switched on (search is no write)', async () => {
			const methodsOf = async () =>
				Object.fromEntries(
					(await get(serverinfoGET)).body.result.calls.map(
						(c: { service: string; methods: string[] }) => [c.service, c.methods]
					)
				);
			expect(await methodsOf()).toMatchObject({
				observations: ['GET', 'POST'],
				observationunits: ['GET', 'POST'],
				'observations/{observationDbId}': ['GET']
			});
			const writeBack = envModule.config.writeBack;
			envModule.config.writeBack = undefined;
			try {
				const off = await methodsOf();
				for (const [service, methods] of Object.entries(off))
					expect(methods).toEqual(service.startsWith('search/') ? ['POST'] : ['GET']);
			} finally {
				envModule.config.writeBack = writeBack;
			}
		});

		it('advertises the authentication method in the standard descriptive fields', async () => {
			const { body } = await get(serverinfoGET);
			expect(body.result.serverDescription).toContain('Authorization: Bearer');
			expect(body.result.serverDescription).toContain('/account/tokens');
			expect(body.result.documentationURL).toBe('http://localhost/account/tokens');
		});

		it('filters calls by contentType, and rejects an unknown one with 400', async () => {
			const json = await get(serverinfoGET, { contentType: 'application/json' });
			expect(json.body.result.calls.length).toBeGreaterThan(0);
			const csv = await get(serverinfoGET, { contentType: 'text/csv' });
			expect(csv.body.result.calls).toEqual([]);
			expect((await get(serverinfoGET, { contentType: 'application/pdf' })).status).toBe(400);
		});

		// The expected list is derived from the route directories, so a new endpoint without a CALLS
		// entry fails here.
		it('advertises every endpoint that is implemented', async () => {
			const implemented = Object.keys(import.meta.glob('./**/+server.ts'))
				.map((p) =>
					p
						.replace(/^\.\//, '')
						.replace(/\/\+server\.ts$/, '')
						.replace(/\[(\w+)\]/g, '{$1}')
				)
				.sort();
			const services = (await get(serverinfoGET)).body.result.calls.map(
				(c: { service: string }) => c.service
			);
			expect(services.sort()).toEqual(implemented);
		});
	});

	describe('ids that are not UUIDs', () => {
		it.each([
			['studies', () => studiesGET, 'studyDbId'],
			['studies', () => studiesGET, 'trialDbId'],
			['trials', () => trialsGET, 'trialDbId'],
			['trials', () => trialsGET, 'programDbId'],
			['programs', () => programsGET, 'programDbId'],
			['locations', () => locationsGET, 'locationDbId'],
			['observationunits', () => observationUnitsGET, 'studyDbId'],
			['germplasm', () => germplasmGET, 'germplasmDbId']
		])('answers a non-UUID filter on %s (%s) with an empty page, not a 500', async (_n, h, key) => {
			const res = await get(h(), { [key]: 'not-a-uuid' });
			expect(res.status).toBe(200);
			expect(res.body.result.data).toEqual([]);
			expect(res.body.metadata.pagination.totalCount).toBe(0);
		});
	});
});

placeholderWithoutDb('BrAPI handlers: endpoints (real Postgres, DML-only role)');
