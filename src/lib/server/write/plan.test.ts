import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { brapiId } from '$lib/server/brapi/ids';
import { parseObservationDate } from '$lib/server/etl/observations';
import { readTable } from '$lib/server/etl/tabular';
import type { TransformResult } from '$lib/server/etl/transform';
import {
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN,
	type DatamapColumnSpec
} from '$lib/server/test-support/datamap-fixtures';
import {
	ARC_ID,
	applyPlan,
	arcFiles,
	assayPath,
	ciCrate,
	dataPath,
	importArc,
	studyDbId,
	unitDbId,
	unitsOf,
	variableDbId,
	type ArcFiles,
	type World
} from '$lib/server/test-support/write-fixtures';
import a12 from '$lib/server/test-support/fixtures/gridscore/a12-exports.json';
import b2 from '$lib/server/test-support/fixtures/gridscore/b2-export.json';
import { readAssayWorkbook } from './assay-workbook';
import { BatchRejected, planBatch, type PlanResult, type PostedObservation } from './plan';

/* --- the GridScore trial ------------------------------------------------------------------- */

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

const STUDY = 'trial-2020';
const SCORES = dataPath('scoring', 'scores.txt');

/** One study whose plots are the units GridScore posts, one assay with one data file holding a
 *  historical row (so the variables are served, as they must be for GridScore to know them). */
function trialWorld(plots: string[]): World {
	return {
		studies: [{ identifier: STUDY, samples: plots }],
		assays: [
			{
				identifier: 'scoring',
				files: [
					{
						name: 'scores.txt',
						columns: [DATE_COLUMN, SAMPLE_COLUMN, ...Object.values(TRAITS)],
						rows: [['2019-07-01', plots[0], '2019-06-01', '2019-06-10', '2019-07-20', '6', '98.5']],
						links: plots.map((sample) => ({ sample }))
					}
				]
			}
		]
	};
}

type Posted = {
	observationUnitDbId: string;
	observationVariableDbId: string;
	studyDbId?: string;
	observationTimeStamp: string;
	value: string;
	collector?: string;
};

/** GridScore's body with the mock's IDs replaced by this ARC's (the unit id is the plot name). */
const toArc = (r: TransformResult, body: Posted[]): PostedObservation[] =>
	body.map((o) => ({
		...o,
		observationUnitDbId: unitDbId(o.observationUnitDbId),
		observationVariableDbId: variableDbId(r, variableName(o.observationVariableDbId as TraitId)),
		studyDbId: studyDbId(STUDY)
	}));

const plotsOf = (...bodies: Posted[][]) =>
	[...new Set(bodies.flat().map((o) => o.observationUnitDbId))].sort();

/** What an import serves of the observations, comparable with what was posted. */
const served = (r: TransformResult) =>
	r.observations.map((o) => ({
		unit: o.observationUnitSourceId,
		variable: r.observationVariables.find((v) => v.sourceId === o.observationVariableSourceId)!
			.observationVariableName,
		instant: o.observationTimestamp?.toISOString(),
		value: o.value,
		collector: o.collector ?? null,
		observationDbId: brapiId(ARC_ID, 'observation', o.sourceId!)
	}));

type Served = ReturnType<typeof served>[number];
const withoutId = (o: Served): Omit<Served, 'observationDbId'> => {
	const copy: Partial<Served> = { ...o };
	delete copy.observationDbId;
	return copy as Omit<Served, 'observationDbId'>;
};

const expected = (body: Posted[]) =>
	body.map((o) => ({
		unit: o.observationUnitDbId,
		variable: variableName(o.observationVariableDbId as TraitId),
		instant: parseObservationDate(o.observationTimeStamp)!.toISOString(),
		value: o.value,
		collector: o.collector ?? null
	}));

const sortKey = (o: { unit: string; variable: string; instant?: string }) =>
	`${o.unit}|${o.variable}|${o.instant}`;
