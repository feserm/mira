/**
 * The batch planner of `POST /observations` (docs/write-back-plan.md W6, ADR 0007 sections 1, 2, 4
 * and 5): given what a client posted and what the ARC holds at the head of its default branch, it
 * decides which rows go into which data file and which assay table, and the outcome of every posted
 * observation. Pure: no database, no GitLab. The GitLab writer (W7) runs it inside the per-ARC lock
 * on the files it has just read, and commits what it returns.
 *
 * **The writer writes what the reader reads.** Existing observations, columns, scales and record
 * counts all come from the ETL reader (`buildObservations`), and every appended row is placed by a
 * `row=N` selector in the assay table, so the next import reads back exactly the posted
 * observations. plan.test.ts proves it by running Transform on the result.
 *
 * Inputs and their roles:
 *   - the stored RO-Crate gives the **datamap** (which file has which column). Its processes may be
 *     one CI run behind git, so the sample-to-file links are rebuilt from the **assay workbooks as
 *     they are now** (`withCurrentProcesses`). Otherwise a second export arriving before the ARC's CI
 *     has rebuilt the crate would not see the first export's rows and would append them again.
 *   - the **data files** as they are now: every observation in them is a possible repeat.
 *   - the **units** of the ARC (sourceId = sample name, and their study), as Load stored them.
 *
 * Per observation:
 *   1. The unit by its DbId; a `studyDbId`, when given, must be the unit's study.
 *   2. The variable by its DbId, among the variable columns of the datamap.
 *   3. The timestamp must be one the reader parses; it is written as sent.
 *   4. The value is normalized as the reader would (an empty value or one outside a category list is
 *      rejected; the datamap has no numeric ranges to check).
 *   5. The key `(unit, variable, instant)` against the ARC and the batch so far: the same value is a
 *      no-op, another value a conflict (ADR section 2).
 *   6. A variable that holds **one value** per unit (`single`, GridScore's `traitMType`, ADR 0007
 *      section 12): the posted value replaces every other value of that unit and variable in the
 *      ARC, whose cells are emptied. A posted value older than one the ARC or the batch already has
 *      for that unit and variable is rejected (`outdated`) instead.
 *   7. Routing (ADR section 4): the data files with a column for the variable that can be written
 *      (readable, a date column, an assay table with a `Sample Name` input referencing the file);
 *      among them the files already linked to samples of the unit's study, if any; then the last
 *      assay in investigation order. Every choice between several files is reported.
 *
 * New rows: one per `(file, unit, instant, collector)`, its other cells empty, appended with the
 * file's own delimiter and line ending. The assay table that references the file gets one row per
 * new data row: the unit's sample as input, `<file>#row=N` as output, the collector as Performer
 * (the column is added, empty for old rows, when it is missing). The rest of that row is copied from
 * the table's last row for the file (protocol, parameters, components), except characteristics,
 * factors and comments, which describe a particular sample and are left empty.
 *
 * Replaced values: their cells are emptied in place (`clearCells`), every other byte of the file
 * stays, and the row stays, so that no `row=N` selector moves. Its assay-table row is left too: a row
 * with no value is read as no observation.
 *
 * Errors: a row-level problem rejects that observation only (outcome `rejected`). A problem that
 * makes the batch unsafe to write (a data file that could not be read, so repeats cannot be ruled
 * out; a variable no data file can take; a workbook ARCtrl cannot read) throws `BatchRejected`.
 */
import {
	ARC,
	ArcInvestigation,
	CompositeCell,
	CompositeHeader,
	IOType,
	type ArcAssay,
	type ArcTable
} from '@nfdi4plants/arctrl';
import { brapiId } from '$lib/server/brapi/ids';
import { readDataFiles } from '$lib/server/etl/datamap';
import {
	buildObservations,
	normalizeValue,
	observationSourceId,
	parseObservationDate,
	type DataFileLayout,
	type ScaleSpec,
	type StagedDataFile
} from '$lib/server/etl/observations';
import { detectDelimiter, parseDelimitedRecords, readTable } from '$lib/server/etl/tabular';
import { readAssayWorkbook, writeAssayWorkbook } from './assay-workbook';

