import type { EtlJob } from '$lib/server/db/schema'; // type only: erased at build

/** What the browser may see of a job: no user ids, no worker names. */
export interface JobView {
	id: string;
	kind: EtlJob['kind'];
	state: EtlJob['state'];
	currentStep: EtlJob['currentStep'];
	attempts: number;
	maxAttempts: number;
	error: string | null;
	createdAt: string;
	finishedAt: string | null;
}

/** Rows of a data file that produced no observations, grouped by why. */
export interface SkippedRows {
	reason: string;
	count: number;
	/** A few sample names (or row numbers) to look up in the file. */
	examples: string[];
}

/** What Transform made of one data file the RO-Crate's datamap describes. */
export interface DataFileReport {
	path: string;
	/** Why nothing was read from the file (not downloaded, unsupported format, no sample column, ...). */
	error?: string;
	rows: number;
	/** How the rows that were imported found their observation unit. */
	matchedBy: { rowSelector: number; sampleName: number; sampleNameWithoutToken: number };
	/** The sample-name segment the file leaves out (e.g. the year), when rows matched only without it. */
	droppedToken?: string;
	skippedRows: SkippedRows[];
	observations: number;
	warnings: string[];
}

/** Written by Transform into `ro_crate_staging.import_report` and shown on the ARC's page. */
export interface ImportReport {
	variables: number;
	observations: number;
	dataFiles: DataFileReport[];
	warnings: string[];
}
