import { describe, expect, it } from 'vitest';
import { DASHBOARD_VERSION, parseDashboard, serialiseDashboard } from './document';
import { collides } from './layout';
import { GRID_COLUMNS, MAX_H, MAX_ITEMS, defaultLayout, type DashboardLayoutItem } from './widgets';

const user = { admin: false };
const admin = { admin: true };
const doc = (items: unknown[]) => ({ version: DASHBOARD_VERSION, items });
const tile = (id: string, type: string, x: number, y: number, w: number, h: number) => ({
	id,
	type,
	x,
	y,
	w,
	h
});

describe('parseDashboard: version 0 (a bare 4-column array)', () => {
	it('multiplies x and w by 3 and keeps y and h', () => {
		const { items, dropped, reset } = parseDashboard(
			[
				tile('a', 'ServerStats', 0, 0, 2, 3),
				tile('b', 'ResponseTimes', 2, 0, 2, 3),
				tile('c', 'ActiveServers', 1, 3, 3, 2)
			],
			user
		);
		expect(reset).toBe(false);
		expect(dropped).toEqual([]);
		expect(items).toEqual([
			tile('a', 'ServerStats', 0, 0, 6, 3),
			tile('b', 'ResponseTimes', 6, 0, 6, 3),
			tile('c', 'ActiveServers', 3, 3, 9, 2)
		]);
	});

	it('converts the old default (RevenueChart, UserStats, ServerStats) and drops the widget that never existed', () => {
		const legacy = [
			tile('revenue', 'RevenueChart', 0, 0, 4, 3),
			tile('users', 'UserStats', 4, 0, 2, 3),
			tile('server-stats', 'ServerStats', 0, 3, 4, 3)
		];
		const forAdmin = parseDashboard(legacy, admin);
		// x 4 → 12 is outside the grid: moved inside it, to the right edge
		expect(forAdmin.items).toEqual([
			tile('users', 'UserStats', 6, 0, 6, 3),
			tile('server-stats', 'ServerStats', 0, 3, 12, 3)
		]);
		expect(forAdmin.dropped).toEqual([
			{ index: 0, id: 'revenue', type: 'RevenueChart', reason: 'unknown-type' }
		]);
		expect(parseDashboard(legacy, user).items.map((i) => i.id)).toEqual(['server-stats']);
	});

	it('an empty array is an empty dashboard, not the default', () => {
		expect(parseDashboard([], user)).toEqual({ items: [], dropped: [], reset: false });
	});
});

describe('parseDashboard: reset to the default', () => {
	it.each<[string, unknown]>([
		['null', null],
		['a string', 'layout'],
		['a number', 7],
		['an object that is not a document', { items: [] }],
		['a document whose items are not an array', { version: 1, items: {} }],
		['a version newer than this build', { version: 2, items: [] }],
		['version 0 written as a document', { version: 0, items: [] }]
	])('%s', (_, raw) => {
		expect(parseDashboard(raw, user)).toEqual({
			items: defaultLayout(false),
			dropped: [],
			reset: true
		});
		expect(parseDashboard(raw, admin).items).toEqual(defaultLayout(true));
	});
});

