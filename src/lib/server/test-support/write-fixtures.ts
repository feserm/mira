/** A small ARC as files, for the write path's tests: assay workbooks and data files as bytes (what
 *  the GitLab writer reads from git), the RO-Crate the ARC's CI would build from them (ARCtrl, plus
 *  the datamap's column descriptions, which ARCtrl cannot write), and the real Transform on top.
 *  Everything is invented. */
import {
	ARC,
	ArcAssay,
	ArcTable,
	CompositeCell,
	CompositeHeader,
	IOType,
	OntologyAnnotation
} from '@nfdi4plants/arctrl';
import { brapiId } from '$lib/server/brapi/ids';
import { transformRoCrate, type TransformResult } from '$lib/server/etl/transform';
import type { StagedDataFile } from '$lib/server/etl/observations';
import { readAssayWorkbook, writeAssayWorkbook } from '$lib/server/write/assay-workbook';
import { RFC7111, type ArcUnit, type AssayFile, type PlanResult } from '$lib/server/write/plan';
import { arcSpec, buildInvestigation } from './arc-fixtures';
import { addColumnDescriptors, type DatamapColumnSpec } from './datamap-fixtures';

export const ARC_ID = 7;

export interface WorldDataFile {
	/** File name inside the assay's dataset folder. */
	name: string;
	/** How the assay table spells the path: relative to the dataset folder (as ARCitect writes it)
	 *  or from the ARC's root. */
	spelling?: 'relative' | 'rooted';
	columns: DatamapColumnSpec[];
	/** Data rows, without the header. */
	rows: string[][];
	delimiter?: string;
	eol?: string;
	/** Whether the file ends with a line ending (default true). */
	finalEol?: boolean;
	/** The file's exact text, instead of one built from columns and rows. */
	text?: string;
	/** Encoding of `text` (default UTF-8). */
	latin1?: boolean;
	/** The assay rows linking samples to the file: the whole file, or `rows` ("2" or "2-4"). */
	links: { sample: string; rows?: string; collector?: string }[];
}

export interface WorldAssay {
	identifier: string;
	files: WorldDataFile[];
}

export interface World {
	studies: { identifier: string; samples: string[] }[];
	/** In investigation order. */
	assays: WorldAssay[];
}

export interface ArcFiles {
	assays: AssayFile[];
	dataFiles: StagedDataFile[];
}

export const dataPath = (assay: string, file: string) => `assays/${assay}/dataset/${file}`;
export const assayPath = (assay: string) => `assays/${assay}/isa.assay.xlsx`;

function fileText(file: WorldDataFile): string {
	if (file.text !== undefined) return file.text;
	const delimiter = file.delimiter ?? '\t';
	const eol = file.eol ?? '\n';
	const lines = [file.columns.map((c) => c.header ?? c.label), ...file.rows].map((cells) =>
		cells.join(delimiter)
	);
	return lines.join(eol) + (file.finalEol === false ? '' : eol);
}

const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

async function assayWorkbook(assay: WorldAssay): Promise<Uint8Array> {
	const rows = assay.files.flatMap((file) => file.links.map((link) => ({ file, link })));
	const withPerformer = rows.some(({ link }) => link.collector !== undefined);
	const table = ArcTable.init('Phenotyping');
	table.AddColumn(
		CompositeHeader.input(IOType.sample()),
		rows.map(({ link }) => CompositeCell.freeText(link.sample))
	);
	table.AddColumn(
		CompositeHeader.protocolREF(),
		rows.map(() => CompositeCell.freeText('scoring protocol'))
	);
	table.AddColumn(
		CompositeHeader.parameter(OntologyAnnotation.create('scoring device')),
		rows.map(() => CompositeCell.createTermFromString('tablet'))
	);
	table.AddColumn(
		CompositeHeader.characteristic(OntologyAnnotation.create('plant vigour')),
		rows.map(() => CompositeCell.createTermFromString('high'))
	);
	if (withPerformer) {
		table.AddColumn(
			CompositeHeader.performer(),
			rows.map(({ link }) => CompositeCell.freeText(link.collector ?? ''))
		);
	}
	table.AddColumn(
		CompositeHeader.output(IOType.data()),
		rows.map(({ file, link }) => {
			const path = file.spelling === 'rooted' ? dataPath(assay.identifier, file.name) : file.name;
			return CompositeCell.createDataFromString(
				link.rows ? `${path}#row=${link.rows}` : path,
				'text/tab-separated-values',
				link.rows ? RFC7111 : undefined
			);
		})
	);
	const arcAssay = ArcAssay.init(assay.identifier);
	arcAssay.AddTable(table);
	return writeAssayWorkbook(arcAssay);
}

