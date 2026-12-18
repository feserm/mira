/**
 * Datamap + data files -> BrAPI observation variables (with trait, method, scale) and observations.
 *
 * Which columns are variables: every column that is not a context column. Context columns (date,
 * genotype, sample name, replicate, position, row, column) are recognised by their term, or by
 * their label/header when they have none; anything else is a measured variable, with or without a
 * term (columns without a term are the normal case in real datamaps).
 *
 * One variable per ARC per (label, unit, kind of scale): the same column described in several
 * assays' datamaps is one variable. When only some of those datamaps give it a term, the term is
 * used for all of them and the gap is reported; two different terms make two variables. Variables
 * are never shared with other ARCs (their PUI, when there is one, is what lets a client merge).
 *
 * Every variable the datamap describes in a data file that was read is served, measured or not, so
 * that a client can score an ARC that has its design and traits but no data yet (GridScore imports
 * the variables, then posts observations of them; the file may hold only its header). It belongs to
 * the studies whose samples its data file is linked to, and to those of the units it was measured
 * on. A column whose header does not match the file is no variable (it is reported). A file that
 * could not be read (missing, unreadable) serves no variables: there is nothing to write to.
 * The datamap has no method, so every variable gets one generic "not described" method.
 *
 * Which observation unit a row belongs to, in order:
 *   1. the process result's `row=` selector (the RO-Crate is the source of truth),
 *   2. the row's sample-name column, equal to one of the samples the file's processes link to,
 *   3. the same, with one '-'-separated segment of the ISA sample name left out, when that leaves
 *      exactly one candidate and every such row of the file leaves out the same segment (real ARCs
 *      name samples "ZEA 851-2016-2-1" while the data file says "ZEA 851-2-1").
 * Rows that match nothing are skipped and reported, never guessed.
 *
 * When a row was collected: the date column may hold a date or a full ISO datetime (see
 * `parseObservationDate`). Who collected it: the `Performer` of the process that links the row's
 * sample to the file (`SampleLink.collector`); rows without one have no collector.
 */
import { createHash } from 'node:crypto';
import type {
	NewMethod,
	NewObservation,
	NewObservationVariable,
	NewScale,
	NewTrait
} from '$lib/types/brapi/phenotyping';
import type { DataFileReport, ImportReport, SkippedRows } from '$lib/types/etl';
import type { DataFileRef, DatamapColumn, SampleLink } from './datamap';
import { readTable, UnsupportedFormatError } from './tabular';

/** A data file as Extract staged it. */
export interface StagedDataFile {
	path: string;
	content: Uint8Array | null;
	error: string | null;
}

export type ObservationVariableDraft = Omit<
	NewObservationVariable,
	'traitId' | 'methodId' | 'scaleId'
> & { traitSourceId: string; methodSourceId: string; scaleSourceId: string };

export type ObservationDraft = Omit<
	NewObservation,
	'observationUnitId' | 'observationVariableId' | 'studyId' | 'germplasmId'
> & { observationUnitSourceId: string; observationVariableSourceId: string };

export interface StudyVariableLink {
	studySourceId: string;
	observationVariableSourceId: string;
}

/** Where things are in one data file, for the write path (src/lib/server/write/plan.ts), so that it
 *  appends rows in the reader's terms instead of reading the file a second way. */
export interface DataFileLayout {
	path: string;
	/** Why nothing was read from the file (as in the import report); the rest is then empty. */
	error?: string;
	header: string[];
	/** Records the reader found, the header included: an appended row is record `records + 1`. */
	records: number;
	/** 1-based column numbers of the context columns the writer fills. */
	dateCol?: number;
	sampleCol?: number;
	/** Every variable column the reader accepted, measured or not yet. */
	variables: { col: number; variableSourceId: string; scale: ScaleSpec }[];
}

export interface ObservationsResult {
	traits: NewTrait[];
	methods: NewMethod[];
	scales: NewScale[];
	observationVariables: ObservationVariableDraft[];
	observations: ObservationDraft[];
	studyObservationVariables: StudyVariableLink[];
	report: ImportReport;
	layouts: DataFileLayout[];
}

/* --- column roles ------------------------------------------------------------------------- */

type ContextRole = 'date' | 'genotype' | 'sample' | 'replicate' | 'position' | 'row' | 'column';

