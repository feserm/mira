/**
 * Turns a data file into rows of cells. Supports delimited text (tab, comma or semicolon separated,
 * RFC 4180 quoting, any line ending), which is what the RO-Crate's `encodingFormat` usually calls
 * `text/csv` whatever the actual delimiter is, so the delimiter is detected from the header line
 * instead. Spreadsheet workbooks (.xlsx) are recognised and rejected with a clear message.
 */

export class UnsupportedFormatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'UnsupportedFormatError';
	}
}

const DELIMITERS = ['\t', ';', ','] as const;

function decode(bytes: Uint8Array): string {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		// Spreadsheet programs on Windows still export Windows-1252.
		text = new TextDecoder('windows-1252').decode(bytes);
	}
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The delimiter that splits the header line into the most cells (quoted text ignored). */
export function detectDelimiter(text: string): string {
	const firstLine = text.slice(0, text.search(/\r?\n|\r|$/)).replace(/"[^"]*"/g, '');
	let best: string = DELIMITERS[0];
	let bestCount = 0;
	for (const delimiter of DELIMITERS) {
		const count = firstLine.split(delimiter).length - 1;
		if (count > bestCount) {
			best = delimiter;
			bestCount = count;
		}
	}
	return best;
}

/** RFC 4180 parsing with a given delimiter. Blank lines are dropped. */
export function parseDelimited(text: string, delimiter = detectDelimiter(text)): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = '';
	let quoted = false;

	const endRow = () => {
		row.push(cell);
		if (row.length > 1 || row[0] !== '') rows.push(row);
		row = [];
		cell = '';
	};

	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === '"') {
				if (text[i + 1] === '"') {
					cell += '"';
					i++;
				} else {
					quoted = false;
				}
			} else {
				cell += char;
			}
		} else if (char === '"' && cell === '') {
			quoted = true;
		} else if (char === delimiter) {
			row.push(cell);
			cell = '';
		} else if (char === '\r' || char === '\n') {
			if (char === '\r' && text[i + 1] === '\n') i++;
			endRow();
		} else {
			cell += char;
		}
	}
	if (cell !== '' || row.length > 0) endRow();
	return rows;
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];

const startsWith = (bytes: Uint8Array, magic: number[]) => magic.every((b, i) => bytes[i] === b);

/** Rows of a data file, the header row first. */
export function readTable(bytes: Uint8Array): string[][] {
	if (startsWith(bytes, ZIP_MAGIC) || startsWith(bytes, OLE_MAGIC)) {
		throw new UnsupportedFormatError(
			'spreadsheet workbooks (.xlsx, .xls) are not supported yet; only delimited text (CSV/TSV)'
		);
	}
	return parseDelimited(decode(bytes));
}
