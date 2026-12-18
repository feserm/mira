/** Adds a datamap (a data file, its column descriptions and the processes linking samples to it) to
 *  a generated RO-Crate, in the shape real ARCs have (see etl/datamap.ts), and returns the data file
 *  as Extract would stage it. ARCtrl cannot write datamap descriptors with headers and units, so the
 *  JSON-LD is added directly. */
import type { StagedDataFile } from '$lib/server/etl/observations';

export interface DatamapColumnSpec {
	label: string;
	/** Header in the file; defaults to the label. */
	header?: string;
	/** Term IRI, e.g. 'https://bioregistry.io/TO:0000207'. */
	term?: string;
	unitText?: string;
	/** 'string' | 'integer' | 'float' | 'date' (NCIT data type terms). */
	type?: 'string' | 'integer' | 'float' | 'date';
}

export interface DatamapSpec {
	path: string;
	columns: DatamapColumnSpec[];
	/** Data rows, without the header (built from the columns). */
	rows: string[][];
	/** Samples (by name, as in the study tables) the file belongs to; `rows` adds a `row=` selector.
	 *  `collector` adds the process's agent (the assay's Performer column): a name, or `''` for the
	 *  nameless agent ARCtrl gives every row once the assay has a Performer column. */
	samples: { name: string; rows?: string; collector?: string }[];
	delimiter?: string;
}

const DATA_TYPES = {
	string: 'https://bioregistry.io/NCIT:C45253',
	integer: 'https://bioregistry.io/NCIT:C45255',
	float: 'https://bioregistry.io/NCIT:C48150',
	date: 'https://bioregistry.io/NCIT:C25164'
};

/** Context columns as the phenosphere ARC describes them. */
export const DATE_COLUMN: DatamapColumnSpec = {
	label: 'Date',
	header: 'date',
	term: 'https://bioregistry.io/NCIT:C25164'
};
export const SAMPLE_COLUMN: DatamapColumnSpec = {
	label: 'Sample Name',
	header: 'sample',
	term: 'http://purl.org/nfdi4plants/ontology/dpbo/DPBO_0000180'
};
export const PLANT_HEIGHT_COLUMN: DatamapColumnSpec = {
	label: 'plant height',
	header: 'Plant_Height',
	term: 'https://bioregistry.io/TO:0000207',
	unitText: 'centimeter',
	type: 'float'
};

type Node = Record<string, unknown>;

/** Adds the datamap's column descriptions of the file `path` to a crate graph (in place): one
 *  `path#col=N` fragment per column, with its descriptor, listed in the file node's `hasPart`. The
 *  file node is created, or extended when ARCtrl already made one (as the output of an assay row). */
export function addColumnDescriptors(graph: Node[], path: string, columns: DatamapColumnSpec[]) {
	const parts = columns.map((column, i) => {
		const id = `${path}#col=${i + 1}`;
		const descriptor: Node = {
			'@id': `#Descriptor_${id}`,
			'@type': 'PropertyValue',
			name: 'FragmentDescriptor',
			value: column.label,
			alternateName: column.header ?? column.label,
			...(column.term ? { valueReference: column.term } : {}),
			...(column.unitText ? { unitText: column.unitText } : {}),
			subjectOf: { '@id': id }
		};
		graph.push(descriptor, {
			'@id': id,
			'@type': 'File',
			name: id,
			about: { '@id': descriptor['@id'] },
			pattern: { '@id': DATA_TYPES[column.type ?? 'string'] }
		});
		return { '@id': id };
	});
	const index = graph.findIndex((n) => n['@id'] === path);
	if (index === -1) {
		graph.push({ '@id': path, '@type': 'File', name: path, hasPart: parts });
	} else {
		graph[index] = { ...graph[index], hasPart: [graph[index].hasPart ?? [], parts].flat() };
	}
}

export function addDatamap(
	crate: Record<string, unknown>,
	spec: DatamapSpec
): { crate: Record<string, unknown>; dataFile: StagedDataFile } {
	const graph = [...(crate['@graph'] as Node[])];
	const sampleId = (name: string) => {
		const sample = graph.find((n) => n.name === name && [n['@type']].flat().includes('Sample'));
		if (!sample) throw new Error(`no Sample named "${name}" in the crate`);
		return sample['@id'] as string;
	};

	addColumnDescriptors(graph, spec.path, spec.columns);
	spec.samples.forEach((sample, i) => {
		const agent: Node | undefined =
			sample.collector === undefined
				? undefined
				: {
						'@id': `#Person_${sample.collector}`,
						'@type': 'Person',
						...(sample.collector ? { givenName: sample.collector } : {})
					};
		if (agent) graph.push(agent);
		graph.push({
			'@id': `#Process_datamap_${spec.path}_${i}`,
			'@type': 'LabProcess',
			name: `phenotyping_${i}`,
			object: { '@id': sampleId(sample.name) },
			...(agent ? { agent: { '@id': agent['@id'] } } : {}),
			result: { '@id': sample.rows ? `${spec.path}#row=${sample.rows}` : spec.path }
		});
	});

	const delimiter = spec.delimiter ?? '\t';
	const lines = [spec.columns.map((c) => c.header ?? c.label), ...spec.rows];
	return {
		crate: { ...crate, '@graph': graph },
		dataFile: {
			path: spec.path,
			content: Buffer.from(lines.map((cells) => cells.join(delimiter)).join('\r\n')),
			error: null
		}
	};
}
