/**
 * The reply of `POST /observations` (docs/write-back-plan.md W8), from what was posted and what the
 * writer made of it. Pure. Every observation that was written or already in the ARC is echoed, in the
 * posted order, as the posted object with MIRA's identity swapped in (the echo style of
 * `POST /observationunits`, W5): its deterministic `observationDbId`, which a later GET serves, the
 * unit's and the variable's names, and the unit's `studyDbId`. Everything else the client sent stays as
 * sent, the value too. A rejected observation is left out and named in `metadata.status`.
 */
import type { BrapiStatus } from '$lib/server/brapi/response';
import type { WriteBlockedFile } from '$lib/server/db/schema';
import { blockedMessage } from './gitlab';
import type { ObservationOutcome, PlanReport, PostedObservation } from './plan';
import type { NewWriteReportEntry } from './report';

type Json = Record<string, unknown>;

/** The ARC's units and variables by DbId, as stored by the last import. */
export interface ReplyNames {
	units: Map<string, { name: string | null; studyDbId: string | null }>;
	variables: Map<string, string | null>;
}

export interface ReplyInput {
	/** the body as posted */
	posted: unknown[];
	/** one per posted observation, in the posted order */
	outcomes: ObservationOutcome[];
	report: PlanReport;
	names: ReplyNames;
	/** the commit written; undefined when there was nothing to write */
	commit?: string;
	/** MIRA re-imports the ARC by itself once its CI has rebuilt the RO-Crate (W9) */
	reimportQueued?: boolean;
	blocked?: WriteBlockedFile[];
	unchecked?: string[];
	/** from the readiness check: the write credential expires soon */
	credentialWarning?: string;
}

export interface Reply {
	data: Json[];
	status: BrapiStatus[];
	/** what the ARC page's write report gets from this batch */
	report: NewWriteReportEntry[];
}

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null =>
	typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;

/** A client-sent string in a message on the ARC page: one line, bounded. */
const shown = (value: unknown, fallback: string) => {
	const s = text(value)?.replace(/\s+/g, ' ').trim();
	return s ? JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}...` : s) : fallback;
};

/** The fields the planner reads, from one posted item (anything but an object reads as empty, and
 *  every field that is not text as missing, so the planner rejects it row by row). */
export function toPostedObservation(item: unknown): PostedObservation {
	const o = isObject(item) ? item : {};
	return {
		observationUnitDbId: text(o.observationUnitDbId),
		observationVariableDbId: text(o.observationVariableDbId),
		studyDbId: text(o.studyDbId),
		value: text(o.value),
		observationTimeStamp: text(o.observationTimeStamp),
		collector: text(o.collector),
		// GridScore: 'single' for a trait without repeats, 'multi' for one with (ADR 0007 section 12).
		single: isObject(o.additionalInfo) && o.additionalInfo.traitMType === 'single'
	};
}

/** The distinct `uploadedBy` values the client sent, for the commit's trailers. */
export function clientUploaders(posted: unknown[]): string[] {
	const values = posted.flatMap((o) =>
		isObject(o) && typeof o.uploadedBy === 'string' && o.uploadedBy.trim()
			? [o.uploadedBy.trim()]
			: []
	);
	return [...new Set(values)];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The note that every 200 carries: a GET serves the observations only after the next import. With a
 *  commit, MIRA starts that import itself once PLANTdataHUB has rebuilt the RO-Crate (W9). */
export function eventualConsistencyNote(
	commit: string | undefined,
	reimportQueued = false
): string {
	if (commit && reimportQueued)
		return `Written to the ARC in commit ${commit.slice(0, 8)}. The observations appear in GET /observations after MIRA has imported the ARC again, which it does by itself once PLANTdataHUB has rebuilt the ARC's RO-Crate (usually within a few minutes); the ARC's page in MIRA shows the progress.`;
	const what = commit
		? `Written to the ARC in commit ${commit.slice(0, 8)}.`
		: 'Nothing new to write: no commit was made.';
	return `${what} The observations appear in GET /observations after MIRA next imports the ARC, once PLANTdataHUB has rebuilt its RO-Crate; if that does not happen by itself, start the import on the ARC's page in MIRA.`;
}

export function buildReply(input: ReplyInput): Reply {
	const { posted, outcomes, names } = input;
	const data: Json[] = [];
	const status: BrapiStatus[] = [];
	const report: NewWriteReportEntry[] = [];

	outcomes.forEach((outcome, index) => {
		const item = isObject(posted[index]) ? posted[index] : {};
		if (outcome.status === 'rejected') {
			status.push({
				messageType: 'ERROR',
				message: `Observation at index ${index} (${outcome.reason}): ${outcome.message}. Not written.`
			});
			const unit = names.units.get(text(item.observationUnitDbId) ?? '');
			const variable = names.variables.get(text(item.observationVariableDbId) ?? '');
			report.push({
				kind: 'rejected',
				message: `Not written (${outcome.reason}): unit ${unit?.name ? JSON.stringify(unit.name) : shown(item.observationUnitDbId, 'missing')}, variable ${variable ? JSON.stringify(variable) : shown(item.observationVariableDbId, 'missing')}, time ${shown(item.observationTimeStamp, 'missing')}: ${outcome.message}.`
			});
			return;
		}
		const unitDbId = text(item.observationUnitDbId)?.trim() ?? '';
		const unit = names.units.get(unitDbId);
		const variableDbId = text(item.observationVariableDbId)?.trim() ?? '';
		data.push({
			additionalInfo: {},
			externalReferences: [],
			...item,
			observationDbId: outcome.observationDbId,
			observationUnitName: unit?.name ?? item.observationUnitName ?? null,
			observationVariableName:
				names.variables.get(variableDbId) ?? item.observationVariableName ?? null,
			studyDbId: unit?.studyDbId ?? item.studyDbId ?? null
		});
	});

	const created = outcomes.filter((o) => o.status === 'created').length;
	const exists = outcomes.filter((o) => o.status === 'exists').length;
	const rejected = outcomes.length - created - exists;
	const replaced = input.report.replaced.length;
	const replacedText = replaced
		? `, ${plural(replaced, 'earlier value')} replaced (variables that hold one value per unit)`
		: '';
	status.unshift({
		messageType: 'INFO',
		message: `${plural(created, 'observation')} written, ${exists} already in the ARC, ${rejected} rejected${replacedText}. ${eventualConsistencyNote(input.commit, input.reimportQueued)}`
	});

	for (const t of input.report.tieBreaks) {
		const message = `Several data files can take "${t.variable}" for study "${t.study}" (${t.candidates.join(', ')}); written to ${t.chosen}, the last in investigation order.`;
		status.push({ messageType: 'WARN', message });
		report.push({ kind: 'tie-break', message });
	}
	for (const message of input.report.warnings) {
		status.push({ messageType: 'WARN', message });
		report.push({ kind: 'warning', message });
	}
	for (const file of input.blocked ?? []) {
		status.push({ messageType: 'WARN', message: blockedMessage(file) });
	}
	for (const path of input.unchecked ?? []) {
		status.push({
			messageType: 'WARN',
			message: `PLANTdataHUB did not answer when MIRA checked that ${path} is still stored in Git LFS after the commit. Check it on PLANTdataHUB: if the file now shows its content instead of an LFS pointer, store it in Git LFS again.`
		});
	}
	if (input.credentialWarning) {
		status.push({ messageType: 'WARN', message: input.credentialWarning });
	}
	return { data, status, report };
}
