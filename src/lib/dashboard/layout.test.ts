import { describe, expect, it } from 'vitest';
import {
	collides,
	compactUp,
	findSpace,
	moveTo,
	pack,
	place,
	resizeTo,
	step,
	type Direction,
	type Rect
} from './layout';
import {
	GRID_COLUMNS,
	MAX_H,
	WIDGET_TYPES,
	availableWidgets,
	defaultLayout,
	widget,
	type DashboardLayoutItem,
	type WidgetType
} from './widgets';

/** A tile of a widget whose minimum is 3 × 2 (ServerStats) unless `type` says otherwise. */
const tile = (
	id: string,
	x: number,
	y: number,
	w = 3,
	h = 2,
	type: WidgetType = 'ServerStats'
): DashboardLayoutItem => ({ id, type, x, y, w, h });
const at = (items: DashboardLayoutItem[]) =>
	Object.fromEntries(items.map(({ id, x, y, w, h }) => [id, [x, y, w, h]]));

/** Everything wrong with a layout: overlaps, tiles outside the grid, sizes outside a widget's limits. */
function problems(items: DashboardLayoutItem[]) {
	const found: string[] = [];
	for (const [i, a] of items.entries()) {
		const { minW, minH } = widget(a.type);
		if (![a.x, a.y, a.w, a.h].every(Number.isInteger)) found.push(`${a.id} not on whole cells`);
		if (a.x < 0 || a.y < 0 || a.x + a.w > GRID_COLUMNS) found.push(`${a.id} outside the grid`);
		if (a.w < minW || a.h < minH || a.h > MAX_H) found.push(`${a.id} outside its limits`);
		for (const b of items.slice(i + 1)) if (collides(a, b)) found.push(`${a.id} overlaps ${b.id}`);
	}
	return found;
}
const assertValid = (items: DashboardLayoutItem[]) => expect(problems(items)).toEqual([]);

describe('collides', () => {
	it.each<[string, Rect, Rect, boolean]>([
		['the same cell', { x: 0, y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: 1, h: 1 }, true],
		['side by side', { x: 0, y: 0, w: 2, h: 1 }, { x: 2, y: 0, w: 2, h: 1 }, false],
		['one above the other', { x: 0, y: 0, w: 2, h: 2 }, { x: 0, y: 2, w: 2, h: 2 }, false],
		['corner overlap', { x: 0, y: 0, w: 2, h: 2 }, { x: 1, y: 1, w: 2, h: 2 }, true],
		['one inside the other', { x: 0, y: 0, w: 6, h: 6 }, { x: 2, y: 2, w: 1, h: 1 }, true]
	])('%s', (_, a, b, expected) => {
		expect(collides(a, b)).toBe(expected);
		expect(collides(b, a)).toBe(expected);
	});
});

describe('pack', () => {
	it.each<[string, DashboardLayoutItem[], string | undefined, ReturnType<typeof at>]>([
		[
			'leaves a layout without overlaps alone, gaps included',
			[tile('a', 0, 4), tile('b', 6, 0)],
			undefined,
			{ a: [0, 4, 3, 2], b: [6, 0, 3, 2] }
		],
		[
			'moves the later tile down, by y then x',
			[tile('b', 1, 1), tile('a', 0, 0)],
			undefined,
			{ a: [0, 0, 3, 2], b: [1, 2, 3, 2] }
		],
		[
			'takes equal positions by index',
			[tile('a', 0, 0), tile('b', 0, 0)],
			undefined,
			{ a: [0, 0, 3, 2], b: [0, 2, 3, 2] }
		],
		[
			'takes the first id before everything else',
			[tile('a', 0, 0), tile('b', 0, 1)],
			'b',
			{ a: [0, 3, 3, 2], b: [0, 1, 3, 2] }
		],
		[
			'cascades: a pushed tile pushes the next',
			[tile('a', 0, 0), tile('b', 0, 1), tile('c', 0, 2)],
			undefined,
			{ a: [0, 0, 3, 2], b: [0, 2, 3, 2], c: [0, 4, 3, 2] }
		]
	])('%s', (_, items, first, expected) => {
		const before = structuredClone(items);
		const out = pack(items, first);
		expect(at(out)).toEqual(expected);
		expect(out.map((i) => i.id)).toEqual(items.map((i) => i.id)); // input order kept
		expect(items).toEqual(before); // input untouched
	});
});