describe('parseDashboard: dropped tiles', () => {
	it.each<[string, unknown, object]>([
		['not an object', 'RequestChart', { reason: 'not-an-object' }],
		['an array', [1, 2], { reason: 'not-an-object' }],
		[
			'no id',
			{ type: 'ServerStats', x: 0, y: 0, w: 4, h: 3 },
			{ reason: 'bad-id', type: 'ServerStats' }
		],
		['an id with a space', tile('a b', 'ServerStats', 0, 0, 4, 3), { reason: 'bad-id', id: 'a b' }],
		[
			'an id over 64 characters',
			tile('x'.repeat(65), 'ServerStats', 0, 0, 4, 3),
			{ reason: 'bad-id' }
		],
		[
			'an unknown widget',
			tile('r', 'RevenueChart', 0, 0, 4, 3),
			{ reason: 'unknown-type', id: 'r', type: 'RevenueChart' }
		],
		[
			'a type that is not a string',
			tile('r', 5 as never, 0, 0, 4, 3),
			{ reason: 'unknown-type', id: 'r' }
		],
		[
			'a position that is not a number',
			tile('p', 'ServerStats', '0' as never, 0, 4, 3),
			{ reason: 'bad-position', id: 'p' }
		],
		[
			'a size that is NaN',
			tile('p', 'ServerStats', 0, 0, NaN, 3),
			{ reason: 'bad-position', id: 'p' }
		]
	])('%s', (_, bad, reason) => {
		const { items, dropped } = parseDashboard(
			doc([tile('ok', 'ServerStats', 0, 0, 4, 3), bad]),
			user
		);
		expect(items.map((i) => i.id)).toEqual(['ok']);
		expect(dropped).toEqual([expect.objectContaining({ index: 1, ...reason })]);
	});

	it('a repeated id: the first one stays', () => {
		const { items, dropped } = parseDashboard(
			doc([tile('a', 'ServerStats', 0, 0, 4, 3), tile('a', 'RequestChart', 4, 0, 8, 3)]),
			user
		);
		expect(items).toEqual([tile('a', 'ServerStats', 0, 0, 4, 3)]);
		expect(dropped).toEqual([{ index: 1, id: 'a', type: 'RequestChart', reason: 'repeated-id' }]);
	});

	it('an admin-only widget, for a non-admin only, and the stored value is not touched', () => {
		const stored = doc([tile('u', 'UserStats', 0, 0, 4, 3)]);
		const copy = structuredClone(stored);
		expect(parseDashboard(stored, user)).toEqual({
			items: [],
			dropped: [{ index: 0, id: 'u', type: 'UserStats', reason: 'admin-only' }],
			reset: false
		});
		expect(parseDashboard(stored, admin).items).toEqual(stored.items);
		expect(stored).toEqual(copy);
	});

	it(`more than ${MAX_ITEMS} tiles: the rest are dropped`, () => {
		const many = Array.from({ length: MAX_ITEMS + 2 }, (_, i) =>
			tile(`t${i}`, 'ServerStats', 0, i * 3, 4, 3)
		);
		const { items, dropped } = parseDashboard(doc(many), user);
		expect(items).toHaveLength(MAX_ITEMS);
		expect(dropped.map((d) => [d.index, d.reason])).toEqual([
			[MAX_ITEMS, 'too-many'],
			[MAX_ITEMS + 1, 'too-many']
		]);
	});

	it('a long id or type is cut in the report', () => {
		const { dropped } = parseDashboard(
			doc([tile('x'.repeat(5000), 'y'.repeat(5000), 0, 0, 4, 3)]),
			user
		);
		expect(dropped[0].id).toHaveLength(64);
		expect(dropped[0].type).toHaveLength(64);
	});
});

describe('parseDashboard: repair', () => {
	it.each<[string, ReturnType<typeof tile>, ReturnType<typeof tile>]>([
		[
			'below the minimum',
			tile('a', 'RequestChart', 0, 0, 1, 1),
			tile('a', 'RequestChart', 0, 0, 4, 2)
		],
		[
			'wider than the grid',
			tile('a', 'ServerStats', 0, 0, 40, 3),
			tile('a', 'ServerStats', 0, 0, 12, 3)
		],
		[
			'taller than MAX_H',
			tile('a', 'ServerStats', 0, 0, 4, 400),
			tile('a', 'ServerStats', 0, 0, 4, MAX_H)
		],
		[
			'past the right edge',
			tile('a', 'ServerStats', 10, 0, 4, 3),
			tile('a', 'ServerStats', 8, 0, 4, 3)
		],
		['negative', tile('a', 'ServerStats', -3, -3, 4, 3), tile('a', 'ServerStats', 0, 0, 4, 3)],
		[
			'fractions',
			tile('a', 'ServerStats', 1.4, 2.6, 4.5, 2.2),
			tile('a', 'ServerStats', 1, 3, 5, 2)
		],
		[
			'far below',
			tile('a', 'ServerStats', 0, 1e9, 4, 3),
			tile('a', 'ServerStats', 0, MAX_ITEMS * MAX_H, 4, 3)
		]
	])('%s', (_, stored, expected) => {
		expect(parseDashboard(doc([stored]), user).items).toEqual([expected]);
	});

	it('pushes overlapping tiles down and keeps gaps', () => {
		const { items } = parseDashboard(
			doc([
				tile('a', 'ServerStats', 0, 0, 4, 3),
				tile('b', 'ServerStats', 2, 1, 4, 3),
				tile('c', 'ServerStats', 8, 9, 4, 3)
			]),
			user
		);
		expect(items).toEqual([
			tile('a', 'ServerStats', 0, 0, 4, 3),
			tile('b', 'ServerStats', 2, 3, 4, 3),
			tile('c', 'ServerStats', 8, 9, 4, 3)
		]);
	});

	it('never throws, whatever is stored', () => {
		const odd = [
			undefined,
			true,
			Symbol.iterator.toString(),
			[null],
			doc([null, [], { id: {} }]),
			{ version: '1', items: [] }
		];
		for (const raw of odd) expect(() => parseDashboard(raw, user)).not.toThrow();
	});
});