const sorted = <T extends { unit: string; variable: string; instant?: string }>(list: T[]) =>
	[...list].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

/** Plans the body against the files and the crate the ARC's CI built from them, applies it, and
 *  imports the result. */
async function post(
	world: World,
	files: ArcFiles,
	observations: PostedObservation[],
	crateFiles: ArcFiles = files
) {
	const before = await importArc(world, crateFiles);
	const plan = await planBatch({
		arcId: ARC_ID,
		rawRoCrate: await ciCrate(world, crateFiles),
		dataFiles: files.dataFiles,
		assays: files.assays,
		units: unitsOf(before),
		observations
	});
	const after = applyPlan(files, plan);
	return { plan, files: after, imported: await importArc(world, after) };
}

const dataText = (files: ArcFiles, path: string) =>
	new TextDecoder().decode(files.dataFiles.find((f) => f.path === path)!.content!);

beforeAll(() => {
	// Transform makes no outbound calls; make sure of it.
	vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
});
afterAll(() => vi.unstubAllGlobals());

describe('planBatch: GridScore exports read back unchanged (the central test)', () => {
	it('A12: first export, two unchanged re-exports, a new observation, a correction', async () => {
		const exports = a12.exports as Posted[][];
		const world = trialWorld(plotsOf(...exports));
		let files = await arcFiles(world);
		const initial = served(await importArc(world, files));
		const posted: Posted[] = [];
		const ids = new Map<string, string>();

		for (const [i, body] of exports.entries()) {
			const r = await importArc(world, files);
			const step = await post(world, files, toArc(r, body));
			const fresh = body.filter(
				(o) =>
					!posted.some(
						(p) =>
							p.observationUnitDbId === o.observationUnitDbId &&
							p.observationVariableDbId === o.observationVariableDbId &&
							p.observationTimeStamp === o.observationTimeStamp
					)
			);
			posted.push(...fresh);

			// Exports 2 and 3 repeat export 1: no commit.
			expect(step.plan.kind, `export ${i + 1}`).toBe(fresh.length ? 'write' : 'nothing-to-do');
			expect(step.plan.outcomes.map((o) => o.status)).toEqual(
				body.map((o) => (fresh.includes(o) ? 'created' : 'exists'))
			);

			// The import serves what was there plus everything posted so far, nothing else.
			const now = served(step.imported);
			expect(sorted(now.map(withoutId))).toEqual(
				sorted([...initial.map(withoutId), ...expected(posted)])
			);

			// Every outcome carries the observationDbId a GET serves, the same on every export.
			for (const [j, outcome] of step.plan.outcomes.entries()) {
				const o = body[j];
				const key = `${o.observationUnitDbId}|${o.observationVariableDbId}|${o.observationTimeStamp}`;
				const id = 'observationDbId' in outcome ? outcome.observationDbId : undefined;
				expect(now.map((s) => s.observationDbId)).toContain(id);
				expect(ids.get(key) ?? id).toBe(id);
				ids.set(key, id!);
			}
			files = step.files;
		}

		// The correction (export 5) adds a value with a new timestamp; both stay.
		const maturity = served(await importArc(world, files)).filter(
			(o) => o.unit === 'plot-r4-c3' && o.variable === 'Maturity'
		);
		expect(maturity.map((o) => o.value).sort()).toEqual(['2026-12-17', '2026-12-18']);

		// Traits entered together share a row: export 1 wrote 2 rows for 5 observations.
		const text = dataText(files, SCORES);
		expect(text.split('\n').filter(Boolean)).toHaveLength(1 + 1 + 2 + 1 + 1);
		expect(text).toContain(
			'2026-12-17T13:05:52+0100\tplot-r1-c1\t2026-12-17\t2026-12-18\t2026-12-19\t2\t\n'
		);
	});

	it('B2: a historical export with a collector; posting it again writes nothing', async () => {
		const body = b2.observations as Posted[];
		const world = trialWorld(plotsOf(body));
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		const initial = served(r);

		const first = await post(world, files, toArc(r, body));
		expect(first.plan.kind).toBe('write');
		expect(first.plan.outcomes.every((o) => o.status === 'created')).toBe(true);
		expect(sorted(served(first.imported).map(withoutId))).toEqual(
			sorted([...initial.map(withoutId), ...expected(body)])
		);
		expect(new Set(served(first.imported).map((o) => o.collector))).toEqual(
			new Set([null, 'Ada Field'])
		);
		// Every new row is placed by its selector, none by name.
		expect(first.imported.report.dataFiles[0].matchedBy.rowSelector).toBe(
			first.plan.kind === 'write' ? first.plan.dataFiles[0].rows.length : -1
		);

		const again = await post(world, first.files, toArc(r, body));
		expect(again.plan.kind).toBe('nothing-to-do');
		expect(again.plan.outcomes.map((o) => o.status === 'exists' && o.observationDbId)).toEqual(
			first.plan.outcomes.map((o) => o.status === 'created' && o.observationDbId)
		);
	});

	it('recognises its own rows before the ARC CI has rebuilt the RO-Crate', async () => {
		const body = (a12.exports as Posted[][])[0];
		const world = trialWorld(plotsOf(body));
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		const first = await post(world, files, toArc(r, body));

		// The files are at the new commit, the crate is still the one from before it.
		const plan = await planBatch({
			arcId: ARC_ID,
			rawRoCrate: await ciCrate(world, files),
			dataFiles: first.files.dataFiles,
			assays: first.files.assays,
			units: unitsOf(r),
			observations: toArc(r, body)
		});
		expect(plan.kind).toBe('nothing-to-do');
	});
});