const CONTEXT_TERMS: Record<string, ContextRole> = {
	'NCIT:C25164': 'date',
	'NCIT:C16631': 'genotype',
	'DPBO:0000180': 'sample',
	'EFO:0000683': 'replicate',
	'NCIT:C28038': 'replicate',
	'NCIT:C104788': 'position',
	'NCIT:C25339': 'position',
	'AGRO:00000155': 'row',
	'NCIT:C43378': 'row',
	'AGRO:00000420': 'column',
	'NCIT:C61516': 'column'
};

const CONTEXT_NAMES: Record<string, ContextRole> = {
	date: 'date',
	genotype: 'genotype',
	accession: 'genotype',
	sample: 'sample',
	'sample name': 'sample',
	replicate: 'replicate',
	rep: 'replicate',
	position: 'position',
	row: 'row',
	column: 'column'
};

/** "https://bioregistry.io/EFO:EFO_0000683", "http://purl.obolibrary.org/obo/AGRO_00000155"
 *  -> "EFO:0000683", "AGRO:00000155". */
export function compactTerm(iri: string): string {
	const local = iri.slice(iri.lastIndexOf('/') + 1);
	const doubled = local.match(/^([A-Za-z]+):\1_(.+)$/);
	if (doubled) return `${doubled[1].toUpperCase()}:${doubled[2]}`;
	if (local.includes(':')) return local.replace(/^[^:]+/, (prefix) => prefix.toUpperCase());
	const underscore = local.indexOf('_');
	return underscore === -1
		? local
		: `${local.slice(0, underscore).toUpperCase()}:${local.slice(underscore + 1)}`;
}

const normalizeName = (name: string) =>
	name
		.trim()
		.toLowerCase()
		.replace(/[\s_.]+/g, ' ');

function contextRole(column: DatamapColumn): ContextRole | undefined {
	if (column.term) return CONTEXT_TERMS[compactTerm(column.term)];
	for (const name of [column.label, column.header]) {
		const role = name && CONTEXT_NAMES[normalizeName(name)];
		if (role) return role;
	}
	return undefined;
}

/* --- scales and values -------------------------------------------------------------------- */

const NCIT_FLOAT = 'NCIT:C48150';
const NCIT_INTEGER = 'NCIT:C45255';
/** NCIT "Date" as the column's data type: the values are dates (as `parseObservationDate` reads
 *  them). As the column's *term* the same id marks the context date column instead. */
const NCIT_DATE = 'NCIT:C25164';

export interface ScaleSpec {
	sourceId: string;
	kind: 'Numerical' | 'Nominal' | 'Date' | 'Text';
	units?: string;
	unitCode?: string;
	decimalPlaces?: number;
	/** Valid categories of a Nominal scale (an empty entry in the datamap means "no value"). */
	categories?: string[];
	name: string;
}

/** The datamap's unit and data type -> a scale. A unit with ';' in it is a list of categories:
 *  ";tassel" reads "nothing, or tassel" (the empty category is a missing value, not a category).
 *  The data type NCIT Date makes a Date scale. */
function scaleFor(column: DatamapColumn): ScaleSpec {
	const dataType = column.dataType ? compactTerm(column.dataType) : undefined;
	if (column.unitText?.includes(';')) {
		const categories = column.unitText
			.split(';')
			.map((c) => c.trim())
			.filter(Boolean);
		return {
			sourceId: `scale:categories:${categories.join(';')}`,
			kind: 'Nominal',
			categories,
			name: categories.join(', ')
		};
	}
	if (dataType === NCIT_DATE) {
		return {
			sourceId: `scale:Date::${column.unitText ?? ''}`,
			kind: 'Date',
			units: column.unitText,
			unitCode: column.unitCode,
			name: column.unitText ?? 'date'
		};
	}
	const numeric = dataType === NCIT_FLOAT || dataType === NCIT_INTEGER;
	const kind = numeric || (!dataType && column.unitText) ? 'Numerical' : 'Text';
	return {
		sourceId: `scale:${kind}:${dataType === NCIT_INTEGER ? 'integer' : ''}:${column.unitText ?? ''}`,
		kind,
		units: column.unitText,
		unitCode: column.unitCode,
		decimalPlaces: dataType === NCIT_INTEGER ? 0 : undefined,
		name: column.unitText ?? (kind === 'Numerical' ? 'number' : 'text')
	};
}

const MISSING = /^(|na|n\/a|nan|null)$/i;
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

