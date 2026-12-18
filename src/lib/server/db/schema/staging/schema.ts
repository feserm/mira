import {
	pgTable,
	pgEnum,
	integer,
	text,
	jsonb,
	timestamp,
	unique,
	primaryKey,
	customType
} from 'drizzle-orm/pg-core';
import { user } from '../auth/schema';
import type { ImportReport } from '$lib/types/etl';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/** A data file write-back stopped writing to, and why. */
export interface WriteBlockedFile {
	path: string;
	/** the commit after which the file was found stored outside LFS */
	commit: string;
	reason: string;
	/** ISO timestamp */
	at: string;
}

/**
 * Something `POST /observations` did not write, or a choice it made, kept for the ARC page
 * (docs/write-back-plan.md W8). The same entry from a later batch (GridScore re-sends everything) is
 * counted, not repeated. Holds no posted value and no uploader.
 */
export interface WriteReportEntry {
	/** `rejected`: one observation was not written; `batch-rejected`: nothing of a batch was;
	 *  `tie-break`: several data files could take a variable; `warning`: from the planner;
	 *  `ci-failed`, `ci-timeout`: after a commit, the ARC's CI did not rebuild the RO-Crate (W9). */
	kind: 'rejected' | 'batch-rejected' | 'tie-break' | 'warning' | 'ci-failed' | 'ci-timeout';
	message: string;
	/** ISO timestamps of the first and the latest batch that reported it */
	firstAt: string;
	lastAt: string;
	/** how many batches reported it */
	count: number;
}

export const etlStepStatus = pgEnum('etl_step_status', ['pending', 'success', 'failed']);

export const roCrateStaging = pgTable(
	'ro_crate_staging',
	{
		arcId: integer('arc_id').primaryKey(),
		// GitLab project `path` (URL slug) at last successful extract. Populated from
		// PLANTdataHUB rather than user input so BrAPI routes can resolve a repo-name
		// URL segment (e.g. `/SHAPE/brapi/v2/trials`) to an arcId without a live,
		// per-request GitLab lookup.
		path: text('path').notNull(),
		// The GitLab namespace (group) holding the project, at last successful extract. Load serves it as
		// the ARC's one BrAPI program: full path as its source id, name as programName. Null for a row
		// last extracted before these columns existed; the next Extract fills them.
		groupPath: text('group_path'),
		groupName: text('group_name'),
		rawRoCrate: jsonb('raw_ro_crate'),
		// The commit whose RO-Crate the last Extract read: the package file whose sha256 matched what was
		// downloaded, and the pipeline that built it (W9). Null when it could not be told.
		crateCommit: text('crate_commit'),

		extractStatus: etlStepStatus('extract_status').notNull().default('pending'),
		extractedAt: timestamp('extracted_at'),
		extractedBy: text('extracted_by').references(() => user.id, { onDelete: 'cascade' }),
		extractError: text('extract_error'),

		transformStatus: etlStepStatus('transform_status').notNull().default('pending'),
		transformedAt: timestamp('transformed_at'),
		transformedBy: text('transformed_by').references(() => user.id),
		transformError: text('transform_error'),

		loadStatus: etlStepStatus('load_status').notNull().default('pending'),
		loadedAt: timestamp('loaded_at'),
		loadedBy: text('loaded_by').references(() => user.id),
		loadError: text('load_error'),

		// What Transform did with the ARC's data files: rows it could not place, curation problems.
		importReport: jsonb('import_report').$type<ImportReport>(),

		// Data files MIRA no longer writes to: after a write-back commit the file was not a Git LFS pointer
		// any more (docs/write-back-plan.md W7). Lifted by the writer once the file is LFS again.
		writeBlockedFiles: jsonb('write_blocked_files')
			.$type<WriteBlockedFile[]>()
			.notNull()
			.default([]),

		// What POST /observations did not write, and the routing choices it made (W8). Its own column, not
		// `import_report`: Transform rewrites that on every import, and these are not about the import.
		writeReport: jsonb('write_report').$type<WriteReportEntry[]>().notNull().default([]),

		createdAt: timestamp('created_at').defaultNow().notNull(),
		updatedAt: timestamp('updated_at')
			.defaultNow()
			.$onUpdate(() => new Date())
			.notNull()
	},
	(table) => [unique().on(table.path)]
);

/**
 * The data files an ARC's datamap describes (the tables the observations are read from), as Extract
 * downloaded them from the ARC's repository. Replaced as a whole on every Extract. A file that could
 * not be downloaded keeps a row with `error` set and no content, so Transform can report it.
 */
export const roCrateDataFile = pgTable(
	'ro_crate_data_file',
	{
		arcId: integer('arc_id')
			.notNull()
			.references(() => roCrateStaging.arcId, { onDelete: 'cascade' }),
		// Path inside the repository, exactly as the RO-Crate names the file.
		path: text('path').notNull(),
		content: bytea('content'),
		// SHA-256 of `content`, compared with the checksum the RO-Crate states for the file.
		sha256: text('sha256'),
		error: text('error'),
		fetchedAt: timestamp('fetched_at').defaultNow().notNull()
	},
	(table) => [primaryKey({ columns: [table.arcId, table.path] })]
);
