/**
 * `POST /observationunits` is resolve-only (docs/adr/0007-write-back-observations.md section 3,
 * docs/write-back-plan.md W5). GridScore posts the units that have data, without unit IDs, and goes
 * on with `POST /observations` only if the reply is **its own unit** with the server's identity
 * swapped in. So each posted unit is matched to the stored unit of the same study at the same grid
 * position (`positionCoordinateX`/`Y`, which Transform takes from the sample's Column and Row), and
 * the reply is the posted object with the stored `observationUnitDbId` and `observationUnitName`.
 * Nothing is created and nothing stored is changed.
 *
 * Pure: the caller loads the ARC's units of the posted studies and passes them in.
 */
import type { BrapiStatus } from '$lib/server/brapi/response';

/** A stored unit of the ARC, as far as matching needs it. */
export interface StoredUnit {
	id: string;
	name: string | null;
	studyId: string | null;
	positionX: string | null | undefined;
	positionY: string | null | undefined;
}

export interface ResolveResult {
	/** The resolved units, in the order they were posted (unresolved ones left out). */
	data: Record<string, unknown>[];
	/** One ERROR per unit that was left out. */
	status: BrapiStatus[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A grid coordinate as text, so `"7"`, `7` and `" 07 "` match. Anything else is compared as trimmed
 *  text; an empty or missing coordinate is undefined and never matches. */
export function coordinate(value: unknown): string | undefined {
	if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
	if (typeof value !== 'string') return undefined;
	const text = value.trim();
	if (text === '') return undefined;
	return /^\d+$/.test(text) ? String(Number(text)) : text;
}

const key = (studyId: string, x: string, y: string) => JSON.stringify([studyId, x, y]);

/** The posted `studyDbId`s, for the caller's query. Only strings: anything else cannot match. */
export function postedStudyIds(posted: unknown[]): string[] {
	return [
		...new Set(
			posted
				.map((unit) => (isObject(unit) ? unit.studyDbId : undefined))
				.filter((id): id is string => typeof id === 'string')
		)
	];
}

export function resolveUnits(posted: unknown[], stored: StoredUnit[]): ResolveResult {
	const byPosition = new Map<string, StoredUnit[]>();
	for (const unit of stored) {
		const x = coordinate(unit.positionX);
		const y = coordinate(unit.positionY);
		if (!unit.studyId || x === undefined || y === undefined) continue;
		const k = key(unit.studyId, x, y);
		byPosition.set(k, [...(byPosition.get(k) ?? []), unit]);
	}

	const data: Record<string, unknown>[] = [];
	const status: BrapiStatus[] = [];
	const fail = (index: number, message: string) =>
		status.push({
			message: `Observation unit at index ${index}: ${message}`,
			messageType: 'ERROR'
		});

	posted.forEach((unit, index) => {
		if (!isObject(unit)) return fail(index, 'not an object');
		const studyId = unit.studyDbId;
		if (typeof studyId !== 'string' || studyId === '') return fail(index, 'no studyDbId');
		const position = isObject(unit.observationUnitPosition)
			? unit.observationUnitPosition
			: undefined;
		const x = coordinate(position?.positionCoordinateX);
		const y = coordinate(position?.positionCoordinateY);
		if (x === undefined || y === undefined)
			return fail(
				index,
				'no observationUnitPosition.positionCoordinateX and positionCoordinateY; units are matched by grid position'
			);
		const where = `study ${studyId}, positionCoordinateX ${x}, positionCoordinateY ${y}`;
		const matches = byPosition.get(key(studyId, x, y)) ?? [];
		if (matches.length === 0)
			return fail(
				index,
				`no observation unit of this ARC at ${where}. MIRA does not create units: add the unit to the ARC`
			);
		if (matches.length > 1)
			return fail(
				index,
				`${matches.length} observation units of this ARC are at ${where}, so it cannot tell which one is meant`
			);
		data.push({
			// BrAPI's empty defaults for what GridScore does not send, as in the replies GridScore accepted (captures A4, A6, A11, A12)
			additionalInfo: {},
			externalReferences: [],
			...unit,
			observationUnitDbId: matches[0].id,
			observationUnitName: matches[0].name,
			observations: null
		});
	});
	return { data, status };
}