export type ValueResult = { value: string } | { missing: true } | { invalid: string };

/** A cell as the reader keeps it: trimmed, a decimal comma made a point, a category in the scale's
 *  own spelling, a date as written (only checked, so the value stays what the file says). The write path normalizes posted values with it too, so it writes what it reads. */
export function normalizeValue(raw: string, scale: ScaleSpec): ValueResult {
	const trimmed = raw.trim();
	if (MISSING.test(trimmed)) return { missing: true };
	if (scale.kind === 'Numerical') {
		// Decimal comma, as spreadsheet programs in most of Europe write it.
		const value = trimmed.replace(/^([+-]?\d+),(\d+)$/, '$1.$2');
		return NUMBER.test(value) ? { value } : { invalid: 'not a number' };
	}
	if (scale.kind === 'Date') {
		return parseObservationDate(trimmed) ? { value: trimmed } : { invalid: 'not a date' };
	}
	if (scale.categories) {
		const category = scale.categories.find((c) => c.toLowerCase() === trimmed.toLowerCase());
		return category ? { value: category } : { invalid: 'not one of the scale categories' };
	}
	return { value: trimmed };
}

/**
 * What a date column may hold, as an instant (UTC):
 *   - an ISO date, "2016-04-27" (midnight UTC),
 *   - an ISO datetime, "2016-04-27T10:30:00Z", "2026-12-17T11:36:12+0100", "...+01:00", "...+01",
 *     fractions of a second allowed, a space instead of the "T" allowed. The offset is applied, so
 *     "T11:36:12+0100" is 10:36:12 UTC. GridScore writes the offset without a colon.
 *   - a datetime **without** an offset is read as UTC, never as the server's local time (which
 *     would make an import depend on where it runs),
 *   - day-first dotted dates (27.04.16, 27.04.2016).
 * Anything else, and impossible values (month 13, 25:00, an offset beyond +-14:00), is undefined.
 */
export function parseObservationDate(raw: string): Date | undefined {
	const value = raw.trim();
	const iso = value.match(
		/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i
	);
	if (iso) {
		const [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
		const [hour, minute, second] = [Number(iso[4] ?? 0), Number(iso[5] ?? 0), Number(iso[6] ?? 0)];
		const millis = iso[7] ? Math.floor(Number(`0.${iso[7]}`) * 1000) : 0;
		let offsetMinutes = 0;
		const zone = iso[8];
		if (zone && zone.toUpperCase() !== 'Z') {
			const digits = zone.slice(1).replace(':', '');
			const hours = Number(digits.slice(0, 2));
			const minutes = Number(digits.slice(2) || 0);
			if (hours > 14 || minutes > 59) return undefined;
			offsetMinutes = (zone[0] === '-' ? -1 : 1) * (hours * 60 + minutes);
		}
		if (hour > 23 || minute > 59 || second > 59) return undefined;
		const local = Date.UTC(year, month - 1, day, hour, minute, second, millis);
		const check = new Date(local);
		if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
		return new Date(local - offsetMinutes * 60_000);
	}
	const dotted = value.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/);
	if (!dotted) return undefined;
	const [day, month] = [Number(dotted[1]), Number(dotted[2])];
	const year = dotted[3].length === 2 ? 2000 + Number(dotted[3]) : Number(dotted[3]);
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : undefined;
}

/* --- variables ---------------------------------------------------------------------------- */

interface VariableColumn {
	file: DataFileRef;
	column: DatamapColumn;
	scale: ScaleSpec;
	variableSourceId?: string;
}

const METHOD_SOURCE_ID = 'method:not-described';