/* --- row-level and batch-level errors ------------------------------------------------------ */

describe('planBatch: errors', () => {
	const plots = ['plot-1', 'plot-2'];
	const at = '2026-12-17T11:36:12+0100';

	async function setup() {
		const world = trialWorld(plots);
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		const ob = (over: Partial<PostedObservation> & { trait?: TraitId }): PostedObservation => {
			const { trait = 'var-plant-height', ...rest } = over;
			return {
				observationUnitDbId: unitDbId('plot-2'),
				observationVariableDbId: variableDbId(r, variableName(trait)),
				observationTimeStamp: at,
				value: '50',
				...rest
			};
		};
		return { world, files, r, ob };
	}

	it('rejects bad observations one by one and writes the rest', async () => {
		const { world, files, r, ob } = await setup();
		const { plan, imported } = await post(world, files, [
			ob({ value: '50' }),
			ob({ observationUnitDbId: 'not-a-unit' }),
			ob({ observationVariableDbId: 'not-a-variable' }),
			ob({ studyDbId: studyDbId('another-study') }),
			ob({ observationTimeStamp: '17.12.2026 11:36' }),
			ob({ observationTimeStamp: null }),
			ob({ trait: 'var-row-type', value: '7' }),
			ob({ trait: 'var-heading', value: '  ' }),
			// The historical row of plot-1 at 2019-07-01 has 98.5: another value is a conflict.
			ob({
				observationUnitDbId: unitDbId('plot-1'),
				observationTimeStamp: '2019-07-01',
				value: '99'
			}),
			// The same key twice in one batch: the same value is one observation, another a conflict.
			ob({ value: '50.0' }),
			ob({ value: '50' }),
			// Values are normalized as the reader reads them.
			ob({ trait: 'var-row-type', value: 'Intermediate' }),
			ob({
				trait: 'var-maturity',
				value: '2026-12-17',
				observationTimeStamp: '2026-12-17T10:36:12Z'
			})
		]);
		expect(plan.outcomes.map((o) => (o.status === 'rejected' ? o.reason : o.status))).toEqual([
			'created',
			'unknown-unit',
			'unknown-variable',
			'study-mismatch',
			'invalid-timestamp',
			'invalid-timestamp',
			'invalid-value',
			'invalid-value',
			'conflict',
			'conflict',
			'created',
			'created',
			'created'
		]);
		expect(plan.outcomes[8]).toMatchObject({ message: expect.stringContaining('"98.5"') });
		expect(plan.outcomes[10]).toEqual(plan.outcomes[0]);

		const plot2 = served(imported).filter((o) => o.unit === 'plot-2');
		expect(plot2.map((o) => [o.variable, o.value, o.instant])).toEqual([
			['Maturity', '2026-12-17', '2026-12-17T10:36:12.000Z'],
			['Row_type', 'intermediate', '2026-12-17T10:36:12.000Z'],
			['Plant_Height', '50', '2026-12-17T10:36:12.000Z']
		]);
		// One instant, two spellings: one row, written with the first.
		expect(dataText(applyPlan(files, plan), SCORES)).toContain(
			`${at}\tplot-2\t\t\t2026-12-17\tintermediate\t50\n`
		);
		expect(r.observations).toHaveLength(5);
	});

	it('writes nothing when every observation is rejected or already there', async () => {
		const { world, files, ob } = await setup();
		const { plan } = await post(world, files, [
			ob({ observationUnitDbId: 'nope' }),
			ob({
				observationUnitDbId: unitDbId('plot-1'),
				observationTimeStamp: '2019-07-01',
				value: '98.5'
			})
		]);
		expect(plan).toMatchObject({
			kind: 'nothing-to-do',
			outcomes: [{ status: 'rejected' }, { status: 'exists', path: SCORES, row: 2 }]
		});
	});

	it('rejects the batch when a data file could not be read', async () => {
		const { world, files, r, ob } = await setup();
		const broken = {
			...files,
			dataFiles: files.dataFiles.map((f) => ({ ...f, content: null, error: 'HTTP 500' }))
		};
		await expect(
			planBatch({
				arcId: ARC_ID,
				rawRoCrate: await ciCrate(world, files),
				dataFiles: broken.dataFiles,
				assays: files.assays,
				units: unitsOf(r),
				observations: [ob({})]
			})
		).rejects.toThrow(
			new BatchRejected(
				`the data file ${SCORES} could not be read (HTTP 500), so observations already in it cannot be recognized`
			)
		);
	});

	it('rejects the batch when no data file can take a variable', async () => {
		const world: World = {
			studies: [{ identifier: STUDY, samples: plots }],
			assays: [
				{
					identifier: 'scoring',
					files: [
						{
							// No date column: a row could not carry its timestamp.
							name: 'heights.txt',
							columns: [SAMPLE_COLUMN, PLANT_HEIGHT_COLUMN],
							rows: [['plot-1', '10']],
							links: plots.map((sample) => ({ sample }))
						}
					]
				}
			]
		};
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		await expect(
			post(world, files, [
				{
					observationUnitDbId: unitDbId('plot-2'),
					observationVariableDbId: variableDbId(r, 'Plant_Height'),
					observationTimeStamp: at,
					value: '1'
				}
			])
		).rejects.toThrow(/no data file can take observations of "Plant_Height".*no date column/);
	});
});

