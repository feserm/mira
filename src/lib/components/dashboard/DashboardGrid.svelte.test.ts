import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { createRawSnippet, flushSync, tick } from 'svelte';
import '../../../routes/layout.css'; // Tailwind and daisyUI: the grid's geometry and breakpoints are real
import DashboardGrid from './DashboardGrid.svelte';
import type { DashboardLayoutItem } from '$lib/dashboard/widgets';

// chart (8×3) | stats (4×3)
// times (6×3)
const layout = (): DashboardLayoutItem[] => [
	{ id: 'chart', type: 'RequestChart', x: 0, y: 0, w: 8, h: 3 },
	{ id: 'stats', type: 'ServerStats', x: 8, y: 0, w: 4, h: 3 },
	{ id: 'times', type: 'ResponseTimes', x: 0, y: 3, w: 6, h: 3 }
];

const tile = createRawSnippet((item: () => DashboardLayoutItem) => ({
	render: () => `<p data-body="${item().id}" class="h-full">${item().id}</p>`
}));

let onchange: ReturnType<typeof vi.fn<(items: DashboardLayoutItem[]) => void>>;

async function mount(editing = true, items = layout()) {
	// eslint-disable-next-line prefer-const -- assigned after the callback that uses it is created
	let screen: Awaited<ReturnType<typeof render<typeof DashboardGrid>>>;
	onchange = vi.fn((next: DashboardLayoutItem[]) => {
		screen.rerender({ items: next });
	});
	screen = await render(DashboardGrid, { props: { items, editing, onchange, tile } });
	return screen;
}

const q = <T extends Element = HTMLElement>(selector: string) =>
	document.querySelector<T>(selector) as T;
const grip = (id: string) => q(`[data-grip="${id}"]`);
const corner = (id: string) => q(`[data-resize="${id}"]`);
const announced = () => q('[data-testid="announcer"]').textContent!.trim();
const lastLayout = () => onchange.mock.lastCall![0];
const at = (items: DashboardLayoutItem[]) =>
	Object.fromEntries(items.map(({ id, x, y, w, h }) => [id, [x, y, w, h]]));

/** One cell step in px, measured the way the component measures it. */
function pitch() {
	const grid = q('[role="region"]');
	const gap = parseFloat(getComputedStyle(grid).columnGap);
	return { x: (grid.getBoundingClientRect().width + gap) / 12, y: 112 + gap };
}

function pointer(target: Element, type: string, x: number, y: number) {
	target.dispatchEvent(
		new PointerEvent(type, {
			bubbles: true,
			cancelable: true,
			composed: true,
			clientX: x,
			clientY: y,
			pointerId: 7,
			pointerType: 'mouse',
			isPrimary: true,
			button: 0
		})
	);
	flushSync();
}

/** Press on `handle`, move by (dx, dy) in a few steps, release. Returns whether a placeholder showed. */
function dragBy(handle: Element, dx: number, dy: number) {
	const box = handle.getBoundingClientRect();
	const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
	pointer(handle, 'pointerdown', x, y);
	for (const f of [0.25, 0.5, 0.75, 1]) pointer(handle, 'pointermove', x + dx * f, y + dy * f);
	const placeholder = q('[data-testid="placeholder"]') !== null;
	pointer(handle, 'pointerup', x + dx, y + dy);
	return placeholder;
}

beforeEach(async () => {
	await page.viewport(1280, 900);
});
afterEach(() => {
	document.body.innerHTML = '';
});