function buildVariables(arcId: number, columns: VariableColumn[], warnings: string[]) {
	const traits = new Map<string, NewTrait>();
	const scales = new Map<string, NewScale>();
	const variables: ObservationVariableDraft[] = [];

	const groups = new Map<string, VariableColumn[]>();
	for (const vc of columns) {
		const key = `${normalizeName(vc.column.label ?? vc.column.header ?? `column ${vc.column.col}`)}|${vc.scale.sourceId}`;
		groups.set(key, [...(groups.get(key) ?? []), vc]);
	}

	for (const [key, group] of groups) {
		const label =
			group[0].column.label ?? group[0].column.header ?? `column ${group[0].column.col}`;
		const terms = [...new Set(group.map((vc) => vc.column.term).filter((t): t is string => !!t))];
		if (terms.length === 1 && group.some((vc) => !vc.column.term)) {
			const withTerm = group.filter((vc) => vc.column.term).length;
			warnings.push(
				`"${label}" has the term ${compactTerm(terms[0])} in ${withTerm} of ${group.length} datamap columns; ` +
					`the others have none. Imported as one variable with that term.`
			);
		} else if (terms.length > 1) {
			warnings.push(
				`"${label}" has different terms in different datamaps (${terms.map(compactTerm).join(', ')}); ` +
					`imported as one variable per term.`
			);
		}

		const variants =
			terms.length > 1
				? [
						...terms.map((term) => ({
							term,
							members: group.filter((vc) => vc.column.term === term)
						})),
						{ term: undefined, members: group.filter((vc) => !vc.column.term) }
					].filter((v) => v.members.length > 0)
				: [{ term: terms[0], members: group }];

		for (const { term, members } of variants) {
			const sourceId = `variable:${key}${terms.length > 1 ? `|${term ?? ''}` : ''}`;
			const traitSourceId = `trait:${normalizeName(label)}|${term ?? ''}`;
			if (!traits.has(traitSourceId)) {
				traits.set(traitSourceId, {
					arcId,
					sourceId: traitSourceId,
					traitName: label,
					traitPui: term
				});
			}
			const scale = members[0].scale;
			if (!scales.has(scale.sourceId)) {
				scales.set(scale.sourceId, {
					arcId,
					sourceId: scale.sourceId,
					scaleName: scale.name,
					scalePui: scale.unitCode,
					dataType: scale.kind,
					units: scale.units,
					decimalPlaces: scale.decimalPlaces,
					validValues: scale.categories
						? { categories: scale.categories.map((value) => ({ value, label: value })) }
						: undefined
				});
			}
			const headers = [
				...new Set(members.map((vc) => vc.column.header).filter((h): h is string => !!h))
			];
			variables.push({
				arcId,
				sourceId,
				// The header the data files use ("Plant_Height") is what people know the column by;
				// the datamap's label ("plant height") names the trait.
				observationVariableName: headers.length === 1 ? headers[0] : label,
				synonyms: [...new Set([label, ...headers])].filter(
					(name) => name !== (headers.length === 1 ? headers[0] : label)
				),
				traitSourceId,
				methodSourceId: METHOD_SOURCE_ID,
				scaleSourceId: scale.sourceId
			});
			for (const vc of members) vc.variableSourceId = sourceId;
		}
	}

	// Two variables must not share a name: clients address variables by name as often as by id.
	const byName = new Map<string, ObservationVariableDraft[]>();
	for (const v of variables) {
		byName.set(v.observationVariableName, [...(byName.get(v.observationVariableName) ?? []), v]);
	}
	for (const [name, same] of byName) {
		if (same.length < 2) continue;
		for (const v of same) {
			const trait = traits.get(v.traitSourceId);
			const scale = scales.get(v.scaleSourceId);
			const qualifier = trait?.traitPui ? compactTerm(trait.traitPui) : (scale?.scaleName ?? '');
			v.observationVariableName = `${name} (${qualifier || 'no term'})`;
		}
	}

	const methods: NewMethod[] = [
		{
			arcId,
			sourceId: METHOD_SOURCE_ID,
			methodName: 'Not described',
			description: "The ARC's datamap does not describe how this variable was measured."
		}
	];
	return { traits: [...traits.values()], methods, scales: [...scales.values()], variables };
}

/* --- rows -> observation units ------------------------------------------------------------ */

type Match =
	| { sample: string; by: 'rowSelector' | 'sampleName'; collector?: string }
	| { sample: string; by: 'sampleNameWithoutToken'; token: string; collector?: string }
	| { skip: string };

function withoutOneSegment(name: string): { key: string; token: string }[] {
	const segments = name.split('-');
	if (segments.length < 2) return [];
	return segments.map((token, i) => ({
		key: [...segments.slice(0, i), ...segments.slice(i + 1)].join('-'),
		token
	}));
}