/** One observation as a client posts it (the fields the planner uses). */
export interface PostedObservation {
	observationUnitDbId?: string | null;
	observationVariableDbId?: string | null;
	studyDbId?: string | null;
	value?: string | null;
	observationTimeStamp?: string | null;
	collector?: string | null;
	/** The variable holds one value per unit: this one replaces the others (ADR 0007 section 12). */
	single?: boolean;
}

/** An observation unit of the ARC: its sourceId (the sample name) and its study's sourceId. */
export interface ArcUnit {
	sourceId: string;
	studySourceId: string;
}

/** An `isa.assay.xlsx` as stored in the repository. */
export interface AssayFile {
	/** Repository path, e.g. `assays/phenotyping/isa.assay.xlsx`. */
	path: string;
	content: Uint8Array;
}

export interface PlanInput {
	arcId: number;
	/** The ARC's RO-Crate (JSON-LD) as last imported: the source of the datamap. */
	rawRoCrate: unknown;
	/** Every data file the datamap describes, as at the head of the default branch. */
	dataFiles: StagedDataFile[];
	/** Every assay workbook of the ARC, as at the head, **in investigation order**. */
	assays: AssayFile[];
	units: ArcUnit[];
	observations: PostedObservation[];
}

export type RejectReason =
	| 'unknown-unit'
	| 'study-mismatch'
	| 'unknown-variable'
	| 'invalid-timestamp'
	| 'invalid-value'
	| 'conflict'
	| 'outdated';

export type ObservationOutcome =
	| {
			/** Appended by this plan (also for a repeat of an observation earlier in the batch). */
			status: 'created';
			observationDbId: string;
			path: string;
			row: number;
	  }
	| {
			/** Already in the ARC with the same value: nothing to write. */
			status: 'exists';
			observationDbId: string;
			path: string;
			row: number;
	  }
	| { status: 'rejected'; reason: RejectReason; message: string };

export interface DataFileChange {
	path: string;
	/** The whole new content: the old bytes, the emptied cells, and the appended rows. */
	content: Uint8Array;
	/** The appended rows, by record number (the header is record 1). */
	rows: { row: number; sample: string; timestamp: string; collector?: string }[];
	/** The values replaced by this plan, emptied in place: record number and 1-based column. */
	cleared: { row: number; col: number }[];
}

/** A value of the ARC that a posted one replaces (ADR 0007 section 12). */
export interface ReplacedValue {
	unit: string;
	/** The variable's name. */
	variable: string;
	value: string;
	/** As the reader parsed it; undefined for a row without a readable date. */
	instant?: Date;
	path: string;
	row: number;
}

export interface AssayChange {
	path: string;
	identifier: string;
	content: Uint8Array;
	addedRows: number;
	addedPerformerColumn: boolean;
}

/** A variable with several possible data files, and the one chosen (ADR section 4, step 3). */
export interface TieBreak {
	variable: string;
	study: string;
	candidates: string[];
	chosen: string;
}

export interface PlanReport {
	tieBreaks: TieBreak[];
	warnings: string[];
	/** The values of the ARC that this plan replaces. */
	replaced: ReplacedValue[];
}

export type PlanResult =
	| {
			kind: 'write';
			/** One per posted observation, in the posted order. */
			outcomes: ObservationOutcome[];
			dataFiles: DataFileChange[];
			assays: AssayChange[];
			report: PlanReport;
	  }
	| { kind: 'nothing-to-do'; outcomes: ObservationOutcome[]; report: PlanReport };

/** The batch cannot be written safely; nothing may be committed. */
export class BatchRejected extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BatchRejected';
	}
}

/** RFC 7111, the selector format of `row=` and `col=` fragments. */
export const RFC7111 = 'https://datatracker.ietf.org/doc/html/rfc7111';

/* --- current sample links ------------------------------------------------------------------- */

