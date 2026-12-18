/** The newest write's re-import (docs/write-back-plan.md W9), from its `await_ci` job. */
export interface ReimportView {
	/** the write-back commit */
	commit: string;
	/** `waiting`: for the ARC's CI to rebuild the RO-Crate; `importing`: the crate is built, waiting for
	 *  the ARC's running import to end; `done`: an import reads the commit (or already had it);
	 *  `failed`: the CI failed or timed out, or PLANTdataHUB could not be asked (`message` says which). */
	state: 'waiting' | 'importing' | 'done' | 'failed';
	message: string | null;
	/** ISO timestamps: when the write was committed, when the wait ended */
	since: string;
	finishedAt: string | null;
}

/** The write-back panel of the ARC page (docs/write-back-plan.md W4). Never carries the secret. */
export interface WriteBackPanel {
	enabled: boolean;
	/** The ARC has a staging row; a credential needs one (it belongs to an imported ARC). */
	imported: boolean;
	/** Shows the form. The actions check the role again, with the user's own login and its effective role. */
	canManage: boolean;
	credential: {
		kind: 'project_service_account';
		botUsername: string;
		botName: string | null;
		expiresAt: string;
		createdAt: string;
		validatedAt: string | null;
		lastError: string | null;
	} | null;
	state: 'ready' | 'not-ready' | 'unavailable';
	message: string | null;
	fix: string | null;
	warning: string | null;
	branch: string | null;
	expiresInDays: number | null;
	/** Data files MIRA stopped writing to because a commit left them outside Git LFS (W7). */
	blockedFiles: { path: string; commit: string; reason: string; at: string; fix: string }[];
	/** What POST /observations did not write and the routing choices it made (W8), newest first. */
	writeReport: {
		kind: 'rejected' | 'batch-rejected' | 'tie-break' | 'warning' | 'ci-failed' | 'ci-timeout';
		message: string;
		firstAt: string;
		lastAt: string;
		count: number;
	}[];
	/** The newest write's re-import (W9); null before the first write. */
	reimport: ReimportView | null;
}

/** How a `POST /observations` batch ended (W8), for the request log line and the metrics. */
export type WriteOutcome =
	'committed' | 'nothing' | 'rejected' | 'refused' | 'conflict' | 'unavailable' | 'error';

/** What `POST /observations` leaves in `locals.write` for `observeRequest` (observability.ts) to log
 *  and count. Counts and the outcome only: never a value, a unit, a variable or a token. */
export interface WriteSummary {
	outcome: WriteOutcome;
	/** observations in the body */
	posted: number;
	/** what the planner made of them; zero when the batch never reached it */
	created: number;
	exists: number;
	rejected: number;
	/** values of the ARC that posted ones replaced (variables that hold one value per unit) */
	replaced?: number;
	/** the commit written, if any */
	commit?: string;
}