/** The ARC's files before any write. */
export async function arcFiles(world: World): Promise<ArcFiles> {
	return {
		assays: await Promise.all(
			world.assays.map(async (a) => ({
				path: assayPath(a.identifier),
				content: await assayWorkbook(a)
			}))
		),
		dataFiles: world.assays.flatMap((a) =>
			a.files.map((f) => {
				const text = fileText(f);
				return {
					path: dataPath(a.identifier, f.name),
					content: f.latin1 ? latin1(text) : new TextEncoder().encode(text),
					error: null
				};
			})
		)
	};
}

/** The RO-Crate the ARC's CI builds from these files: studies and assays through ARCtrl, the
 *  datamap descriptions added to the data files' nodes. */
export async function ciCrate(world: World, files: ArcFiles): Promise<Record<string, unknown>> {
	const investigation = buildInvestigation(
		arcSpec({
			studies: world.studies.map((s) => ({
				identifier: s.identifier,
				title: s.identifier,
				materials: s.samples.map((sample) => ({
					source: `Seed of ${sample}`,
					genus: 'Hordeum',
					species: 'vulgare',
					sample
				}))
			}))
		})
	);
	for (const file of files.assays) investigation.AddAssay(await readAssayWorkbook(file.content));
	const crate = JSON.parse(ARC.fromArcInvestigation(investigation).ToROCrateJsonString(0));
	const graph = crate['@graph'] as Record<string, unknown>[];
	for (const assay of world.assays) {
		for (const file of assay.files) {
			addColumnDescriptors(graph, dataPath(assay.identifier, file.name), file.columns);
		}
	}
	return crate;
}

/** Extract's result run through the real Transform. */
export async function importArc(world: World, files: ArcFiles): Promise<TransformResult> {
	return transformRoCrate(await ciCrate(world, files), ARC_ID, files.dataFiles);
}

export const unitsOf = (r: TransformResult): ArcUnit[] =>
	r.studyObservationUnits.map((l) => ({
		sourceId: l.observationUnit.sourceId!,
		studySourceId: l.studySourceId
	}));

export const unitDbId = (sample: string) => brapiId(ARC_ID, 'observation_unit', sample);
export const studyDbId = (study: string) => brapiId(ARC_ID, 'study', study);
export function variableDbId(r: TransformResult, name: string): string {
	const variable = r.observationVariables.find((v) => v.observationVariableName === name);
	if (!variable) throw new Error(`no variable "${name}" in the import`);
	return brapiId(ARC_ID, 'observation_variable', variable.sourceId!);
}

/** The files after the plan's commit. */
export function applyPlan(files: ArcFiles, plan: PlanResult): ArcFiles {
	if (plan.kind !== 'write') return files;
	const data = new Map(plan.dataFiles.map((f) => [f.path, f.content]));
	const assays = new Map(plan.assays.map((a) => [a.path, a.content]));
	return {
		assays: files.assays.map((a) => ({ ...a, content: assays.get(a.path) ?? a.content })),
		dataFiles: files.dataFiles.map((f) => ({ ...f, content: data.get(f.path) ?? f.content }))
	};
}
