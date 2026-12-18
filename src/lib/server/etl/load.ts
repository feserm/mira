import { and, eq, getTableColumns, getTableName, inArray, notInArray, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { brapiId } from '$lib/server/brapi/ids';
import { db } from '$lib/server/db';
import {
	trial,
	contact,
	trialContact,
	study,
	studyContact,
	location,
	germplasm,
	observationUnit,
	observation,
	observationVariable,
	studyObservationVariable,
	trait,
	method,
	scale,
	image,
	event,
	program,
	roCrateStaging
} from '$lib/server/db/schema';
import type { NewObservationUnit } from '$lib/types/brapi/phenotyping';
import type { TransformResult } from './transform';
import { lockArc } from './queue';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ArcScopedTable = PgTable & { id: PgColumn; arcId: PgColumn; sourceId: PgColumn };

const IDENTITY_COLUMNS = ['id', 'createdAt', 'arcId', 'sourceId'] as const;

function conflictUpdateSet(table: PgTable) {
	return Object.fromEntries(
		Object.entries(getTableColumns(table))
			.filter(([key]) => !(IDENTITY_COLUMNS as readonly string[]).includes(key))
			.map(([key, column]) => [key, sql.raw(`excluded.${column.name}`)])
	);
}

// Postgres takes at most 65535 bind parameters per statement; an ARC's observations need far more.
const MAX_PARAMETERS = 60_000;

// Drizzle's column typings don't generalize across heterogeneous PgTables well enough
// for a fully type-checked generic upsert; call sites already pass well-typed NewX[]
// arrays, which is where the type safety that matters actually lives.
// sourceId is returned alongside id so callers can resolve a specific upserted row by its
// natural (arcId, sourceId) key instead of trusting RETURNING to preserve input row order.
//
// Every row's id is brapiId(arcId, <SQL table name>, sourceId) (src/lib/server/brapi/ids.ts), so
// the same row has the same DbId in any database and the write path can name it before it is
// loaded. The id is only set on insert: conflictUpdateSet leaves it alone, so a row keeps the id it
// was inserted with. A row without a sourceId would have no deterministic id, and Postgres never
// matches a null in the (arc_id, source_id) conflict target, so it is refused.
async function upsertArcScoped(
	tx: Tx,
	arcId: number,
	table: ArcScopedTable,
	rows: Record<string, unknown>[]
): Promise<{ id: string; sourceId: string | null }[]> {
	if (rows.length === 0) return [];
	const tableName = getTableName(table);
	rows = rows.map((row) => {
		const sourceId = row.sourceId;
		if (typeof sourceId !== 'string' || sourceId === '') {
			throw new Error(`A ${tableName} row of ARC ${arcId} has no sourceId`);
		}
		if (row.arcId !== arcId) {
			throw new Error(
				`A ${tableName} row of ARC ${String(row.arcId)} was loaded into ARC ${arcId}`
			);
		}
		return { ...row, id: brapiId(arcId, tableName, sourceId) };
	});
	// Drizzle binds every column of the table for every row (unset ones as DEFAULT).
	const perRow = Object.keys(getTableColumns(table)).length;
	const batchSize = Math.max(1, Math.floor(MAX_PARAMETERS / perRow));
	const upserted: { id: string; sourceId: string | null }[] = [];
	for (let start = 0; start < rows.length; start += batchSize) {
		upserted.push(
			...((await tx
				.insert(table)
				.values(rows.slice(start, start + batchSize) as never[])
				.onConflictDoUpdate({
					target: [table.arcId, table.sourceId],
					set: conflictUpdateSet(table) as never
				})
				.returning({ id: table.id as never, sourceId: table.sourceId as never })) as {
				id: string;
				sourceId: string | null;
			}[])
		);
	}
	return upserted;
}

/**
 * The ARC is the source of truth, so a row whose source id is no longer in the import was removed
 * from the ARC and must stop being served. Every BrAPI table is per ARC
 * (docs/adr/0005-faithful-arc-view.md), so this never touches another ARC's rows.
 */
async function pruneArcScoped(
	tx: Tx,
	table: ArcScopedTable,
	arcId: number,
	keep: (string | null | undefined)[]
): Promise<void> {
	const ids = keep.filter((id): id is string => !!id);
	// One array parameter rather than one parameter per id: the keep list of observations is longer
	// than a statement may have parameters.
	await tx
		.delete(table)
		.where(
			and(
				eq(table.arcId, arcId),
				ids.length ? sql`not (${table.sourceId} = any(${sql.param(ids)}::text[]))` : undefined
			)
		);
}

/**
 * Persists a Transform stage result into the BrAPI tables, every one of them per ARC and upserted on
 * (arc_id, source_id) — so loading one ARC never changes what another serves. Studies are attached
 * to the ARC's single trial, and contacts are linked to their owning trial or study via
 * trial_contact / study_contact, by contact sourceId; locations are linked via study.locationId, by
 * location sourceId. Germplasm is upserted standalone. Observation units are linked to their
 * owning study via studyId, resolved from result.studyObservationUnits now that studies have an
 * id, to the germplasm they were
 * sampled from via germplasmId, resolved from result.observationUnitGermplasm now that germplasm
 * has an id, to the ARC's single trial via trialId, taken directly from trialId above (no link
 * array needed, unlike studyId/germplasmId, since every observation unit belongs to the same one
 * trial), and to a location via locationId, inherited from its study's location (looked up in
 * locationIdByStudySourceId by the same studySourceId, since an observation unit has no location
 * of its own in the source data). The ARC's one program is not in the RO-Crate: it is the GitLab
 * group holding the project, as Extract recorded it on the staging row, and the trial points at it;
 * without a recorded group the ARC has no program. Season and the other tables Transform doesn't
 * populate yet are left alone.
 */
export async function loadEntities(result: TransformResult, arcId: number): Promise<void> {
	await db.transaction(async (tx) => {
		// One Load per ARC at a time, even if two workers briefly believe they own the same job.
		await lockArc(tx, arcId);

		// The program first: the trial points at it.
		const [group] = await tx
			.select({ path: roCrateStaging.groupPath, name: roCrateStaging.groupName })
			.from(roCrateStaging)
			.where(eq(roCrateStaging.arcId, arcId));
		const programRows = group?.path
			? [{ arcId, sourceId: group.path, name: group.name || group.path }]
			: [];
		const [programRow] = await upsertArcScoped(tx, arcId, program, programRows);

		const trialRows = await upsertArcScoped(
			tx,
			arcId,
			trial,
			result.trials.map((t) => ({ ...t, programId: programRow?.id ?? null }))
		);
		// The trial no longer points at a program the ARC has left.
		await pruneArcScoped(
			tx,
			program,
			arcId,
			programRows.map((r) => r.sourceId)
		);

		// transformRoCrate emits investigation-level contacts and studies, which belong to
		// that investigation's single trial (exactly one trial per ARC by construction).
		// Fail loudly rather than silently drop or mislink them if that ever changes.
		const needsTrial = result.trialContacts.length > 0 || result.studies.length > 0;
		if (needsTrial && trialRows.length !== 1) {
			throw new Error(
				`Expected exactly one trial to attach studies/contacts to, got ${trialRows.length}`
			);
		}
		const trialId = trialRows[0]?.id;

		const idsBySourceId = async (table: ArcScopedTable, rows: Record<string, unknown>[]) =>
			new Map((await upsertArcScoped(tx, arcId, table, rows)).map((r) => [r.sourceId, r.id]));
		const contactIdOf = (sourceId: string) => {
			const contactId = contactIds.get(sourceId);
			if (!contactId) throw new Error(`Contact "${sourceId}" not found while linking it`);
			return contactId;
		};

		const contactIds = await idsBySourceId(contact, result.contacts);
		const trialContactIds = result.trialContacts.map(contactIdOf);
		for (const contactId of trialContactIds) {
			await tx
				.insert(trialContact)
				.values({ trialId: trialId!, contactId })
				.onConflictDoNothing({ target: [trialContact.trialId, trialContact.contactId] });
		}

		// Studies hold their location via a plain locationId column (a study has at most one), so
		// locations must be upserted before the study rows are built.
		const locationIds = await idsBySourceId(location, result.locations);
		const locationIdByStudySourceId = new Map(
			result.studyLocations.map(({ studySourceId, locationSourceId }) => [
				studySourceId,
				locationIds.get(locationSourceId)
			])
		);

		const studyRows = await upsertArcScoped(
			tx,
			arcId,
			study,
			result.studies.map((s) => ({
				...s,
				trialId,
				locationId: (s.sourceId && locationIdByStudySourceId.get(s.sourceId)) ?? null
			}))
		);
		const studyIdBySourceId = new Map(studyRows.map((s) => [s.sourceId, s.id]));

		const studyContactKeys = new Set<string>();
		for (const { studySourceId, contactSourceId } of result.studyContacts) {
			const studyId = studyIdBySourceId.get(studySourceId);
			if (!studyId) {
				throw new Error(`Study "${studySourceId}" not found while linking its contacts`);
			}
			const contactId = contactIdOf(contactSourceId);
			studyContactKeys.add(`${studyId}:${contactId}`);
			await tx
				.insert(studyContact)
				.values({ studyId, contactId })
				.onConflictDoNothing({ target: [studyContact.studyId, studyContact.contactId] });
		}

		const germplasmIds = await idsBySourceId(germplasm, result.germplasm);

		// Studies are already upserted above, so (unlike study.locationId) each observation unit's
		// studyId can be resolved directly off studyIdBySourceId -- the WeakMap here only carries
		// that resolved id from result.studyObservationUnits (keyed by object reference, since the
		// link holds the NewObservationUnit row itself) across to the row just before insert.
		const studyIdByObservationUnitRow = new WeakMap<NewObservationUnit, string>();
		for (const { studySourceId, observationUnit: unitRow } of result.studyObservationUnits) {
			const studyId = studyIdBySourceId.get(studySourceId);
			if (!studyId) {
				throw new Error(`Study "${studySourceId}" not found while linking its observation units`);
			}
			studyIdByObservationUnitRow.set(unitRow, studyId);
		}
		const germplasmIdByObservationUnitRow = new WeakMap<NewObservationUnit, string>();
		for (const { observationUnit: unitRow, germplasmSourceId } of result.observationUnitGermplasm) {
			const germplasmId = germplasmIds.get(germplasmSourceId);
			if (germplasmId) germplasmIdByObservationUnitRow.set(unitRow, germplasmId);
		}

		// Reuses locationIdByStudySourceId (built above for study.locationId) rather than
		// re-deriving it from result.studyLocations -- an observation unit's location is just its
		// study's location, so it only needs to be looked up via the same studySourceId already
		// carried by result.studyObservationUnits.
		const locationIdByObservationUnitRow = new WeakMap<NewObservationUnit, string>();
		for (const { studySourceId, observationUnit: unitRow } of result.studyObservationUnits) {
			const locationId = locationIdByStudySourceId.get(studySourceId);
			if (locationId) locationIdByObservationUnitRow.set(unitRow, locationId);
		}
		const unitRows = result.observationUnits.map((row) => ({
			...row,
			studyId: studyIdByObservationUnitRow.get(row) ?? null,
			germplasmId: germplasmIdByObservationUnitRow.get(row) ?? null,
			// Every observation unit belongs to the ARC's single trial (exactly one trial per
			// ARC by construction, same invariant the contacts/studies attachment above relies
			// on), so trialId is just the trial upserted at the top of this transaction --
			// unlike studyId/germplasmId, no per-row link array is needed to resolve it.
			trialId: trialId ?? null,
			locationId: locationIdByObservationUnitRow.get(row) ?? null
		}));
		const unitIds = new Map(
			(await upsertArcScoped(tx, arcId, observationUnit, unitRows)).map((u) => [u.sourceId, u.id])
		);
		const unitBySourceId = new Map(unitRows.map((row) => [row.sourceId, row]));

		// Trait, method and scale first: a variable needs all three ids (see observations.ts).
		const traitIds = await idsBySourceId(trait, result.traits);
		const methodIds = await idsBySourceId(method, result.methods);
		const scaleIds = await idsBySourceId(scale, result.scales);
		const variableIds = await idsBySourceId(
			observationVariable,
			result.observationVariables.map(
				({ traitSourceId, methodSourceId, scaleSourceId, ...variable }) => ({
					...variable,
					traitId: traitIds.get(traitSourceId),
					methodId: methodIds.get(methodSourceId),
					scaleId: scaleIds.get(scaleSourceId)
				})
			)
		);

		const studyVariableKeys = new Set<string>();
		for (const link of result.studyObservationVariables) {
			const studyId = studyIdBySourceId.get(link.studySourceId);
			const observationVariableId = variableIds.get(link.observationVariableSourceId);
			if (!studyId || !observationVariableId) continue;
			studyVariableKeys.add(`${studyId}:${observationVariableId}`);
			await tx
				.insert(studyObservationVariable)
				.values({ studyId, observationVariableId })
				.onConflictDoNothing({
					target: [studyObservationVariable.studyId, studyObservationVariable.observationVariableId]
				});
		}

		// An observation's study and germplasm are its observation unit's.
		await upsertArcScoped(
			tx,
			arcId,
			observation,
			result.observations.map(
				({ observationUnitSourceId, observationVariableSourceId, ...row }) => {
					const unit = unitBySourceId.get(observationUnitSourceId);
					return {
						...row,
						observationUnitId: unitIds.get(observationUnitSourceId) ?? null,
						observationVariableId: variableIds.get(observationVariableSourceId) ?? null,
						studyId: unit?.studyId ?? null,
						germplasmId: unit?.germplasmId ?? null
					};
				}
			)
		);
		await upsertArcScoped(tx, arcId, image, result.images);
		await upsertArcScoped(tx, arcId, event, result.events);

		// Prune what the ARC no longer contains, children before parents (observation units and
		// observations reference their study without a cascade).
		await pruneArcScoped(
			tx,
			observation,
			arcId,
			result.observations.map((r) => r.sourceId)
		);
		await pruneArcScoped(
			tx,
			observationVariable,
			arcId,
			result.observationVariables.map((r) => r.sourceId)
		);
		for (const [table, rows] of [
			[trait, result.traits],
			[method, result.methods],
			[scale, result.scales]
		] as const) {
			await pruneArcScoped(
				tx,
				table,
				arcId,
				rows.map((r) => r.sourceId)
			);
		}
		await pruneArcScoped(
			tx,
			image,
			arcId,
			result.images.map((r) => r.sourceId)
		);
		await pruneArcScoped(
			tx,
			event,
			arcId,
			result.events.map((r) => r.sourceId)
		);
		await pruneArcScoped(
			tx,
			observationUnit,
			arcId,
			result.observationUnits.map((r) => r.sourceId)
		);
		await pruneArcScoped(
			tx,
			study,
			arcId,
			result.studies.map((r) => r.sourceId)
		);

		// Contact links of this ARC's trial and studies (a study deleted above took its links with it).
		if (trialId) {
			await tx
				.delete(trialContact)
				.where(
					and(
						eq(trialContact.trialId, trialId),
						trialContactIds.length ? notInArray(trialContact.contactId, trialContactIds) : undefined
					)
				);
		}
		const arcStudyIds = [...studyIdBySourceId.values()];
		if (arcStudyIds.length) {
			// Variables a study no longer measures (a deleted variable took its links with it).
			const variableLinks = await tx
				.select()
				.from(studyObservationVariable)
				.where(inArray(studyObservationVariable.studyId, arcStudyIds));
			for (const link of variableLinks) {
				if (studyVariableKeys.has(`${link.studyId}:${link.observationVariableId}`)) continue;
				await tx.delete(studyObservationVariable).where(eq(studyObservationVariable.id, link.id));
			}

			const existing = await tx
				.select()
				.from(studyContact)
				.where(inArray(studyContact.studyId, arcStudyIds));
			for (const link of existing) {
				if (studyContactKeys.has(`${link.studyId}:${link.contactId}`)) continue;
				await tx
					.delete(studyContact)
					.where(
						and(eq(studyContact.studyId, link.studyId), eq(studyContact.contactId, link.contactId))
					);
			}
		}

		// Last, once nothing kept points at them any more: studies and observation units reference
		// locations, observation units and observations reference germplasm, without a cascade.
		for (const [table, rows] of [
			[contact, result.contacts],
			[location, result.locations],
			[germplasm, result.germplasm]
		] as const) {
			await pruneArcScoped(
				tx,
				table,
				arcId,
				rows.map((r) => r.sourceId)
			);
		}
	});
}