function matchRows(
	file: DataFileRef,
	dataRows: string[][],
	sampleIndex: number | undefined
): { matches: Match[]; droppedToken?: string } {
	const bySelector = new Map<number, SampleLink>();
	// The collector of a sample that is linked to the whole file (rows found by name).
	const wholeFile = new Map<string, string | undefined>();
	for (const link of file.samples) {
		if (!link.rows) {
			if (!wholeFile.get(link.sampleName)) wholeFile.set(link.sampleName, link.collector);
			continue;
		}
		for (let row = link.rows.from; row <= link.rows.to; row++) bySelector.set(row, link);
	}
	const candidates = new Set(file.samples.map((link) => link.sampleName));
	const collectorOf = (sample: string) => wholeFile.get(sample) ?? undefined;
	const withoutToken = new Map<string, { sample: string; token: string }[]>();
	for (const sample of candidates) {
		for (const { key, token } of withoutOneSegment(sample)) {
			withoutToken.set(key, [...(withoutToken.get(key) ?? []), { sample, token }]);
		}
	}

	const matches: Match[] = dataRows.map((cells, i) => {
		// RFC 7111 rows count the header as row 1.
		const selected = bySelector.get(i + 2);
		if (selected) {
			return { sample: selected.sampleName, by: 'rowSelector', collector: selected.collector };
		}
		if (sampleIndex === undefined) {
			return { skip: 'no row selector in the RO-Crate and no sample-name column in the file' };
		}
		const name = (cells[sampleIndex] ?? '').trim();
		if (!name) return { skip: 'empty sample name' };
		if (candidates.has(name))
			return { sample: name, by: 'sampleName', collector: collectorOf(name) };
		const found = withoutToken.get(name) ?? [];
		if (found.length === 1) {
			return {
				...found[0],
				by: 'sampleNameWithoutToken',
				collector: collectorOf(found[0].sample)
			};
		}
		if (found.length > 1) return { skip: 'sample name matches several samples of the assay' };
		return { skip: 'sample name is not a sample of this assay' };
	});

	// Leaving out a segment is only trusted when it is the same segment throughout the file.
	const tokenCounts = new Map<string, number>();
	for (const m of matches) {
		if ('token' in m) tokenCounts.set(m.token, (tokenCounts.get(m.token) ?? 0) + 1);
	}
	const droppedToken = [...tokenCounts].sort((a, b) => b[1] - a[1])[0]?.[0];
	return {
		matches: matches.map((m) =>
			'token' in m && m.token !== droppedToken
				? { skip: 'sample name matches only by leaving out an inconsistent segment' }
				: m
		),
		droppedToken
	};
}

/* --- putting it together ------------------------------------------------------------------ */

const MAX_EXAMPLES = 5;