describe('pointer', () => {
	it('a drag from the grip moves the tile, with a placeholder while dragging', async () => {
		await mount();
		const cell = pitch();
		expect(dragBy(grip('times'), 6 * cell.x, 0)).toBe(true);
		expect(onchange).toHaveBeenCalledTimes(1);
		expect(at(lastLayout()).times).toEqual([6, 3, 6, 3]);
		await tick();
		expect(q('[data-testid="placeholder"]')).toBeNull();
		expect(getComputedStyle(q('[data-tile-id="times"]')).gridColumnStart).toBe('7');
	});

	it('the tile follows the pointer with a transform while dragging, and the others move only on drop', async () => {
		await mount();
		const handle = grip('times');
		const box = handle.getBoundingClientRect();
		pointer(handle, 'pointerdown', box.x, box.y);
		pointer(handle, 'pointermove', box.x + 40, box.y - 3 * pitch().y);
		expect(q('[data-tile-id="times"]').style.transform).toBe(
			`translate(40px, ${-3 * pitch().y}px)`
		);
		expect(getComputedStyle(q('[data-tile-id="chart"]')).gridRowStart).toBe('1'); // not moved yet
		pointer(handle, 'pointerup', box.x + 40, box.y - 3 * pitch().y);
		expect(at(lastLayout())).toEqual({
			chart: [0, 3, 8, 3],
			stats: [8, 0, 4, 3],
			times: [0, 0, 6, 3]
		});
	});

	it('a drag from the body does nothing', async () => {
		await mount();
		expect(dragBy(q('[data-body="times"]'), 6 * pitch().x, 0)).toBe(false);
		expect(onchange).not.toHaveBeenCalled();
	});

	it('a click on the grip shorter than 4 px is not a drag', async () => {
		await mount();
		expect(dragBy(grip('times'), 2, 2)).toBe(false);
		expect(onchange).not.toHaveBeenCalled();
	});

	it('pointercancel and Escape put the tile back', async () => {
		await mount();
		const handle = grip('times');
		const box = handle.getBoundingClientRect();
		pointer(handle, 'pointerdown', box.x, box.y);
		pointer(handle, 'pointermove', box.x + 300, box.y);
		pointer(handle, 'pointercancel', box.x + 300, box.y);
		pointer(handle, 'pointerup', box.x + 300, box.y);
		expect(q('[data-tile-id="times"]').style.transform).toBe('');

		pointer(handle, 'pointerdown', box.x, box.y);
		pointer(handle, 'pointermove', box.x + 300, box.y);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
		flushSync();
		pointer(handle, 'pointerup', box.x + 300, box.y);
		expect(onchange).not.toHaveBeenCalled();
		expect(announced()).toBe('Drag cancelled.');
	});

	it('a resize from the corner snaps to whole cells', async () => {
		await mount();
		const cell = pitch();
		dragBy(corner('times'), 2 * cell.x, 1 * cell.y);
		expect(at(lastLayout()).times).toEqual([0, 3, 8, 4]);
	});

	it('a resize from the corner respects minW and minH', async () => {
		await mount();
		const cell = pitch();
		dragBy(corner('chart'), -7 * cell.x, -2 * cell.y);
		expect(at(lastLayout()).chart).toEqual([0, 0, 4, 2]); // RequestChart: at least 4 × 2
	});

	it('a resize stops at the right edge of the grid', async () => {
		await mount();
		dragBy(corner('stats'), 6 * pitch().x, 0);
		expect(onchange).not.toHaveBeenCalled(); // already at the edge: nothing changes
	});
});

describe('keyboard on the grip', () => {
	it('picks up, moves, resizes and drops, announcing each step, and keeps focus on the grip', async () => {
		await mount();
		grip('stats').focus();
		await userEvent.keyboard('{Enter}');
		expect(announced()).toMatch(
			/^Picked up Server stats, row 1, column 9, 4 columns wide, 3 rows tall\./
		);
		expect(grip('stats').getAttribute('aria-pressed')).toBe('true');

		await userEvent.keyboard('{ArrowDown}');
		expect(announced()).toBe('Server stats, row 2, column 9, 4 columns wide, 3 rows tall');
		expect(q('[data-testid="placeholder"]')).not.toBeNull();
		await userEvent.keyboard('{ArrowLeft}');
		expect(announced()).toBe('Server stats, row 2, column 8, 4 columns wide, 3 rows tall');
		await userEvent.keyboard('{Shift>}{ArrowLeft}{ArrowDown}{/Shift}');
		expect(announced()).toBe('Server stats, row 2, column 8, 3 columns wide, 4 rows tall');
		expect(onchange).not.toHaveBeenCalled();

		await userEvent.keyboard(' ');
		expect(onchange).toHaveBeenCalledTimes(1);
		// the chart is in the way at column 8: it goes under the tile, which rises to row 1
		expect(at(lastLayout()).stats).toEqual([7, 0, 3, 4]);
		expect(announced()).toBe('Dropped Server stats, row 1, column 8, 3 columns wide, 4 rows tall.');
		await tick();
		expect(document.activeElement).toBe(grip('stats'));
		expect(q('[data-testid="placeholder"]')).toBeNull();
	});

	it('Escape cancels', async () => {
		await mount();
		grip('times').focus();
		await userEvent.keyboard('{Enter}{ArrowRight}{ArrowRight}{Escape}');
		expect(onchange).not.toHaveBeenCalled();
		expect(announced()).toBe(
			'Cancelled. Response times, row 4, column 1, 6 columns wide, 3 rows tall.'
		);
		expect(q('[data-testid="placeholder"]')).toBeNull();
	});

	it('Tab away cancels', async () => {
		await mount();
		grip('times').focus();
		await userEvent.keyboard('{Enter}{ArrowRight}');
		await userEvent.keyboard('{Tab}');
		expect(onchange).not.toHaveBeenCalled();
		expect(announced()).toMatch(/^Cancelled\./);
	});

	it('the grip points at the instructions', async () => {
		await mount();
		const id = grip('chart').getAttribute('aria-describedby')!;
		expect(document.getElementById(id)!.textContent).toMatch(/Space or Enter to pick the tile up/);
		expect(grip('chart').getAttribute('aria-label')).toBe('Move Request chart');
	});
});