describe('compactUp', () => {
	it.each<[string, DashboardLayoutItem[], ReturnType<typeof at>]>([
		['raises a tile to the top', [tile('a', 0, 5)], { a: [0, 0, 3, 2] }],
		[
			'stops under another tile',
			[tile('a', 0, 0), tile('b', 2, 6)],
			{ a: [0, 0, 3, 2], b: [2, 2, 3, 2] }
		],
		[
			'never moves sideways, even when there is room to the side',
			[tile('a', 0, 0, 6, 2), tile('b', 3, 4)],
			{ a: [0, 0, 6, 2], b: [3, 2, 3, 2] }
		],
		[
			'closes stacked gaps top to bottom',
			[tile('c', 0, 9), tile('b', 0, 5), tile('a', 0, 2)],
			{ a: [0, 0, 3, 2], b: [0, 2, 3, 2], c: [0, 4, 3, 2] }
		]
	])('%s', (_, items, expected) => {
		expect(at(compactUp(items))).toEqual(expected);
	});
});

describe('moveTo', () => {
	const layout = [tile('a', 0, 0), tile('b', 3, 0), tile('c', 0, 2)];
	it.each<[string, string, number, number, ReturnType<typeof at>]>([
		[
			'onto a tile: the tile goes under it',
			'c',
			3,
			0,
			{ a: [0, 0, 3, 2], b: [3, 2, 3, 2], c: [3, 0, 3, 2] }
		],
		[
			'into empty space below: it rises',
			'a',
			8,
			7,
			{ a: [8, 0, 3, 2], b: [3, 0, 3, 2], c: [0, 0, 3, 2] }
		],
		[
			'past the right edge: clamped to the grid',
			'a',
			11,
			0,
			{ a: [9, 0, 3, 2], b: [3, 0, 3, 2], c: [0, 0, 3, 2] }
		],
		[
			'negative: clamped to the grid',
			'b',
			-4,
			-4,
			{ a: [0, 2, 3, 2], b: [0, 0, 3, 2], c: [0, 4, 3, 2] }
		]
	])('%s', (_, id, x, y, expected) => {
		const out = moveTo(layout, id, x, y);
		expect(at(out)).toEqual(expected);
		assertValid(out);
	});

	it('returns the layout unchanged for an unknown id', () => {
		expect(moveTo(layout, 'nope', 1, 1)).toBe(layout);
	});
});

describe('resizeTo', () => {
	const layout = [tile('a', 0, 0), tile('b', 3, 0), tile('c', 0, 2)];
	it.each<[string, string, number, number, ReturnType<typeof at>]>([
		[
			'wider: the tile to the right goes under it',
			'a',
			6,
			2,
			{ a: [0, 0, 6, 2], b: [3, 2, 3, 2], c: [0, 2, 3, 2] }
		],
		[
			'below the minimum: clamped up to it',
			'a',
			1,
			1,
			{ a: [0, 0, 3, 2], b: [3, 0, 3, 2], c: [0, 2, 3, 2] }
		],
		[
			'past the grid: stops at the edge, the tile keeps its column',
			'b',
			20,
			2,
			{ a: [0, 0, 3, 2], b: [3, 0, 9, 2], c: [0, 2, 3, 2] }
		],
		[
			'taller than MAX_H: clamped',
			'a',
			3,
			99,
			{ a: [0, 0, 3, MAX_H], b: [3, 0, 3, 2], c: [0, MAX_H, 3, 2] }
		]
	])('%s', (_, id, w, h, expected) => {
		const out = resizeTo(layout, id, w, h);
		expect(at(out)).toEqual(expected);
		assertValid(out);
	});

	it("uses the widget's own minimum", () => {
		const out = resizeTo([tile('chart', 0, 0, 8, 3, 'RequestChart')], 'chart', 1, 1);
		expect(at(out)).toEqual({ chart: [0, 0, 4, 3] });
	});

	it('a full-width resize moves the tile left only as far as it must', () => {
		expect(at(place([tile('a', 6, 0)], 'a', { x: 6, y: 0, w: 12, h: 2 }))).toEqual({
			a: [0, 0, 12, 2]
		});
	});
});

