import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { transformRoCrate } from './transform';
import { compactTerm, parseObservationDate } from './observations';
import { parseDelimited, readTable, UnsupportedFormatError } from './tabular';
import { readDataFiles } from './datamap';
import { arcSpec, roCrate, type MaterialSpec } from '$lib/server/test-support/arc-fixtures';
import {
	addDatamap,
	DATE_COLUMN,
	PLANT_HEIGHT_COLUMN,
	SAMPLE_COLUMN,
	type DatamapColumnSpec,
	type DatamapSpec
} from '$lib/server/test-support/datamap-fixtures';

describe('parseDelimited / readTable', () => {
	it('detects tab, semicolon and comma from the header line', () => {
		expect(parseDelimited('a\tb\n1\t2')).toEqual([
			['a', 'b'],
			['1', '2']
		]);
		expect(parseDelimited('a;b\n1,5;2')).toEqual([
			['a', 'b'],
			['1,5', '2']
		]);
		expect(parseDelimited('a,b\n1,2')).toEqual([
			['a', 'b'],
			['1', '2']
		]);
	});

	it('handles RFC 4180 quoting, CRLF, a missing final newline and blank lines', () => {
		expect(parseDelimited('a,b\r\n"x, ""y""",2\r\n\r\n3,"multi\nline"')).toEqual([
			['a', 'b'],
			['x, "y"', '2'],
			['3', 'multi\nline']
		]);
	});

	it('strips a byte-order mark and falls back to Windows-1252 for non-UTF-8 bytes', () => {
		expect(readTable(Buffer.from('﻿a\tb\n1\t2'))[0]).toEqual(['a', 'b']);
		expect(readTable(Buffer.from([0x47, 0x72, 0xf6, 0xdf, 0x65, 0x0a, 0x31]))[0]).toEqual([
			'Größe'
		]);
	});

	it('rejects spreadsheet workbooks with a message saying so', () => {
		expect(() => readTable(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toThrow(
			UnsupportedFormatError
		);
	});
});

describe('compactTerm', () => {
	it.each([
		['https://bioregistry.io/NCIT:C25164', 'NCIT:C25164'],
		['https://bioregistry.io/EFO:EFO_0000683', 'EFO:0000683'],
		['http://purl.obolibrary.org/obo/AGRO_00000155', 'AGRO:00000155'],
		['http://purl.org/nfdi4plants/ontology/dpbo/DPBO_0000180', 'DPBO:0000180']
	])('%s -> %s', (iri, compact) => {
		expect(compactTerm(iri)).toBe(compact);
	});
});

describe('parseObservationDate', () => {
	it.each([
		['27.04.16', '2016-04-27T00:00:00.000Z'],
		['1.9.2016', '2016-09-01T00:00:00.000Z'],
		['2016-04-27', '2016-04-27T00:00:00.000Z'],
		['2016-04-27T10:30:00Z', '2016-04-27T10:30:00.000Z']
	])('reads %s', (raw, iso) => {
		expect(parseObservationDate(raw)?.toISOString()).toBe(iso);
	});

	it.each(['31.02.16', '04/27/2016', 'spring'])('rejects %s', (raw) => {
		expect(parseObservationDate(raw)).toBeUndefined();
	});
});

const PATH = 'assays/pheno/dataset/data.txt';
const TASSEL: DatamapColumnSpec = { label: 'tassel', header: 'Tassel', unitText: ';tassel' };
const LEAVES: DatamapColumnSpec = { label: 'adult leaf', header: 'V_Stage', type: 'integer' };

function crateWith(materials: MaterialSpec[], datamaps: Omit<DatamapSpec, 'path'>[]) {
	let crate = roCrate(
		arcSpec({
			studies: [{ identifier: 'S1', title: 'Field', materials }]
		})
	);
	const dataFiles = datamaps.map((spec, i) => {
		const added = addDatamap(crate, { path: i ? PATH.replace('data', `data${i}`) : PATH, ...spec });
		crate = added.crate;
		return added.dataFile;
	});
	return { crate, dataFiles };
}

const material = (sample: string): MaterialSpec => ({
	source: 'Seed-A',
	genus: 'Zea',
	species: 'mays',
	sample
});

describe('transformRoCrate: observations from the datamap', () => {
	beforeAll(() => {
		vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 500 }));
	});
	afterAll(() => vi.unstubAllGlobals());

	it('reads the datamap: columns, terms, units, types and the samples linked to the file', () => {
		const { crate } = crateWith(
			[material('P-1')],
			[{ columns: [DATE_COLUMN, PLANT_HEIGHT_COLUMN], rows: [], samples: [{ name: 'P-1' }] }]
		);
		expect(readDataFiles(crate)).toEqual([
			{
				path: PATH,
				sha256: undefined,
				encodingFormat: undefined,
				columns: [
					expect.objectContaining({ col: 1, label: 'Date', header: 'date' }),
					expect.objectContaining({
						col: 2,
						label: 'plant height',
						header: 'Plant_Height',
						term: 'https://bioregistry.io/TO:0000207',
						unitText: 'centimeter',
						dataType: 'https://bioregistry.io/NCIT:C48150'
					})
				],
				samples: [{ sampleName: 'P-1', rows: undefined }]
			}
		]);
	});

	it('makes every non-context column a variable, with or without a term, and normalises the values', async () => {
		const { crate, dataFiles } = crateWith(
			[material('P-1'), material('P-2')],
			[
				{
					columns: [DATE_COLUMN, PLANT_HEIGHT_COLUMN, TASSEL, LEAVES, SAMPLE_COLUMN],
					rows: [
						['27.04.16', '11,5', 'Tassel', '3', 'P-1'],
						['27.04.16', 'NA', 'NA', '', 'P-2'],
						['01.05.16', '20', '0', '4', 'P-2']
					],
					samples: [{ name: 'P-1' }, { name: 'P-2' }]
				}
			]
		);
		const r = await transformRoCrate(crate, 7, dataFiles);

		expect(r.observationVariables.map((v) => v.observationVariableName).sort()).toEqual([
			'Plant_Height',
			'Tassel',
			'V_Stage'
		]);
		expect(r.scales).toContainEqual(
			expect.objectContaining({
				dataType: 'Nominal',
				validValues: { categories: [{ value: 'tassel', label: 'tassel' }] }
			})
		);
		expect(r.scales).toContainEqual(
			expect.objectContaining({ dataType: 'Numerical', units: 'centimeter' })
		);
		expect(r.methods).toEqual([expect.objectContaining({ methodName: 'Not described' })]);
		expect(r.traits).toContainEqual(
			expect.objectContaining({ traitName: 'plant height', traitPui: PLANT_HEIGHT_COLUMN.term })
		);

		const values = r.observations.map((o) => [
			o.observationUnitSourceId,
			r.observationVariables.find((v) => v.sourceId === o.observationVariableSourceId)!
				.observationVariableName,
			o.observationTimestamp?.toISOString().slice(0, 10),
			o.value
		]);
		// NA and empty cells are no observation; "0" is not a tassel category and is reported.
		expect(values).toEqual([
			['P-1', 'Plant_Height', '2016-04-27', '11.5'],
			['P-1', 'Tassel', '2016-04-27', 'tassel'],
			['P-1', 'V_Stage', '2016-04-27', '3'],
			['P-2', 'Plant_Height', '2016-05-01', '20'],
			['P-2', 'V_Stage', '2016-05-01', '4']
		]);
		expect(r.report.dataFiles[0].warnings).toEqual([
			'1 values skipped, Tassel: not one of the scale categories (e.g. "0")'
		]);
		expect(r.studyObservationVariables).toHaveLength(3);
	});

	it('takes the row selector of the RO-Crate over the sample-name column', async () => {
		const { crate, dataFiles } = crateWith(
			[material('P-1'), material('P-2')],
			[
				{
					columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN],
					// Row 2 (the first data row) says P-2, but the RO-Crate assigns it to P-1.
					rows: [
						['10', 'P-2'],
						['20', 'P-2']
					],
					samples: [{ name: 'P-1', rows: '2' }, { name: 'P-2' }]
				}
			]
		);
		const r = await transformRoCrate(crate, 7, dataFiles);
		expect(r.observations.map((o) => [o.observationUnitSourceId, o.value])).toEqual([
			['P-1', '10'],
			['P-2', '20']
		]);
		expect(r.report.dataFiles[0].matchedBy).toEqual({
			rowSelector: 1,
			sampleName: 1,
			sampleNameWithoutToken: 0
		});
	});

	it('matches a sample name that leaves out one consistent segment, and skips and reports the rest', async () => {
		const { crate, dataFiles } = crateWith(
			[material('ZEA 851-2016-2-1'), material('ZEA 851-2016-2-2'), material('B73-2016-1-1')],
			[
				{
					columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN],
					rows: [
						['1', 'ZEA 851-2-1'],
						['2', 'ZEA 851-2-2'],
						['3', 'ZEA 851-2016-2-1'],
						['4', 'Unknown-9-9'],
						['5', ''],
						['6', 'B73-1-1']
					],
					samples: [
						{ name: 'ZEA 851-2016-2-1' },
						{ name: 'ZEA 851-2016-2-2' },
						{ name: 'B73-2016-1-1' }
					]
				}
			]
		);
		const r = await transformRoCrate(crate, 7, dataFiles);
		expect(r.observations.map((o) => [o.observationUnitSourceId, o.value])).toEqual([
			['ZEA 851-2016-2-1', '1'],
			['ZEA 851-2016-2-2', '2'],
			['ZEA 851-2016-2-1', '3'],
			['B73-2016-1-1', '6']
		]);
		const report = r.report.dataFiles[0];
		expect(report).toMatchObject({
			rows: 6,
			observations: 4,
			droppedToken: '2016',
			matchedBy: { rowSelector: 0, sampleName: 1, sampleNameWithoutToken: 3 }
		});
		expect(report.skippedRows).toEqual([
			{ reason: 'sample name is not a sample of this assay', count: 1, examples: ['Unknown-9-9'] },
			{ reason: 'empty sample name', count: 1, examples: ['row 6'] }
		]);
	});

	it('does not match by a segment that differs from the rest of the file, nor when it is ambiguous', async () => {
		const { crate, dataFiles } = crateWith(
			[
				material('A-2016-1'),
				material('A-2016-2'),
				material('B-x-1'),
				material('C-1-1'),
				material('C-2-1')
			],
			[
				{
					columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN],
					rows: [
						['1', 'A-1'],
						['2', 'A-2'],
						['3', 'B-1'], // would need leaving out "x", not "2016"
						['4', 'C-1'] // C-1-1 and C-2-1 both give C-1
					],
					samples: ['A-2016-1', 'A-2016-2', 'B-x-1', 'C-1-1', 'C-2-1'].map((name) => ({ name }))
				}
			]
		);
		const r = await transformRoCrate(crate, 7, dataFiles);
		expect(r.observations.map((o) => o.value)).toEqual(['1', '2']);
		expect(r.report.dataFiles[0].skippedRows.map((s) => s.reason)).toEqual([
			'sample name matches only by leaving out an inconsistent segment',
			'sample name matches several samples of the assay'
		]);
	});

	it('skips a column whose header differs from the datamap, rather than import it as the wrong variable', async () => {
		const { crate, dataFiles } = crateWith(
			[material('P-1')],
			[
				{
					columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN],
					rows: [['10', 'P-1']],
					samples: [{ name: 'P-1' }]
				}
			]
		);
		dataFiles[0].content = Buffer.from('Leaf_Width\tsample\r\n10\tP-1');
		const r = await transformRoCrate(crate, 7, dataFiles);
		expect(r.observations).toEqual([]);
		expect(r.report.dataFiles[0].warnings).toContain(
			'column 1 is "Leaf_Width" in the file but "Plant_Height" in the datamap; skipped'
		);
	});

	it('treats one column described in several datamaps as one variable, and reports a term only some give', async () => {
		const leafNumber = { label: 'leaf number', header: 'Growth.Stage', type: 'float' as const };
		const { crate, dataFiles } = crateWith(
			[material('P-1'), material('P-2')],
			[
				{ columns: [leafNumber, SAMPLE_COLUMN], rows: [['5', 'P-1']], samples: [{ name: 'P-1' }] },
				{
					columns: [{ ...leafNumber, term: 'https://bioregistry.io/TO:0000241' }, SAMPLE_COLUMN],
					rows: [['6', 'P-2']],
					samples: [{ name: 'P-2' }]
				}
			]
		);
		const r = await transformRoCrate(crate, 7, dataFiles);
		expect(r.observationVariables).toHaveLength(1);
		expect(new Set(r.observations.map((o) => o.observationVariableSourceId)).size).toBe(1);
		expect(r.traits).toEqual([
			expect.objectContaining({ traitPui: 'https://bioregistry.io/TO:0000241' })
		]);
		expect(r.report.warnings).toEqual([
			'"leaf number" has the term TO:0000241 in 1 of 2 datamap columns; the others have none. Imported as one variable with that term.'
		]);
	});

	it('reports files that were not downloaded or cannot be read, and produces no variables from them', async () => {
		const { crate, dataFiles } = crateWith(
			[material('P-1')],
			[
				{ columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN], rows: [], samples: [{ name: 'P-1' }] },
				{ columns: [PLANT_HEIGHT_COLUMN, SAMPLE_COLUMN], rows: [], samples: [{ name: 'P-1' }] }
			]
		);
		const r = await transformRoCrate(crate, 7, [
			{ ...dataFiles[0], content: null, error: 'not found on branch main' },
			{ ...dataFiles[1], content: Buffer.from([0x50, 0x4b, 0x03, 0x04]) }
		]);
		expect(r.observationVariables).toEqual([]);
		expect(r.report.dataFiles.map((f) => f.error)).toEqual([
			'not found on branch main',
			expect.stringContaining('not supported yet')
		]);
	});
});