/* --- routing --------------------------------------------------------------------------------- */

describe('planBatch: which data file', () => {
	const heights = (name: string, sample: string) => ({
		name,
		columns: [DATE_COLUMN, SAMPLE_COLUMN, PLANT_HEIGHT_COLUMN],
		rows: [['2019-07-01', sample, '10']],
		links: [{ sample }]
	});
	// S1's plots are linked to the first assay's file, S2's to the second's; S3 has no file yet.
	const world: World = {
		studies: [
			{ identifier: 'S1', samples: ['a-1', 'a-2'] },
			{ identifier: 'S2', samples: ['b-1'] },
			{ identifier: 'S3', samples: ['c-1'] }
		],
		assays: [
			{ identifier: 'early', files: [heights('h.txt', 'a-1')] },
			{ identifier: 'late', files: [heights('h.txt', 'b-1')] }
		]
	};

	async function route(sample: string) {
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		const { plan, imported } = await post(world, files, [
			{
				observationUnitDbId: unitDbId(sample),
				observationVariableDbId: variableDbId(r, 'Plant_Height'),
				observationTimeStamp: '2026-12-17T08:00:00Z',
				value: '42'
			}
		]);
		expect(served(imported).filter((o) => o.unit === sample)).toHaveLength(1);
		return plan as Extract<PlanResult, { kind: 'write' }>;
	}

	it('prefers a file already linked to the unit’s study, even in an earlier assay', async () => {
		const plan = await route('a-2');
		expect(plan.dataFiles.map((f) => f.path)).toEqual([dataPath('early', 'h.txt')]);
		expect(plan.assays.map((a) => a.path)).toEqual([assayPath('early')]);
		expect(plan.report.tieBreaks).toEqual([]);
	});

	it('otherwise takes the last assay in investigation order, and reports the choice', async () => {
		const plan = await route('c-1');
		expect(plan.dataFiles.map((f) => f.path)).toEqual([dataPath('late', 'h.txt')]);
		expect(plan.report.tieBreaks).toEqual([
			{
				variable: 'Plant_Height',
				study: 'S3',
				candidates: [dataPath('early', 'h.txt'), dataPath('late', 'h.txt')],
				chosen: dataPath('late', 'h.txt')
			}
		]);
	});
});