describe('step', () => {
	// a  b
	// c
	const layout = [tile('a', 0, 0), tile('b', 3, 0), tile('c', 0, 2)];
	it.each<[string, string, Direction, ReturnType<typeof at> | null]>([
		[
			'up: swaps with the tile above',
			'c',
			'up',
			{ a: [0, 2, 3, 2], b: [3, 0, 3, 2], c: [0, 0, 3, 2] }
		],
		[
			'down: swaps with the tile below',
			'a',
			'down',
			{ a: [0, 2, 3, 2], b: [3, 0, 3, 2], c: [0, 0, 3, 2] }
		],
		['up at the top: null', 'a', 'up', null],
		['down with nothing below: null', 'b', 'down', null],
		[
			'right: jumps over the tile in the way',
			'a',
			'right',
			{ a: [6, 0, 3, 2], b: [3, 0, 3, 2], c: [0, 0, 3, 2] }
		],
		[
			'right into free space: one column',
			'b',
			'right',
			{ a: [0, 0, 3, 2], b: [4, 0, 3, 2], c: [0, 2, 3, 2] }
		],
		['left at the edge: null', 'a', 'left', null],
		['left: jumps over the tile in the way', 'b', 'left', null] // a fills 0–2 and b needs 3 columns
	])('%s', (_, id, direction, expected) => {
		const out = step(layout, id, direction);
		expect(out && at(out)).toEqual(expected);
		if (out) assertValid(out);
	});

	it('left: jumps to the next place where the tile fits', () => {
		const out = step([tile('a', 3, 0), tile('b', 6, 0)], 'b', 'left');
		expect(out && at(out)).toEqual({ a: [3, 0, 3, 2], b: [0, 0, 3, 2] });
	});

	it('right with no room in the row: null', () => {
		expect(step([tile('a', 0, 0, 6), tile('b', 6, 0, 6)], 'a', 'right')).toBeNull();
	});

	it('null for an unknown id', () => {
		expect(step(layout, 'nope', 'up')).toBeNull();
	});
});

describe('findSpace', () => {
	it.each<[string, Rect[], number, number, { x: number; y: number }]>([
		['an empty grid: the top left', [], 4, 3, { x: 0, y: 0 }],
		['next to a tile in the first row', [{ x: 0, y: 0, w: 8, h: 3 }], 4, 3, { x: 8, y: 0 }],
		['under a full row', [{ x: 0, y: 0, w: 12, h: 3 }], 4, 3, { x: 0, y: 3 }],
		[
			'a gap that is too narrow is skipped',
			[
				{ x: 0, y: 0, w: 5, h: 2 },
				{ x: 8, y: 0, w: 4, h: 2 }
			],
			4,
			2,
			{ x: 0, y: 2 }
		],
		['wider than the grid: as wide as the grid', [], 30, 1, { x: 0, y: 0 }]
	])('%s', (_, items, w, h, expected) => {
		expect(findSpace(items, w, h)).toEqual(expected);
	});
});

describe('widgets', () => {
	it('every widget fits the grid at its starting and minimum size', () => {
		for (const type of WIDGET_TYPES) {
			const { w, h, minW, minH } = widget(type);
			expect(minW <= w && w <= GRID_COLUMNS && minH <= h && h <= MAX_H, type).toBe(true);
		}
	});

	it('the default layout is valid, and UserStats is in it only for admins', () => {
		assertValid(defaultLayout(true));
		assertValid(defaultLayout(false));
		expect(defaultLayout(true).map((i) => i.type)).toContain('UserStats');
		expect(defaultLayout(false).map((i) => i.type)).not.toContain('UserStats');
		expect(compactUp(defaultLayout(false))).toEqual(defaultLayout(false)); // no hole
		expect(availableWidgets(false).map((w) => w.type)).not.toContain('UserStats');
	});
});

describe('invariant: no sequence of operations leaves an overlap or a tile outside the grid', () => {
	// mulberry32: a seeded generator, so a failure is reproducible
	function random(seed: number) {
		return () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	it.each([1, 42, 20261216])('5000 random moves, resizes and steps (seed %i)', (seed) => {
		const next = random(seed);
		const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
		const directions: Direction[] = ['up', 'down', 'left', 'right'];
		let items = defaultLayout(true);
		for (let n = 0; items.length < 10; n++) {
			const type = WIDGET_TYPES[int(0, WIDGET_TYPES.length - 1)];
			const { w, h } = widget(type);
			items = [...items, { id: `t${n}`, type, ...findSpace(items, w, h), w, h }];
		}
		assertValid(items);

		let changed = 0;
		for (let i = 0; i < 5000; i++) {
			const { id } = items[int(0, items.length - 1)];
			const operation = int(0, 2);
			const before = items;
			if (operation === 0) items = moveTo(items, id, int(-2, 14), int(-2, 40));
			else if (operation === 1) items = resizeTo(items, id, int(0, 14), int(0, 14));
			else items = step(items, id, directions[int(0, 3)]) ?? items;
			if (items !== before) changed++;
			const found = problems(items);
			if (found.length)
				expect.fail(`step ${i} (operation ${operation} on ${id}): ${found.join(', ')}`);
		}
		expect(changed).toBeGreaterThan(4000);
	});
});