describe('the "⋯" menu', () => {
	const open = async (id: string) => {
		await userEvent.click(q(`[data-menu="${id}"]`));
		return (name: string) =>
			[...q(`[data-tile-id="${id}"]`).querySelectorAll('li button')].find(
				(b) => b.textContent!.trim() === name
			) as HTMLButtonElement;
	};

	it('is out of sight until opened', async () => {
		await mount();
		const menu = q(`[data-tile-id="chart"] ul`);
		expect(menu.checkVisibility()).toBe(false);
		await open('chart');
		expect(menu.checkVisibility()).toBe(true);
	});

	it('disables an entry that cannot apply', async () => {
		await mount();
		const entry = await open('chart');
		expect(entry('Move up').disabled).toBe(true); // top row
		expect(entry('Move left').disabled).toBe(true); // left edge
		expect(entry('Narrower').disabled).toBe(false);
		expect(entry('Move down').disabled).toBe(false);
		const stats = await open('stats');
		expect(stats('Wider').disabled).toBe(true); // at the right edge
		expect(stats('Move right').disabled).toBe(true);
	});

	it('Move down swaps with the tile below', async () => {
		await mount();
		await userEvent.click((await open('chart'))('Move down'));
		expect(at(lastLayout())).toEqual({
			chart: [0, 3, 8, 3],
			stats: [8, 0, 4, 3],
			times: [0, 0, 6, 3]
		});
		expect(q(`[data-tile-id="chart"] details`).hasAttribute('open')).toBe(false);
	});

	it('Taller and Narrower resize by one cell', async () => {
		await mount();
		await userEvent.click((await open('times'))('Taller'));
		expect(at(lastLayout()).times).toEqual([0, 3, 6, 4]);
		await userEvent.click((await open('times'))('Narrower'));
		expect(at(lastLayout()).times).toEqual([0, 3, 5, 4]);
	});

	it('Remove takes the tile out and closes the gap', async () => {
		await mount();
		await userEvent.click((await open('chart'))('Remove'));
		expect(at(lastLayout())).toEqual({ stats: [8, 0, 4, 3], times: [0, 0, 6, 3] });
		expect(announced()).toBe('Removed Request chart.');
	});
});

describe('view mode and narrow screens', () => {
	it('view mode has no grip, no corner and no menu, and a drag does nothing', async () => {
		await mount(false);
		expect(document.querySelector('[data-grip]')).toBeNull();
		expect(document.querySelector('[data-resize]')).toBeNull();
		expect(document.querySelector('details')).toBeNull();
		expect(page.getByRole('button').elements()).toHaveLength(0);
		expect(dragBy(q('[data-tile-id="chart"] header'), 300, 0)).toBe(false);
		expect(onchange).not.toHaveBeenCalled();
		expect(q('[data-tile-id="chart"] h2').textContent!.trim()).toBe('Request chart');
	});

	it('below md the tiles are a full-width list in reading order, without edit chrome', async () => {
		await page.viewport(390, 800);
		// stored out of order: the list follows y, then x
		await mount(true, [layout()[2], layout()[1], layout()[0]]);
		const tiles = [...document.querySelectorAll<HTMLElement>('[data-tile-id]')];
		expect(tiles.map((t) => t.dataset.tileId)).toEqual(['chart', 'stats', 'times']);
		const width = q('[role="region"]').clientWidth;
		for (const t of tiles) {
			expect(getComputedStyle(t).gridColumnStart).toBe('auto');
			expect(t.getBoundingClientRect().width).toBeGreaterThan(width - 40);
			expect(t.getBoundingClientRect().height).toBe(3 * 112 + 2 * 8); // its own height
		}
		expect(grip('chart').checkVisibility()).toBe(false);
		expect(corner('chart').checkVisibility()).toBe(false);
		expect(q('[data-tile-id="chart"] details').checkVisibility()).toBe(false);
	});

	it('at md and wider the same tiles sit in the 12-column grid', async () => {
		await mount(false);
		const chart = getComputedStyle(q('[data-tile-id="chart"]'));
		expect([
			chart.gridColumnStart,
			chart.gridColumnEnd,
			chart.gridRowStart,
			chart.gridRowEnd
		]).toEqual(['1', 'span 8', '1', 'span 3']);
		expect(q('[data-tile-id="chart"]').getBoundingClientRect().height).toBe(3 * 112 + 2 * 8);
	});
});