type Node = Record<string, unknown>;
const typesOf = (node: Node) => [node['@type']].flat();

/**
 * The stored crate with its assay processes as the given workbooks define them now. ARCtrl turns
 * the workbooks into processes the way the ARC's CI does; a process with the same `@id` replaces
 * the stored one, new ones are added, and the nodes they point to are added when missing. Stored
 * processes ARCtrl no longer produces (rows deleted since the last import, study tables) stay: an
 * extra link to a sample is harmless, a missing one would hide existing observations.
 */
export function withCurrentProcesses(rawRoCrate: unknown, assays: ArcAssay[]): Node {
	const crate = (rawRoCrate ?? {}) as Node;
	const stored = Array.isArray(crate['@graph']) ? (crate['@graph'] as Node[]) : [];
	if (assays.length === 0) return crate;

	const investigation = ArcInvestigation.init('mira-write-plan');
	investigation.Title = 'mira-write-plan';
	for (const assay of assays) investigation.AddAssay(assay.Copy());
	const fresh = JSON.parse(ARC.fromArcInvestigation(investigation).ToROCrateJsonString(0))[
		'@graph'
	] as Node[];

	const graph = new Map(stored.map((node) => [node['@id'] as string, node]));
	for (const node of fresh) {
		const id = node['@id'] as string;
		if (typesOf(node).includes('LabProcess') || !graph.has(id)) graph.set(id, node);
	}
	return { ...crate, '@graph': [...graph.values()] };
}

/* --- assay tables --------------------------------------------------------------------------- */

type Cell = ReturnType<typeof CompositeCell.freeText>;

interface Owner {
	assayIndex: number;
	assay: ArcAssay;
	table: ArcTable;
	/** The table's last row whose output is this file: the template for new rows. */
	templateRow: number;
	/** How the table spells the file (relative to the dataset folder or from the root). */
	spelling: string;
	format?: string;
}

const SAMPLE_INPUT = CompositeHeader.input(IOType.sample()).toString();

/** Which assay table appends rows for each data file: the last table (of the last assay in
 *  investigation order) whose Data output resolves to the file and whose input is a sample. */
function findOwners(assays: ArcAssay[], warnings: string[]): Map<string, Owner> {
	const owners = new Map<string, Owner>();
	const referencedBy = new Map<string, Set<string>>();
	assays.forEach((assay, assayIndex) => {
		for (const table of assay.Tables) {
			const headers = table.Headers;
			const out = headers.findIndex((h) => h.isOutput && h.IsDataColumn);
			const input = headers.findIndex((h) => h.isInput);
			if (out < 0 || input < 0) continue;
			const sampleInput = headers[input].toString() === SAMPLE_INPUT;
			for (let row = 0; row < table.RowCount; row++) {
				// ARCtrl keeps tables dense: every row has a cell in every column.
				const cell = table.GetCellAt(out, row);
				if (!cell.isData) continue;
				const data = cell.AsData;
				if (!data.FilePath) continue;
				// ARCtrl's own rule: relative to the assay's dataset folder unless rooted.
				const path = data.GetAbsolutePathForAssay(assay.Identifier);
				referencedBy.set(
					path,
					(referencedBy.get(path) ?? new Set()).add(`${assay.Identifier}/${table.Name}`)
				);
				if (!sampleInput) continue;
				owners.set(path, {
					assayIndex,
					assay,
					table,
					templateRow: row,
					spelling: data.FilePath,
					format: data.Format
				});
			}
		}
	});
	for (const [path, tables] of referencedBy) {
		if (tables.size > 1 && owners.has(path)) {
			const owner = owners.get(path)!;
			warnings.push(
				`${path} is the output of several assay tables (${[...tables].join(', ')}); new rows go to ${owner.assay.Identifier}/${owner.table.Name}`
			);
		}
	}
	return owners;
}