describe('serialiseDashboard', () => {
	const valid = [
		tile('chart', 'RequestChart', 0, 0, 8, 3),
		tile('stats', 'ServerStats', 8, 0, 4, 3)
	];

	it('wraps a valid layout as a version 1 document', () => {
		expect(serialiseDashboard(valid, user)).toEqual({ ok: true, document: doc(valid) });
	});

	it('leaves extra keys out of the document', () => {
		const result = serialiseDashboard([{ ...valid[0], colour: 'red' }], user);
		expect(result.ok && result.document.items[0]).toEqual(valid[0]);
	});

	it.each<[string, unknown, string, RegExp]>([
		['not an array', { items: valid }, 'layout', /array/],
		[
			'too many tiles',
			Array.from({ length: MAX_ITEMS + 1 }, (_, i) => tile(`t${i}`, 'ServerStats', 0, i * 3, 4, 3)),
			'layout',
			/more than 20/
		],
		['a tile that is not an object', [valid[0], 'x'], 'layout[1]', /object/],
		['a bad id', [tile('a/b', 'ServerStats', 0, 0, 4, 3)], 'layout[0].id', /letters/],
		['a repeated id', [valid[0], { ...valid[1], id: 'chart' }], 'layout[1].id', /repeats/],
		[
			'an unknown widget',
			[tile('r', 'RevenueChart', 0, 0, 4, 3)],
			'layout[0].type',
			/not a widget/
		],
		[
			'below the minimum width',
			[tile('c', 'RequestChart', 0, 0, 3, 3)],
			'layout[0].w',
			/from 4 to 12/
		],
		[
			'below the minimum height',
			[tile('c', 'RequestChart', 0, 0, 4, 1)],
			'layout[0].h',
			/from 2 to 12/
		],
		['past the right edge', [tile('s', 'ServerStats', 9, 0, 4, 3)], 'layout[0].x', /from 0 to 8/],
		['a fraction', [tile('s', 'ServerStats', 0, 0.5, 4, 3)], 'layout[0].y', /whole number/],
		[
			'a string for a number',
			[tile('s', 'ServerStats', 0, 0, '4' as never, 3)],
			'layout[0].w',
			/whole number/
		],
		[
			'an overlap',
			[valid[0], tile('s', 'ServerStats', 7, 2, 4, 3)],
			'layout[1]',
			/overlaps layout\[0\]/
		]
	])('refuses %s, naming the field', (_, raw, field, message) => {
		const result = serialiseDashboard(raw, user);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.field).toBe(field);
			expect(result.message).toMatch(message);
		}
	});

	it('refuses an admin-only widget from a non-admin and stores it for an admin', () => {
		const layout = [tile('u', 'UserStats', 0, 0, 4, 3)];
		expect(serialiseDashboard(layout, user)).toEqual({
			ok: false,
			field: 'layout[0].type',
			message: 'is for admins only'
		});
		expect(serialiseDashboard(layout, admin).ok).toBe(true);
	});
});

describe('parse(serialise(x)) equals x', () => {
	it.each<[string, DashboardLayoutItem[], boolean]>([
		['the default layout', defaultLayout(false), false],
		['the admin default layout', defaultLayout(true), true],
		['an empty dashboard', [], false],
		[
			'a layout with gaps',
			[
				tile('a', 'ServerStats', 8, 5, 4, 3) as DashboardLayoutItem,
				tile('b', 'ActiveServers', 0, 0, 4, 2) as DashboardLayoutItem
			],
			false
		]
	])('%s', (_, items, isAdmin) => {
		const saved = serialiseDashboard(items, { admin: isAdmin });
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const stored = JSON.parse(JSON.stringify(saved.document)); // as jsonb gives it back
		expect(parseDashboard(stored, { admin: isAdmin })).toEqual({
			items,
			dropped: [],
			reset: false
		});
	});

	it('every layout that parseDashboard returns, serialiseDashboard accepts', () => {
		const messy = doc([
			tile('a', 'RequestChart', 9, 0, 1, 1),
			tile('b', 'ServerStats', 0, 0, 40, 40),
			tile('c', 'ResponseTimes', 3, 2, 6, 3),
			tile('d', 'UserStats', 0, 0, 4, 3)
		]);
		const { items } = parseDashboard(messy, user);
		expect(items.every((a, i) => items.slice(i + 1).every((b) => !collides(a, b)))).toBe(true);
		expect(items.every((i) => i.x + i.w <= GRID_COLUMNS)).toBe(true);
		expect(serialiseDashboard(items, user).ok).toBe(true);
	});
});
