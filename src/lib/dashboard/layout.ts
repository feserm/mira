/** The layout rules of the dashboard grid (ADR 0006). Pure functions on arrays of tiles: no Svelte, no DOM, so
 *  `parseDashboard` on the server and the grid in the browser apply the same rules. Every function returns a
 *  new array in the input's order and leaves its input alone.
 *
 *  The rules never move a tile sideways on their own: a tile in the way is pushed down, and a gap closes by
 *  tiles rising. Only the tile being moved changes column. */
import { GRID_COLUMNS, MAX_H, widget, type DashboardLayoutItem } from './widgets';

export type Rect = { x: number; y: number; w: number; h: number };
export type Direction = 'up' | 'down' | 'left' | 'right';

export const collides = (a: Rect, b: Rect) =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const byPosition = <T extends Rect>(items: T[]) =>
	items
		.map((item, index) => ({ item, index }))
		.sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)
		.map(({ index }) => index);

/** Resolves overlaps: tiles taken by `y`, then `x`, then index (`firstId`, if given, before all of them); a
 *  tile that overlaps one taken earlier moves down until it is free. A layout without overlaps is returned
 *  unchanged, gaps included. */
export function pack(items: DashboardLayoutItem[], firstId?: string): DashboardLayoutItem[] {
	const out = items.map((item) => ({ ...item }));
	const order = byPosition(out);
	const first = out.findIndex((item) => item.id === firstId);
	if (first >= 0) {
		order.splice(order.indexOf(first), 1);
		order.unshift(first);
	}
	const placed: Rect[] = [];
	for (const index of order) {
		const item = out[index];
		while (placed.some((other) => collides(item, other))) item.y++;
		placed.push(item);
	}
	return out;
}

/** Each tile, top to bottom, rises while the cells above it are free. Never sideways. */
export function compactUp(items: DashboardLayoutItem[]): DashboardLayoutItem[] {
	const out = items.map((item) => ({ ...item }));
	for (const index of byPosition(out)) {
		const item = out[index];
		const others = out.filter((_, i) => i !== index);
		while (item.y > 0 && !others.some((other) => collides({ ...item, y: item.y - 1 }, other)))
			item.y--;
	}
	return out;
}

/** The size a widget may have: its minimum, the 12 columns and `MAX_H` rows. */
export function clampSize(item: Pick<DashboardLayoutItem, 'type'>, w: number, h: number) {
	const { minW, minH } = widget(item.type);
	return {
		w: Math.min(Math.max(Math.round(w), minW), GRID_COLUMNS),
		h: Math.min(Math.max(Math.round(h), minH), MAX_H)
	};
}

/** Puts one tile at `rect` (clamped to its limits and the grid), pushes what it lands on down, and closes
 *  gaps. `moveTo` and `resizeTo` are this with one half of `rect` unchanged; the grid's keyboard path,
 *  which can move and resize in one pick-up, calls it directly. */
export function place(items: DashboardLayoutItem[], id: string, rect: Rect): DashboardLayoutItem[] {
	const item = items.find((candidate) => candidate.id === id);
	if (!item) return items;
	const { w, h } = clampSize(item, rect.w, rect.h);
	const x = Math.min(Math.max(Math.round(rect.x), 0), GRID_COLUMNS - w);
	const y = Math.max(Math.round(rect.y), 0);
	const moved = items.map((candidate) =>
		candidate.id === id ? { ...candidate, x, y, w, h } : candidate
	);
	return compactUp(pack(moved, id));
}

export function moveTo(items: DashboardLayoutItem[], id: string, x: number, y: number) {
	const item = items.find((candidate) => candidate.id === id);
	return item ? place(items, id, { ...item, x, y }) : items;
}

/** Resizes from the bottom right corner: the tile keeps its column, so the width stops at the grid's edge.
 *  Only a minimum wider than the columns left of the tile moves it left. */
export function resizeTo(items: DashboardLayoutItem[], id: string, w: number, h: number) {
	const item = items.find((candidate) => candidate.id === id);
	return item ? place(items, id, { ...item, w: Math.min(w, GRID_COLUMNS - item.x), h }) : items;
}

/** One step for the menu and the keyboard: up and down swap with the tile in the way, left and right jump to
 *  the next place in the row where the tile fits. `null` when the tile cannot go that way. */
export function step(
	items: DashboardLayoutItem[],
	id: string,
	direction: Direction
): DashboardLayoutItem[] | null {
	const item = items.find((candidate) => candidate.id === id);
	if (!item) return null;
	const others = items.filter((candidate) => candidate.id !== id);
	let next: DashboardLayoutItem[];

	if (direction === 'up' || direction === 'down') {
		const probe = { ...item, y: item.y + (direction === 'up' ? -1 : 1) };
		const inWay = others
			.filter((other) => collides(probe, other))
			.sort((a, b) => a.y - b.y || a.x - b.x);
		if (direction === 'up') {
			if (item.y === 0) return null;
			// the nearest top among the tiles above; with none, one row up (a layout with a gap above)
			const target = inWay.length ? Math.max(...inWay.map((other) => other.y)) : item.y - 1;
			next = moveTo(items, id, item.x, target);
		} else {
			// the tile below takes this one's row, which pushes this one under it
			const below = inWay[0];
			if (!below) return null;
			next = moveTo(items, below.id, below.x, item.y);
		}
	} else {
		const delta = direction === 'left' ? -1 : 1;
		let x = item.x + delta;
		while (
			x >= 0 &&
			x + item.w <= GRID_COLUMNS &&
			others.some((other) => collides({ ...item, x }, other))
		)
			x += delta;
		if (x < 0 || x + item.w > GRID_COLUMNS) return null;
		next = moveTo(items, id, x, item.y);
	}

	const after = next.find((candidate) => candidate.id === id)!;
	const moved = {
		up: after.y < item.y,
		down: after.y > item.y,
		left: after.x < item.x,
		right: after.x > item.x
	}[direction];
	return moved ? next : null;
}

/** The first place, row by row and left to right, where a `w` × `h` tile overlaps nothing. */
export function findSpace(items: Rect[], w: number, h: number): { x: number; y: number } {
	w = Math.min(w, GRID_COLUMNS);
	for (let y = 0; ; y++)
		for (let x = 0; x + w <= GRID_COLUMNS; x++)
			if (!items.some((other) => collides({ x, y, w, h }, other))) return { x, y };
}