/* --- the files themselves -------------------------------------------------------------------- */

describe('planBatch: appending to data files and assay tables', () => {
	const NOTE = { label: 'note', header: 'note' } satisfies DatamapColumnSpec;

	async function write(
		file: World['assays'][number]['files'][number],
		value: string,
		collector?: string
	) {
		const world: World = {
			studies: [{ identifier: STUDY, samples: ['p-1', 'p-2'] }],
			assays: [{ identifier: 'scoring', files: [file] }]
		};
		const files = await arcFiles(world);
		const r = await importArc(world, files);
		const result = await post(world, files, [
			{
				observationUnitDbId: unitDbId('p-2'),
				observationVariableDbId: variableDbId(r, 'note'),
				observationTimeStamp: '2026-12-17T11:36:12+0100',
				value,
				collector
			}
		]);
		const path = dataPath('scoring', file.name);
		return { ...result, before: files, path, r };
	}

	it('keeps the delimiter and line ending, numbers rows by records, quotes where needed', async () => {
		// Comma-separated, CRLF, no final line ending, a quoted line break and a blank line in it.
		const text = 'date,sample,note\r\n2019-07-01,p-1,"two\r\nlines"\r\n\r\n2019-07-02,p-1,ok';
		const { plan, files, imported, path } = await write(
			{
				name: 'notes.csv',
				columns: [DATE_COLUMN, SAMPLE_COLUMN, NOTE],
				rows: [],
				text,
				links: [{ sample: 'p-1' }]
			},
			'tall, "green"'
		);
		const after = dataText(files, path);
		expect(after).toBe(`${text}\r\n2026-12-17T11:36:12+0100,p-2,"tall, ""green"""`);
		// Header, two records for p-1: the new row is record 4 although it is on line 6.
		expect(plan).toMatchObject({ dataFiles: [{ rows: [{ row: 4, sample: 'p-2' }] }] });
		expect(readTable(new TextEncoder().encode(after))[3]).toEqual([
			'2026-12-17T11:36:12+0100',
			'p-2',
			'tall, "green"'
		]);
		expect(served(imported).find((o) => o.unit === 'p-2')).toMatchObject({
			value: 'tall, "green"',
			instant: '2026-12-17T10:36:12.000Z'
		});
	});

	it('works on a file without a sample column, placed by selectors only', async () => {
		const { files, imported, path } = await write(
			{
				name: 'notes.txt',
				columns: [DATE_COLUMN, NOTE],
				rows: [['2019-07-01', 'old']],
				links: [{ sample: 'p-1', rows: '2' }]
			},
			'new'
		);
		expect(dataText(files, path)).toBe(
			'date\tnote\n2019-07-01\told\n2026-12-17T11:36:12+0100\tnew\n'
		);
		expect(served(imported).map((o) => [o.unit, o.value])).toEqual([
			['p-1', 'old'],
			['p-2', 'new']
		]);
	});

	it('appends to a Windows-1252 file while the new text is ASCII, and refuses otherwise', async () => {
		const file = {
			name: 'notes.txt',
			columns: [DATE_COLUMN, SAMPLE_COLUMN, NOTE],
			rows: [],
			text: 'date\tsample\tnote\n2019-07-01\tp-1\tGröße\n',
			latin1: true,
			links: [{ sample: 'p-1' }]
		};
		const { imported } = await write(file, 'plain');
		expect(served(imported).map((o) => o.value)).toEqual(['Größe', 'plain']);
		await expect(write(file, 'Blüte')).rejects.toThrow(/not UTF-8/);
	});

	it('adds a Performer column, keeps how the table spells the path, copies the protocol', async () => {
		const { plan, files, imported } = await write(
			{
				name: 'notes.txt',
				columns: [DATE_COLUMN, SAMPLE_COLUMN, NOTE],
				rows: [['2019-07-01', 'p-1', 'old']],
				links: [{ sample: 'p-1' }]
			},
			'new',
			'Ada Field'
		);
		expect(plan).toMatchObject({
			assays: [{ path: assayPath('scoring'), addedRows: 1, addedPerformerColumn: true }]
		});
		const table = (await readAssayWorkbook(files.assays[0].content)).Tables[0];
		const cells = (row: number) =>
			Object.fromEntries(
				table.Headers.map((h, c) => [h.toString(), table.GetCellAt(c, row).toString()])
			);
		expect(table.RowCount).toBe(2);
		expect(cells(0)).toMatchObject({ Performer: '', 'Input [Sample Name]': 'p-1' });
		expect(cells(1)).toMatchObject({
			'Input [Sample Name]': 'p-2',
			Performer: 'Ada Field',
			'Protocol REF': 'scoring protocol',
			'Parameter [scoring device]': 'tablet',
			// A characteristic describes one sample: not copied.
			'Characteristic [plant vigour]': ''
		});
		const output = table.GetCellAt(
			table.Headers.findIndex((h) => h.isOutput),
			1
		).AsData;
		expect([output.FilePath, output.Selector]).toEqual(['notes.txt', 'row=3']);
		expect(served(imported).map((o) => [o.unit, o.value, o.collector])).toEqual([
			['p-1', 'old', null],
			['p-2', 'new', 'Ada Field']
		]);
	});

	it('reuses an existing Performer column and a path spelled from the root', async () => {
		const { plan, files, imported } = await write(
			{
				name: 'notes.txt',
				spelling: 'rooted',
				columns: [DATE_COLUMN, SAMPLE_COLUMN, NOTE],
				rows: [['2019-07-01', 'p-1', 'old']],
				links: [{ sample: 'p-1', collector: 'Ben Plot' }]
			},
			'new'
		);
		expect(plan).toMatchObject({ assays: [{ addedPerformerColumn: false }] });
		const table = (await readAssayWorkbook(files.assays[0].content)).Tables[0];
		const output = table.GetCellAt(
			table.Headers.findIndex((h) => h.isOutput),
			1
		).AsData;
		expect(output.FilePath).toBe(dataPath('scoring', 'notes.txt'));
		expect(served(imported).map((o) => [o.unit, o.collector])).toEqual([
			['p-1', 'Ben Plot'],
			['p-2', null]
		]);
	});
});