function addSkip(skips: Map<string, SkippedRows>, reason: string, example: string) {
	const entry = skips.get(reason) ?? { reason, count: 0, examples: [] };
	entry.count++;
	if (entry.examples.length < MAX_EXAMPLES && !entry.examples.includes(example)) {
		entry.examples.push(example);
	}
	skips.set(reason, entry);
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The file's rows, or undefined with `report.error` saying why there are none. */
function readStaged(
	file: DataFileRef,
	stagedFile: StagedDataFile | undefined,
	report: DataFileReport
): string[][] | undefined {
	if (!stagedFile?.content) {
		report.error = stagedFile?.error ?? 'not downloaded (run Extract again)';
		return undefined;
	}
	if (file.samples.length === 0) {
		report.error = 'no process in the RO-Crate links this file to a sample';
		return undefined;
	}
	if (file.sha256 && sha256(stagedFile.content) !== file.sha256) {
		report.warnings.push(
			"the file differs from the checksum in the RO-Crate (the RO-Crate may be older than the repository's default branch)"
		);
	}
	try {
		return readTable(stagedFile.content);
	} catch (e) {
		if (!(e instanceof UnsupportedFormatError)) throw e;
		report.error = e.message;
		return undefined;
	}
}

/**
 * The sourceId of one observation: `path|sample|variable|instant`, the data file's path, the
 * observation unit's sample name (its sourceId), the variable's sourceId, and the instant as a UTC
 * ISO string (`Date.toISOString()`, milliseconds included). A row whose date cannot be read keeps
 * the raw cell, and a row without a date `row <n>`, in place of the instant.
 *
 * **Frozen** (docs/adr/0007-write-back-observations.md, section 11): it feeds the observation's
 * deterministic DbId (src/lib/server/brapi/ids.ts), which the write path hands to clients before the
 * row is imported. Any change gives every observation a new observationDbId. observations.test.ts
 * fails when it changes.
 */
export function observationSourceId(
	path: string,
	sample: string,
	variableSourceId: string,
	instant: Date | string
): string {
	const key = instant instanceof Date ? instant.toISOString() : instant;
	return `${path}|${sample}|${variableSourceId}|${key}`;
}

/**
 * @param units observation units by sample name (their sourceId), with the study each belongs to
 */
export function buildObservations(
	arcId: number,
	files: DataFileRef[],
	staged: StagedDataFile[],
	units: Map<string, { studySourceId: string }>
): ObservationsResult {
	const warnings: string[] = [];
	const stagedByPath = new Map(staged.map((s) => [s.path, s]));
	const reports = new Map<string, DataFileReport>();
	const tables = new Map<string, string[][]>();
	const variableColumns: VariableColumn[] = [];
	const contextColumns = new Map<string, Map<ContextRole, DatamapColumn>>();

	for (const file of files) {
		const report: DataFileReport = {
			path: file.path,
			rows: 0,
			matchedBy: { rowSelector: 0, sampleName: 0, sampleNameWithoutToken: 0 },
			skippedRows: [],
			observations: 0,
			warnings: []
		};
		reports.set(file.path, report);

		const table = readStaged(file, stagedByPath.get(file.path), report);
		if (!table) {
			// Its variables still count: which columns make one variable must not depend on which
			// files happened to download (variable ids and the curation warnings stay stable).
			for (const column of file.columns) {
				if (!contextRole(column)) variableColumns.push({ file, column, scale: scaleFor(column) });
			}
			continue;
		}
		const header = table[0] ?? [];

		// The `col=` selector says where a column is; the header the datamap expects there is
		// checked, so a datamap that has drifted from its file cannot import values into the wrong
		// variable.
		const roles = new Map<ContextRole, DatamapColumn>();
		for (const column of file.columns) {
			const actual = header[column.col - 1]?.trim();
			if (actual === undefined) {
				report.warnings.push(
					`column ${column.col} ("${column.header ?? column.label}") is not in the file; skipped`
				);
				continue;
			}
			if (column.header && actual.toLowerCase() !== column.header.toLowerCase()) {
				report.warnings.push(
					`column ${column.col} is "${actual}" in the file but "${column.header}" in the datamap; skipped`
				);
				continue;
			}
			const role = contextRole(column);
			if (role) {
				if (!roles.has(role)) roles.set(role, column);
			} else {
				variableColumns.push({ file, column, scale: scaleFor(column) });
			}
		}
		contextColumns.set(file.path, roles);
		tables.set(file.path, table);
	}

	const { traits, methods, scales, variables } = buildVariables(arcId, variableColumns, warnings);
	const specByScaleId = new Map(variableColumns.map((vc) => [vc.scale.sourceId, vc.scale]));

	const observations: ObservationDraft[] = [];
	const seen = new Set<string>();
	const studyVariables = new Map<string, StudyVariableLink>();

	for (const file of files) {
		const table = tables.get(file.path);
		const report = reports.get(file.path)!;
		if (!table) continue;
		const roles = contextColumns.get(file.path)!;
		const columns = variableColumns.filter((vc) => vc.file === file);
		const dataRows = table.slice(1);
		report.rows = dataRows.length;

		const sampleColumn = roles.get('sample');
		const dateColumn = roles.get('date');
		const { matches, droppedToken } = matchRows(
			file,
			dataRows,
			sampleColumn && sampleColumn.col - 1
		);
		if (droppedToken && matches.some((m) => 'by' in m && m.by === 'sampleNameWithoutToken')) {
			report.droppedToken = droppedToken;
		}

		const skips = new Map<string, SkippedRows>();
		const invalid = new Map<string, { count: number; examples: Set<string> }>();
		let unparsedDates = 0;
		let duplicates = 0;

		dataRows.forEach((cells, i) => {
			const rowNumber = i + 2;
			const match = matches[i];
			const example = sampleColumn
				? (cells[sampleColumn.col - 1] ?? '').trim() || `row ${rowNumber}`
				: `row ${rowNumber}`;
			if ('skip' in match) {
				addSkip(skips, match.skip, example);
				return;
			}
			const unit = units.get(match.sample);
			if (!unit) {
				addSkip(skips, 'the sample is not an observation unit of any study', match.sample);
				return;
			}
			report.matchedBy[match.by]++;

			const rawDate = dateColumn ? (cells[dateColumn.col - 1] ?? '').trim() : '';
			const timestamp = rawDate ? parseObservationDate(rawDate) : undefined;
			if (rawDate && !timestamp) unparsedDates++;
			const dateKey = timestamp ?? (rawDate || `row ${rowNumber}`);

			for (const vc of columns) {
				const scale = specByScaleId.get(vc.scale.sourceId)!;
				const result = normalizeValue(cells[vc.column.col - 1] ?? '', scale);
				if ('missing' in result) continue;
				if ('invalid' in result) {
					const name = vc.column.header ?? vc.column.label ?? `column ${vc.column.col}`;
					const key = `${name}: ${result.invalid}`;
					const entry = invalid.get(key) ?? { count: 0, examples: new Set<string>() };
					entry.count++;
					if (entry.examples.size < MAX_EXAMPLES)
						entry.examples.add(cells[vc.column.col - 1].trim());
					invalid.set(key, entry);
					continue;
				}
				const sourceId = observationSourceId(
					file.path,
					match.sample,
					vc.variableSourceId!,
					dateKey
				);
				if (seen.has(sourceId)) {
					duplicates++;
					continue;
				}
				seen.add(sourceId);
				observations.push({
					arcId,
					sourceId,
					observationUnitSourceId: match.sample,
					observationVariableSourceId: vc.variableSourceId!,
					observationTimestamp: timestamp,
					collector: match.collector ?? null,
					value: result.value,
					additionalInfo: { sourceFile: file.path, sourceRow: rowNumber }
				});
				report.observations++;
				studyVariables.set(`${unit.studySourceId}|${vc.variableSourceId}`, {
					studySourceId: unit.studySourceId,
					observationVariableSourceId: vc.variableSourceId!
				});
			}
		});

		report.skippedRows = [...skips.values()];
		for (const [key, { count, examples }] of invalid) {
			report.warnings.push(
				`${count} values skipped, ${key} (e.g. ${[...examples].map((e) => `"${e}"`).join(', ')})`
			);
		}
		if (unparsedDates)
			report.warnings.push(
				`${unparsedDates} rows have a date that could not be read; imported without a timestamp`
			);
		if (duplicates)
			report.warnings.push(
				`${duplicates} values repeat an earlier row (same sample, variable and date); the first is kept`
			);
	}

	const layouts: DataFileLayout[] = files.map((file) => {
		const table = tables.get(file.path);
		const roles = contextColumns.get(file.path);
		return {
			path: file.path,
			error: reports.get(file.path)!.error,
			header: table?.[0] ?? [],
			records: table?.length ?? 0,
			dateCol: roles?.get('date')?.col,
			sampleCol: roles?.get('sample')?.col,
			variables: table
				? variableColumns
						.filter((vc) => vc.file === file)
						.map((vc) => ({
							col: vc.column.col,
							variableSourceId: vc.variableSourceId!,
							scale: vc.scale
						}))
				: []
		};
	});

	// Every variable of a file that was read is served, measured or not (see the top of this file).
	// One that was not measured belongs to the studies whose samples its data file is linked to.
	const read = variableColumns.filter((vc) => tables.has(vc.file.path));
	const served = new Set(read.map((vc) => vc.variableSourceId!));
	for (const vc of read) {
		for (const link of vc.file.samples) {
			const unit = units.get(link.sampleName);
			if (!unit) continue;
			studyVariables.set(`${unit.studySourceId}|${vc.variableSourceId}`, {
				studySourceId: unit.studySourceId,
				observationVariableSourceId: vc.variableSourceId!
			});
		}
	}

	const servedVariables = variables.filter((v) => served.has(v.sourceId!));
	const servedTraits = new Set(servedVariables.map((v) => v.traitSourceId));
	const servedScales = new Set(servedVariables.map((v) => v.scaleSourceId));

	return {
		traits: traits.filter((t) => servedTraits.has(t.sourceId!)),
		methods: servedVariables.length ? methods : [],
		scales: scales.filter((s) => servedScales.has(s.sourceId!)),
		observationVariables: servedVariables,
		observations,
		studyObservationVariables: [...studyVariables.values()],
		report: {
			variables: servedVariables.length,
			observations: observations.length,
			dataFiles: [...reports.values()],
			warnings
		},
		layouts
	};
}
