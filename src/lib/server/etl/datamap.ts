/**
 * Reads an ARC's datamaps straight from the RO-Crate JSON-LD: which data files hold the measured
 * values, what each column of those files means, and which sample each file (or part of it) belongs
 * to. ARCtrl parses the datamap too, but drops the parts needed here (the column header the file
 * uses, the column's term and unit), so this works on the graph itself.
 *
 * Shape in the crate (ARC specification, datamap table sheets):
 *   File "assays/x/dataset/data.txt"                      hasPart -> the column fragments
 *   File "assays/x/dataset/data.txt#col=5"                (RFC 7111 selector), pattern = data type term
 *     about -> PropertyValue "FragmentDescriptor"         value = label, alternateName = header in the
 *                                                         file, valueReference = term, unitText/unitCode
 *   LabProcess  object -> Sample, result -> File (possibly "...#row=N", then only that row),
 *               agent -> Person (the assay table's Performer column: who collected the row)
 */

export interface DatamapColumn {
	/** 1-based column number from the `col=` selector. */
	col: number;
	/** The datamap's label for the column ("plant height"). */
	label?: string;
	/** The header the file itself uses for the column ("Plant_Height"). */
	header?: string;
	/** IRI of the column's ontology term, if it has one. */
	term?: string;
	unitText?: string;
	unitCode?: string;
	/** IRI of the data type term (NCIT string/integer/float). */
	dataType?: string;
}

export interface SampleLink {
	sampleName: string;
	/** Rows (1-based, the header being row 1, as in RFC 7111) this sample owns, when the process
	 *  result carries a `row=` selector. Undefined when it points at the whole file. */
	rows?: { from: number; to: number };
	/** Who collected it: the process's agent (the assay table's Performer column). Undefined for a
	 *  process without an agent and for the nameless agent ARCtrl gives every row of an assay once
	 *  that assay has a Performer column. */
	collector?: string;
}

export interface DataFileRef {
	path: string;
	sha256?: string;
	encodingFormat?: string;
	columns: DatamapColumn[];
	samples: SampleLink[];
}

type Node = Record<string, unknown>;

const idOf = (value: unknown): string | undefined =>
	value && typeof value === 'object' ? ((value as Node)['@id'] as string | undefined) : undefined;

const asArray = (value: unknown): unknown[] =>
	value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];

const hasType = (node: Node, type: string) => asArray(node['@type']).includes(type);

const str = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** Splits "path#selector" into its parts; a selector is only recognised after the last '#'. */
function splitFragment(id: string): { path: string; selector?: string } {
	const hash = id.lastIndexOf('#');
	return hash === -1 ? { path: id } : { path: id.slice(0, hash), selector: id.slice(hash + 1) };
}

/** `col=5` -> 5. Ranges and other selector kinds are not column descriptions. */
function columnNumber(selector: string | undefined): number | undefined {
	const match = selector?.match(/^col=(\d+)$/);
	return match ? Number(match[1]) : undefined;
}

/** `row=7` or `row=7-9` -> the row range. */
function rowRange(selector: string | undefined): { from: number; to: number } | undefined {
	const match = selector?.match(/^row=(\d+)(?:-(\d+))?$/);
	if (!match) return undefined;
	const from = Number(match[1]);
	return { from, to: match[2] ? Number(match[2]) : from };
}

/** The name of a process's agent(s), "First Last" or whatever the Performer cell said (ARCtrl
 *  stores the cell text as given name only). A Person without a name is no collector. */
function collectorOf(process: Node, byId: Map<string, Node>): string | undefined {
	const names = asArray(process.agent)
		.map((ref) => byId.get(idOf(ref) ?? ''))
		.filter((person): person is Node => !!person)
		.map(
			(person) =>
				[str(person.givenName), str(person.familyName)].filter(Boolean).join(' ') ||
				str(person.name)
		)
		.filter((name): name is string => !!name);
	return names.length ? [...new Set(names)].join('; ') : undefined;
}

function graphOf(rawRoCrate: unknown): Node[] {
	const graph = (rawRoCrate as Node | null)?.['@graph'];
	return Array.isArray(graph) ? (graph as Node[]) : [];
}

/** Every data file a datamap describes, with its columns and the samples it belongs to. A file
 *  with no column descriptions is not a datamap file and is left out. */
export function readDataFiles(rawRoCrate: unknown): DataFileRef[] {
	const graph = graphOf(rawRoCrate);
	const byId = new Map(graph.map((node) => [node['@id'] as string, node]));

	const files = new Map<string, DataFileRef>();
	for (const node of graph) {
		if (!hasType(node, 'File')) continue;
		const id = node['@id'] as string;
		if (splitFragment(id).selector !== undefined) continue;

		const columns: DatamapColumn[] = [];
		for (const part of asArray(node.hasPart)) {
			const fragmentId = idOf(part);
			const fragment = fragmentId ? byId.get(fragmentId) : undefined;
			const col = columnNumber(fragmentId && splitFragment(fragmentId).selector);
			if (!fragment || col === undefined) continue;

			const descriptorId = asArray(fragment.about).map(idOf).find(Boolean);
			const descriptor = descriptorId ? byId.get(descriptorId) : undefined;
			columns.push({
				col,
				label: str(descriptor?.value),
				header: str(descriptor?.alternateName),
				term: str(descriptor?.valueReference) ?? idOf(descriptor?.valueReference),
				unitText: str(descriptor?.unitText),
				unitCode: str(descriptor?.unitCode),
				dataType: idOf(fragment.pattern) ?? str(fragment.pattern)
			});
		}
		if (columns.length === 0) continue;

		columns.sort((a, b) => a.col - b.col);
		files.set(id, {
			path: id,
			sha256: str(node.sha256),
			encodingFormat: str(node.encodingFormat),
			columns,
			samples: []
		});
	}

	for (const node of graph) {
		if (!hasType(node, 'LabProcess')) continue;
		const sampleNames = asArray(node.object)
			.map((ref) => byId.get(idOf(ref) ?? ''))
			.filter((input): input is Node => !!input && hasType(input, 'Sample'))
			.map((sample) => str(sample.name))
			.filter((name): name is string => !!name);
		if (sampleNames.length === 0) continue;
		const collector = collectorOf(node, byId);

		for (const result of asArray(node.result)) {
			const resultId = idOf(result);
			if (!resultId) continue;
			const { path, selector } = splitFragment(resultId);
			const file = files.get(path);
			if (!file) continue;
			const rows = rowRange(selector);
			for (const sampleName of sampleNames) file.samples.push({ sampleName, rows, collector });
		}
	}

	return [...files.values()];
}
