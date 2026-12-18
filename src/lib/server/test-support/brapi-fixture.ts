/** Three imported ARCs for the BrAPI handler tests, seeded through the real Transform and Load:
 *  - alpha: the default fixture (site X, germplasm Seed-A/Seed-B), with observations of two
 *    variables on two dates (ALPHA_DATAMAP)
 *  - beta: different studies, site and germplasm; shares one contact (Rich Roe) with alpha; its own
 *    plant-height observations (same datamap column as alpha's, but a variable of its own)
 *  - gamma: a different ARC at the same site X as alpha, with a "Seed-A" of the same genebank PUI
 *    as alpha's but different passport data. Every ARC has rows of its own (ADR 0005), so each
 *    serves its own version.
 *  alpha and beta sit in the same GitLab group (GROUP), so each has its own program of that name;
 *  gamma has no group recorded, so it has no program.
 *  Names are chosen so that data of one ARC is recognisable inside another ARC's response. */
import { arcSpec, GREENHOUSE_COMMENTS, ROE, type ArcSpec, type PersonSpec } from './arc-fixtures';
import {
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN,
	type DatamapSpec
} from './datamap-fixtures';
import type { DmlTestDb } from './dml-db';
import { importArc } from './seed';

export const BETA_PERSON: PersonSpec = {
	firstName: 'Bea',
	lastName: 'Beta',
	email: 'bea.beta@example.org',
	affiliation: 'Beta Institute'
};

export const REPOS = {
	alpha: 'Group/Alpha',
	beta: 'Group/Beta',
	gamma: 'Group/Gamma'
} as const;

export const ARC_IDS = { alpha: 1, beta: 2, gamma: 3 } as const;

/** The GitLab group of alpha and beta (gamma's staging row records none). */
export const GROUP = { path: 'plants/group', name: 'Group' } as const;

/** The PUI alpha and gamma both state for their "Seed-A" (only alpha's Seed-A; Seed-B has none). */
export const GENEBANK_PUI = 'https://doi.org/10.25642/IPK/GBIS/70928';

const alphaSpec: ArcSpec = arcSpec();
alphaSpec.studies[0] = {
	...alphaSpec.studies[0],
	materials: alphaSpec.studies[0].materials!.map((m) =>
		m.source === 'Seed-A' ? { ...m, externalId: GENEBANK_PUI } : m
	)
};

const betaSpec: ArcSpec = arcSpec({
	identifier: 'INV-BETA',
	title: 'Beta trial',
	contacts: [ROE, BETA_PERSON],
	studies: [
		{
			identifier: 'B1',
			title: 'Beta study one',
			comments: {
				...GREENHOUSE_COMMENTS,
				'Experimental site name': 'Site Y',
				'Contact institution': 'Beta Institute'
			},
			contacts: [BETA_PERSON],
			materials: [{ source: 'Seed-C', genus: 'Oryza', species: 'sativa', sample: 'Beta-Plot-1' }]
		},
		{ identifier: 'B2', title: 'Beta study two' }
	]
});

const gammaSpec: ArcSpec = arcSpec({
	identifier: 'INV-GAMMA',
	title: 'Gamma trial',
	studies: [
		{
			identifier: 'G1',
			title: 'Gamma study one',
			comments: GREENHOUSE_COMMENTS,
			materials: [
				{
					source: 'Seed-A',
					genus: 'Zea',
					species: 'mexicana',
					sample: 'Gamma-Plot-1',
					externalId: GENEBANK_PUI
				}
			]
		}
	]
});

/** 5 observations: plant height on both plots on two dates, a tassel score on Plot-2's second date. */
export const ALPHA_DATAMAP: DatamapSpec = {
	path: 'assays/pheno/dataset/alpha.tsv',
	columns: [
		DATE_COLUMN,
		PLANT_HEIGHT_COLUMN,
		{ label: 'tassel', header: 'Tassel', unitText: ';tassel' },
		SAMPLE_COLUMN
	],
	rows: [
		['2024-03-10', '10', 'NA', 'Plot-1'],
		['2024-03-10', '12,5', 'NA', 'Plot-2'],
		['2024-04-10', '30', 'NA', 'Plot-1'],
		['2024-04-10', '41', 'Tassel', 'Plot-2']
	],
	samples: [{ name: 'Plot-1' }, { name: 'Plot-2' }]
};

const BETA_DATAMAP: DatamapSpec = {
	path: 'assays/pheno/dataset/beta.tsv',
	columns: [DATE_COLUMN, PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN],
	rows: [['2024-05-01', '99', 'Beta-Plot-1']],
	samples: [{ name: 'Beta-Plot-1' }]
};

export async function seedBrapiFixture(t: DmlTestDb) {
	const opts = { userId: t.userId };
	await importArc(t.db, {
		arcId: ARC_IDS.alpha,
		path: REPOS.alpha,
		spec: alphaSpec,
		datamaps: [ALPHA_DATAMAP],
		group: GROUP,
		...opts
	});
	await importArc(t.db, {
		arcId: ARC_IDS.beta,
		path: REPOS.beta,
		spec: betaSpec,
		datamaps: [BETA_DATAMAP],
		group: GROUP,
		...opts
	});
	await importArc(t.db, { arcId: ARC_IDS.gamma, path: REPOS.gamma, spec: gammaSpec, ...opts });
}
