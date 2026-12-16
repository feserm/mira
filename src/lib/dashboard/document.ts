/** The stored dashboard (`user_dashboards.layout`) and its two doors (ADR 0006). What is stored is untrusted:
 *  `parseDashboard` repairs it on every read and never throws, `serialiseDashboard` checks what a browser sends
 *  and refuses, naming the field, instead of repairing. A read never writes: a repaired layout is stored only
 *  when the user next saves. */
import { clampSize, collides, pack } from './layout';
import {
	GRID_COLUMNS,
	MAX_H,
	MAX_ITEMS,
	defaultLayout,
	isWidgetType,
	widget,
	type DashboardLayoutItem
} from './widgets';

export const DASHBOARD_VERSION = 1;
/** The lowest a tile may start: below it, the layout would need more rows than 20 tiles of `MAX_H` fill. */
const MAX_Y = MAX_ITEMS * MAX_H;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export type DashboardDocument = { version: typeof DASHBOARD_VERSION; items: DashboardLayoutItem[] };

export type DroppedReason =
	| 'not-an-object'
	| 'bad-id'
	| 'repeated-id'
	| 'unknown-type'
	| 'admin-only'
	| 'bad-position'
	| 'too-many';
export type DroppedTile = { index: number; id?: string; type?: string; reason: DroppedReason };

export type ParsedDashboard = {
	items: DashboardLayoutItem[];
	/** Tiles that were left out, and why. */
	dropped: DroppedTile[];
	/** The stored value was not a dashboard this build can read: the default layout replaced it. */
	reset: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads a stored layout. A bare array is version 0 (4 columns: `x` and `w` are multiplied by 3); a version
 *  newer than this build, or anything that is not a document, gives the default layout. Tiles of unknown
 *  widgets, with a bad or repeated id, or admin-only for a non-admin, are dropped; sizes are clamped to the
 *  widget's limits, tiles are moved inside the 12 columns, and overlaps are pushed down. */
export function parseDashboard(raw: unknown, { admin }: { admin: boolean }): ParsedDashboard {
	let tiles: unknown[];
	let scale: number;
	if (Array.isArray(raw)) [tiles, scale] = [raw, 3];
	else if (isRecord(raw) && raw.version === DASHBOARD_VERSION && Array.isArray(raw.items))
		[tiles, scale] = [raw.items, 1];
	else return { items: defaultLayout(admin), dropped: [], reset: true };

	const items: DashboardLayoutItem[] = [];
	const dropped: DroppedTile[] = [];
	const seen = new Set<string>();
	for (const [index, tile] of tiles.entries()) {
		if (!isRecord(tile)) {
			dropped.push({ index, reason: 'not-an-object' });
			continue;
		}
		const id = typeof tile.id === 'string' ? tile.id.slice(0, 64) : undefined;
		const type = typeof tile.type === 'string' ? tile.type.slice(0, 64) : undefined;
		const drop = (reason: DroppedReason) => dropped.push({ index, id, type, reason });
		const geometry = [tile.x, tile.y, tile.w, tile.h];

		if (typeof tile.id !== 'string' || !ID.test(tile.id)) drop('bad-id');
		else if (seen.has(tile.id)) drop('repeated-id');
		else if (!isWidgetType(tile.type)) drop('unknown-type');
		else if (widget(tile.type).adminOnly && !admin) drop('admin-only');
		else if (!geometry.every((n) => typeof n === 'number' && Number.isFinite(n)))
			drop('bad-position');
		else if (items.length === MAX_ITEMS) drop('too-many');
		else {
			seen.add(tile.id);
			const [x, y, w, h] = geometry as number[];
			const size = clampSize({ type: tile.type }, w * scale, h);
			items.push({
				id: tile.id,
				type: tile.type,
				x: Math.min(Math.max(Math.round(x * scale), 0), GRID_COLUMNS - size.w),
				y: Math.min(Math.max(Math.round(y), 0), MAX_Y),
				...size
			});
		}
	}
	return { items: pack(items), dropped, reset: false };
}

export type SerialiseResult =
	{ ok: true; document: DashboardDocument } | { ok: false; field: string; message: string };

/** Checks a layout sent by the browser and wraps it as a document. Refuses the first thing that is wrong. */
export function serialiseDashboard(raw: unknown, { admin }: { admin: boolean }): SerialiseResult {
	const refuse = (field: string, message: string) => ({ ok: false, field, message }) as const;
	if (!Array.isArray(raw)) return refuse('layout', 'must be an array of tiles');
	if (raw.length > MAX_ITEMS) return refuse('layout', `holds more than ${MAX_ITEMS} tiles`);

	const items: DashboardLayoutItem[] = [];
	for (const [index, tile] of raw.entries()) {
		const field = `layout[${index}]`;
		if (!isRecord(tile)) return refuse(field, 'must be an object');
		if (typeof tile.id !== 'string' || !ID.test(tile.id))
			return refuse(`${field}.id`, 'must be 1 to 64 letters, digits, "-" or "_"');
		if (items.some((item) => item.id === tile.id)) return refuse(`${field}.id`, 'repeats an id');
		if (!isWidgetType(tile.type)) return refuse(`${field}.type`, 'is not a widget');
		const { minW, minH, adminOnly } = widget(tile.type);
		if (adminOnly && !admin) return refuse(`${field}.type`, 'is for admins only');

		const { x, y, w, h } = tile;
		const limits = {
			w: [minW, GRID_COLUMNS],
			h: [minH, MAX_H],
			x: [0, GRID_COLUMNS - (typeof w === 'number' ? w : 0)],
			y: [0, MAX_Y]
		} as const;
		for (const key of ['w', 'h', 'x', 'y'] as const) {
			const value = tile[key];
			const [min, max] = limits[key];
			if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
				return refuse(`${field}.${key}`, `must be a whole number from ${min} to ${max}`);
		}
		const item = { id: tile.id, type: tile.type, x, y, w, h } as DashboardLayoutItem;
		const other = items.findIndex((placed) => collides(placed, item));
		if (other >= 0) return refuse(field, `overlaps layout[${other}]`);
		items.push(item);
	}
	return { ok: true, document: { version: DASHBOARD_VERSION, items } };
}