/** Appends one row per data row to the owner's table. Returns whether a Performer column was added. */
function appendAssayRows(
	owner: Owner,
	rows: { row: number; sample: string; collector?: string }[]
): boolean {
	const { table } = owner;
	const addedPerformer = !table.Headers.some((h) => h.isPerformer);
	if (addedPerformer) {
		table.AddColumnFill(CompositeHeader.performer(), CompositeCell.freeText(''));
	}
	const headers = table.Headers;
	const template = table.GetRow(owner.templateRow, true);
	for (const { row, sample, collector } of rows) {
		const cells: Cell[] = headers.map((header, c) => {
			if (header.isInput) return CompositeCell.freeText(sample);
			if (header.isOutput) {
				return CompositeCell.createDataFromString(
					`${owner.spelling}#row=${row}`,
					owner.format,
					RFC7111
				);
			}
			if (header.isPerformer) return CompositeCell.freeText(collector ?? '');
			if (header.isCharacteristic || header.isFactor || header.isComment) {
				return template[c].GetEmptyCell();
			}
			return template[c].Copy();
		});
		table.AddRow(cells);
	}
	return addedPerformer;
}

/* --- data files ----------------------------------------------------------------------------- */

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeText(bytes: Uint8Array): { text: string; isUtf8: boolean } {
	try {
		return { text: utf8.decode(bytes), isUtf8: true };
	} catch {
		return { text: new TextDecoder('windows-1252').decode(bytes), isUtf8: false };
	}
}

/** RFC 4180 quoting, only where the reader's parser needs it. */
function quoteCell(value: string, delimiter: string): string {
	return value.includes(delimiter) || /["\r\n]/.test(value)
		? `"${value.replace(/"/g, '""')}"`
		: value;
}

interface NewRow {
	sample: string;
	timestamp: string;
	collector?: string;
	cells: Map<number, string>;
	row?: number;
}

/** The file with the rows appended, numbered with the reader's own parser (records, not lines). */
function appendDataRows(
	path: string,
	content: Uint8Array,
	layout: DataFileLayout,
	rows: NewRow[]
): Uint8Array {
	const { text, isUtf8 } = decodeText(content);
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const delimiter = detectDelimiter(body);
	const eol = body.match(/\r\n|\n|\r/)?.[0] ?? '\n';
	const width = Math.max(layout.header.length, ...rows.flatMap((r) => [...r.cells.keys()]));

	const lines = rows.map((r, i) => {
		r.row = layout.records + i + 1;
		const cells = Array.from({ length: width }, (_, c) => r.cells.get(c + 1) ?? '');
		return cells.map((cell) => quoteCell(cell, delimiter)).join(delimiter);
	});
	const endsWithEol = /[\r\n]$/.test(body);
	const appended =
		(body.length > 0 && !endsWithEol ? eol : '') + lines.join(eol) + (endsWithEol ? eol : '');
	if (!isUtf8 && [...appended].some((c) => c.charCodeAt(0) > 0x7f)) {
		throw new BatchRejected(
			`${path} is not UTF-8 and the new rows contain characters outside ASCII; save the file as UTF-8 first`
		);
	}
	const added = new TextEncoder().encode(appended);
	const result = new Uint8Array(content.length + added.length);
	result.set(content);
	result.set(added, content.length);

	// The reader must find the old records unchanged and the new ones where the selectors say.
	const table = readTable(result);
	const expected = rows.map((r) =>
		Array.from({ length: width }, (_, c) => r.cells.get(c + 1) ?? '')
	);
	const got = table.slice(layout.records);
	if (
		table.length !== layout.records + rows.length ||
		JSON.stringify(got) !== JSON.stringify(expected)
	) {
		throw new Error(
			`${path}: the appended rows do not read back as written (the file may end inside a quoted cell)`
		);
	}
	return result;
}

/**
 * The file with the given cells emptied: the bytes of each cell (its quotes too) are removed, every
 * other byte stays. Records keep their numbers, so no `row=N` selector moves; a record that would be
 * left blank (and so dropped by the reader, renumbering the ones after it) refuses the batch.
 */
function clearCells(
	path: string,
	content: Uint8Array,
	cells: { row: number; col: number }[]
): Uint8Array {
	const { text, isUtf8 } = decodeText(content);
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	const lead = text.length - body.length;
	// The decoder drops a UTF-8 byte order mark; it is still in the bytes.
	const bom = isUtf8 && content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? 3 : 0;
	const encoder = new TextEncoder();
	const byteAt = (i: number) =>
		bom + (isUtf8 ? encoder.encode(text.slice(0, lead + i)).length : lead + i);

	const records = parseDelimitedRecords(body, detectDelimiter(body));
	const expected = records.map((r) => [...r.cells]);
	const spans: [number, number][] = [];
	for (const { row, col } of cells) {
		const span = records[row - 1]?.spans[col - 1];
		if (!span) throw new Error(`${path}: row ${row} has no column ${col} to empty`);
		expected[row - 1][col - 1] = '';
		if (span[1] > span[0]) spans.push(span);
	}
	spans.sort((a, b) => a[0] - b[0]);

	const parts: Uint8Array[] = [];
	let from = 0;
	for (const [start, end] of spans) {
		parts.push(content.subarray(from, byteAt(start)));
		from = byteAt(end);
	}
	parts.push(content.subarray(from));
	const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		result.set(part, at);
		at += part.length;
	}

	const table = readTable(result);
	if (table.length !== records.length) {
		throw new BatchRejected(
			`${path}: replacing a value would leave a row with no cells, which would renumber the rows after it`
		);
	}
	if (JSON.stringify(table) !== JSON.stringify(expected)) {
		throw new Error(`${path}: the emptied cells do not read back as intended`);
	}
	return result;
}

