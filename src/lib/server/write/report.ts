/**
 * The write report of an ARC (`ro_crate_staging.write_report`, docs/write-back-plan.md W8): what
 * `POST /observations` did not write and the routing choices it made, for the ARC page. ADR 0007 asks
 * for these in `import_report`, but Transform rewrites that column on every import, and these entries
 * are about writes, not imports, so they live in their own column and survive imports.
 *
 * GridScore re-sends every observation on every export, so the same rejection comes back with each
 * export: an entry is identified by its kind and message, and a repeat only moves `lastAt` and `count`.
 * The newest `MAX_ENTRIES` entries are kept. No posted value and no uploader is stored.
 */
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { roCrateStaging, type WriteReportEntry } from '$lib/server/db/schema';

export const MAX_ENTRIES = 50;

export type NewWriteReportEntry = Pick<WriteReportEntry, 'kind' | 'message'>;

/** The report with `entries` of one batch merged in: repeats counted, the newest first, capped. */
export function mergeWriteReport(
	report: WriteReportEntry[],
	entries: NewWriteReportEntry[],
	at: Date
): WriteReportEntry[] {
	const iso = at.toISOString();
	const key = (e: NewWriteReportEntry) => `${e.kind}\u0000${e.message}`;
	const byKey = new Map(report.map((e) => [key(e), e]));
	const seen = new Set<string>();
	for (const entry of entries) {
		const k = key(entry);
		if (seen.has(k)) continue; // once per batch
		seen.add(k);
		const known = byKey.get(k);
		byKey.set(
			k,
			known
				? { ...known, lastAt: iso, count: known.count + 1 }
				: { kind: entry.kind, message: entry.message, firstAt: iso, lastAt: iso, count: 1 }
		);
	}
	return [...byKey.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, MAX_ENTRIES);
}

/** Adds one batch's entries to the ARC's write report. Nothing happens for none. Two batches of one
 *  ARC update it one after the other (the staging row is locked). */
export async function recordWriteReport(
	arcId: number,
	entries: NewWriteReportEntry[],
	at = new Date()
): Promise<void> {
	if (entries.length === 0) return;
	await db.transaction(async (tx) => {
		const [row] = await tx
			.select({ report: roCrateStaging.writeReport })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, arcId))
			.for('update');
		if (!row) return;
		await tx
			.update(roCrateStaging)
			.set({ writeReport: mergeWriteReport(row.report, entries, at) })
			.where(eq(roCrateStaging.arcId, arcId));
	});
}
