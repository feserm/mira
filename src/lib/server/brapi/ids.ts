/**
 * Deterministic DbIds for every arc-scoped BrAPI row (docs/adr/0007-write-back-observations.md,
 * section 3 and 11).
 *
 * A row's id is a version 5 UUID over its ARC, its SQL table name and its source id, so the same
 * row gets the same id in any database, after any re-import, and before it is even stored:
 * `POST /observations` answers with the `observationDbId` a later `GET` serves, although the row
 * only reaches the database with the ARC's next import.
 *
 * This module must stay free of `$app/*`, `$lib/server/env` and the database: Load runs it in the
 * ETL worker bundle, and the write path runs it in the web app without a database round trip.
 *
 * Version 5 is built on `node:crypto`'s SHA-1 (RFC 9562, section 5.5) rather than the `uuid`
 * package: it is a dozen lines, `node:crypto` has no v5 of its own, and a dependency for it would
 * be one more package to keep updated. ids.test.ts checks it against published vectors.
 */
import { createHash } from 'node:crypto';

/**
 * The namespace of every MIRA DbId. **Never change it**: every id MIRA has handed out (to GridScore,
 * to any client that stored one) is derived from it, and a new value would give every row a new id.
 * It is a random version 4 UUID, generated once for this purpose.
 */
export const MIRA_NAMESPACE = 'd9d39fb9-453f-4cbf-948b-7c5a582553e2';

/** RFC 9562 version 5 UUID of `name` (UTF-8) in `namespace`. */
export function uuidv5(name: string, namespace: string): string {
	const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
	if (ns.length !== 16) throw new Error(`Not a UUID: ${namespace}`);
	const bytes = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
	bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10 (RFC 9562)
	const hex = bytes.toString('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The DbId of the row with `sourceId` in the arc-scoped table `table` (its SQL name, e.g.
 * `observation_unit`) of ARC `arcId`. Changing this formula, or the inputs Load passes it, changes
 * every id MIRA serves.
 */
export function brapiId(arcId: number, table: string, sourceId: string): string {
	return uuidv5(`${arcId}|${table}|${sourceId}`, MIRA_NAMESPACE);
}