/* --- the plan ------------------------------------------------------------------------------- */

interface Column {
	layout: DataFileLayout;
	col: number;
	scale: ScaleSpec;
}

const trimmed = (value: string | null | undefined) =>
	typeof value === 'string' ? value.trim() : '';

export async function planBatch(input: PlanInput): Promise<PlanResult> {
	const { arcId } = input;
	const report: PlanReport = { tieBreaks: [], warnings: [], replaced: [] };

	const assays: ArcAssay[] = [];
	for (const file of input.assays) {
		try {
			assays.push(await readAssayWorkbook(file.content));
		} catch (e) {
			throw new BatchRejected(`${file.path} cannot be read: ${(e as Error).message}`);
		}
	}
	const assayPath = new Map(assays.map((a, i) => [a, input.assays[i].path]));

	const files = readDataFiles(withCurrentProcesses(input.rawRoCrate, assays));
	const staged = new Map(input.dataFiles.map((f) => [f.path, f]));
	for (const file of files) {
		if (!staged.get(file.path)?.content) {
			throw new BatchRejected(
				`the data file ${file.path} could not be read (${staged.get(file.path)?.error ?? 'not provided'}), so observations already in it cannot be recognized`
			);
		}
	}

	const unitsBySample = new Map(input.units.map((u) => [u.sourceId, u]));
	const read = buildObservations(
		arcId,
		files,
		input.dataFiles,
		new Map(input.units.map((u) => [u.sourceId, { studySourceId: u.studySourceId }]))
	);

	// Lookups by DbId, as clients hold them.
	const unitsById = new Map(
		input.units.map((u) => [brapiId(arcId, 'observation_unit', u.sourceId), u])
	);
	const columnsByVariable = new Map<string, Column[]>();
	for (const layout of read.layouts) {
		for (const v of layout.variables) {
			const list = columnsByVariable.get(v.variableSourceId) ?? [];
			list.push({ layout, col: v.col, scale: v.scale });
			columnsByVariable.set(v.variableSourceId, list);
		}
	}
	const variablesById = new Map(
		[...columnsByVariable.keys()].map((v) => [brapiId(arcId, 'observation_variable', v), v])
	);
	const variableName = new Map(
		read.observationVariables.map((v) => [v.sourceId!, v.observationVariableName])
	);

	const keyOf = (unit: string, variable: string, instant: Date) =>
		`${unit}\u0000${variable}\u0000${instant.toISOString()}`;
	const existing = new Map<
		string,
		{ value: string; sourceId: string; path: string; row: number }
	>();
	for (const o of read.observations) {
		if (!o.observationTimestamp) continue;
		const info = o.additionalInfo as { sourceFile: string; sourceRow: number };
		existing.set(
			keyOf(o.observationUnitSourceId, o.observationVariableSourceId, o.observationTimestamp),
			{
				value: o.value ?? '',
				sourceId: o.sourceId!,
				path: info.sourceFile,
				row: info.sourceRow
			}
		);
	}

	// Every value of the ARC by unit and variable, for the variables that hold one (ADR section 12).
	const pairOf = (unit: string, variable: string) => `${unit}\u0000${variable}`;
	const valuesOfPair = new Map<
		string,
		{ value: string; instant?: Date; path: string; row: number }[]
	>();
	for (const o of read.observations) {
		const info = o.additionalInfo as { sourceFile: string; sourceRow: number };
		const pair = pairOf(o.observationUnitSourceId, o.observationVariableSourceId);
		const list = valuesOfPair.get(pair) ?? [];
		list.push({
			value: o.value ?? '',
			instant: o.observationTimestamp ?? undefined,
			path: info.sourceFile,
			row: info.sourceRow
		});
		valuesOfPair.set(pair, list);
	}
	const layoutByPath = new Map(read.layouts.map((l) => [l.path, l]));

	// Which files can take new rows, and which studies' samples each is linked to.
	const owners = findOwners(assays, report.warnings);
	const studiesOf = new Map(
		files.map((f) => [
			f.path,
			new Set(
				f.samples
					.map((s) => unitsBySample.get(s.sampleName)?.studySourceId)
					.filter((s): s is string => !!s)
			)
		])
	);
	const unwritable = (layout: DataFileLayout): string | undefined => {
		if (layout.error) return layout.error;
		if (layout.dateCol === undefined) return 'it has no date column to hold the timestamp';
		if (!owners.has(layout.path)) {
			return 'no assay table with a Sample Name input has it as output';
		}
		return undefined;
	};

	const routes = new Map<string, Column>();
	const route = (variable: string, study: string): Column => {
		const cacheKey = `${variable}\u0000${study}`;
		const cached = routes.get(cacheKey);
		if (cached) return cached;
		const all = columnsByVariable.get(variable)!;
		const writable = all.filter((c) => !unwritable(c.layout));
		if (writable.length === 0) {
			const why = all.map((c) => `${c.layout.path}: ${unwritable(c.layout)}`).join('; ');
			throw new BatchRejected(
				`no data file can take observations of "${variableName.get(variable) ?? variable}" (${why})`
			);
		}
		const linked = writable.filter((c) => studiesOf.get(c.layout.path)?.has(study));
		const candidates = linked.length > 0 ? linked : writable;
		// The last assay in investigation order; within one assay, the last path.
		const ordered = [...candidates].sort(
			(a, b) =>
				owners.get(a.layout.path)!.assayIndex - owners.get(b.layout.path)!.assayIndex ||
				a.layout.path.localeCompare(b.layout.path)
		);
		const chosen = ordered[ordered.length - 1];
		if (ordered.length > 1) {
			report.tieBreaks.push({
				variable: variableName.get(variable) ?? variable,
				study,
				candidates: ordered.map((c) => c.layout.path),
				chosen: chosen.layout.path
			});
		}
		routes.set(cacheKey, chosen);
		return chosen;
	};

	// The latest valid time posted for each unit and variable that holds one value: it wins.
	const valid = (o: PostedObservation) => {
		const unit = unitsById.get(trimmed(o.observationUnitDbId));
		const variable = variablesById.get(trimmed(o.observationVariableDbId));
		const timestamp = trimmed(o.observationTimeStamp);
		const instant = timestamp ? parseObservationDate(timestamp) : undefined;
		if (!unit || !variable || !instant) return undefined;
		const value = normalizeValue(o.value ?? '', columnsByVariable.get(variable)![0].scale);
		return 'value' in value ? { pair: pairOf(unit.sourceId, variable), instant } : undefined;
	};
	const latestPosted = new Map<string, number>();
	for (const o of input.observations) {
		const v = o.single ? valid(o) : undefined;
		if (!v) continue;
		latestPosted.set(v.pair, Math.max(latestPosted.get(v.pair) ?? -Infinity, v.instant.getTime()));
	}

	// The ARC's cells this plan empties, by file: record number -> columns.
	const clears = new Map<string, Map<number, Set<number>>>();
	const replacedSeen = new Set<string>();
	const replaceOthers = (unit: string, variable: string, instant: Date) => {
		for (const v of valuesOfPair.get(pairOf(unit, variable)) ?? []) {
			if (v.instant?.getTime() === instant.getTime()) continue;
			const seenKey = `${v.path}\u0000${v.row}\u0000${variable}`;
			if (replacedSeen.has(seenKey)) continue;
			replacedSeen.add(seenKey);
			report.replaced.push({ unit, variable: variableName.get(variable) ?? variable, ...v });
			const rows = clears.get(v.path) ?? new Map<number, Set<number>>();
			clears.set(v.path, rows);
			const cols = rows.get(v.row) ?? new Set<number>();
			rows.set(v.row, cols);
			// Every column of the file for this variable: the reader keeps the first of several.
			for (const c of layoutByPath.get(v.path)!.variables) {
				if (c.variableSourceId === variable) cols.add(c.col);
			}
		}
	};

	const outcomes: ObservationOutcome[] = [];
	const inBatch = new Map<string, { value: string; index: number }>();
	const newRows = new Map<string, Map<string, NewRow>>(); // path -> group key -> row
	const pending: { index: number; path: string; group: NewRow; sourceId: string }[] = [];

	input.observations.forEach((o, index) => {
		const reject = (reason: RejectReason, message: string) => {
			outcomes[index] = { status: 'rejected', reason, message };
		};
		const unit = unitsById.get(trimmed(o.observationUnitDbId));
		if (!unit) return reject('unknown-unit', 'observationUnitDbId is not a unit of this ARC');
		const studyDbId = trimmed(o.studyDbId);
		if (studyDbId && studyDbId !== brapiId(arcId, 'study', unit.studySourceId)) {
			return reject('study-mismatch', 'the unit does not belong to studyDbId');
		}
		const variable = variablesById.get(trimmed(o.observationVariableDbId));
		if (!variable) {
			return reject(
				'unknown-variable',
				'observationVariableDbId is not a column of any datamap of this ARC'
			);
		}
		const timestamp = trimmed(o.observationTimeStamp);
		const instant = timestamp ? parseObservationDate(timestamp) : undefined;
		if (!instant) {
			return reject(
				'invalid-timestamp',
				'observationTimeStamp is missing or not an ISO 8601 date or datetime'
			);
		}
		const scale = columnsByVariable.get(variable)![0].scale;
		const normalized = normalizeValue(o.value ?? '', scale);
		if ('missing' in normalized) return reject('invalid-value', 'the value is empty');
		if ('invalid' in normalized) {
			return reject('invalid-value', `the value is ${normalized.invalid}`);
		}
		const value = normalized.value;

		if (o.single) {
			const pair = pairOf(unit.sourceId, variable);
			if (instant.getTime() < latestPosted.get(pair)!) {
				return reject(
					'outdated',
					'the batch has a later value for this unit and variable, which holds one value'
				);
			}
			const newer = (valuesOfPair.get(pair) ?? []).find(
				(v) => v.instant && v.instant.getTime() > instant.getTime()
			);
			if (newer) {
				return reject(
					'outdated',
					`the ARC already has a later value ("${newer.value}", ${newer.path}, row ${newer.row}) for this unit and variable, which holds one value`
				);
			}
		}

		const key = keyOf(unit.sourceId, variable, instant);
		const known = existing.get(key);
		if (known) {
			if (known.value !== value) {
				return reject(
					'conflict',
					`the ARC already has the value "${known.value}" for this unit, variable and time (${known.path}, row ${known.row})`
				);
			}
			if (o.single) replaceOthers(unit.sourceId, variable, instant);
			outcomes[index] = {
				status: 'exists',
				observationDbId: brapiId(arcId, 'observation', known.sourceId),
				path: known.path,
				row: known.row
			};
			return;
		}
		const earlier = inBatch.get(key);
		if (earlier) {
			if (earlier.value !== value) {
				return reject(
					'conflict',
					`the batch has another value ("${earlier.value}") for this unit, variable and time`
				);
			}
			const first = pending.find((p) => p.index === earlier.index)!;
			pending.push({ ...first, index });
			return;
		}
		inBatch.set(key, { value, index });
		if (o.single) replaceOthers(unit.sourceId, variable, instant);

		const column = route(variable, unit.studySourceId);
		const path = column.layout.path;
		const collector = trimmed(o.collector) || undefined;
		const groups = newRows.get(path) ?? new Map<string, NewRow>();
		newRows.set(path, groups);
		const groupKey = `${unit.sourceId}\u0000${instant.toISOString()}\u0000${collector ?? ''}`;
		let group = groups.get(groupKey);
		if (!group) {
			group = { sample: unit.sourceId, timestamp, collector, cells: new Map() };
			group.cells.set(column.layout.dateCol!, timestamp);
			if (column.layout.sampleCol !== undefined) {
				group.cells.set(column.layout.sampleCol, unit.sourceId);
			}
			groups.set(groupKey, group);
		}
		group.cells.set(column.col, value);
		pending.push({
			index,
			path,
			group,
			sourceId: observationSourceId(path, unit.sourceId, variable, instant)
		});
	});

	if (pending.length === 0 && clears.size === 0) return { kind: 'nothing-to-do', outcomes, report };

	const dataFiles: DataFileChange[] = [];
	const changedAssays = new Map<ArcAssay, { addedRows: number; addedPerformerColumn: boolean }>();
	for (const path of new Set([...clears.keys(), ...newRows.keys()])) {
		const cleared = [...(clears.get(path) ?? [])]
			.flatMap(([row, cols]) => [...cols].map((col) => ({ row, col })))
			.sort((a, b) => a.row - b.row || a.col - b.col);
		let content = staged.get(path)!.content!;
		if (cleared.length) content = clearCells(path, content, cleared);
		const rows = [...(newRows.get(path)?.values() ?? [])];
		if (rows.length) content = appendDataRows(path, content, layoutByPath.get(path)!, rows);
		dataFiles.push({
			path,
			content,
			rows: rows.map((r) => ({
				row: r.row!,
				sample: r.sample,
				timestamp: r.timestamp,
				...(r.collector ? { collector: r.collector } : {})
			})),
			cleared
		});
		if (!rows.length) continue;
		const owner = owners.get(path)!;
		const added = appendAssayRows(
			owner,
			rows.map((r) => ({ row: r.row!, sample: r.sample, collector: r.collector }))
		);
		const change = changedAssays.get(owner.assay) ?? { addedRows: 0, addedPerformerColumn: false };
		change.addedRows += rows.length;
		change.addedPerformerColumn ||= added;
		changedAssays.set(owner.assay, change);
	}

	const assayChanges: AssayChange[] = [];
	for (const [assay, change] of changedAssays) {
		assayChanges.push({
			path: assayPath.get(assay)!,
			identifier: assay.Identifier,
			content: await writeAssayWorkbook(assay),
			...change
		});
	}

	for (const p of pending) {
		outcomes[p.index] = {
			status: 'created',
			observationDbId: brapiId(arcId, 'observation', p.sourceId),
			path: p.path,
			row: p.group.row!
		};
	}
	return { kind: 'write', outcomes, dataFiles, assays: assayChanges, report };
}
