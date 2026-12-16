import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../../routes/layout.css';
import RequestChart from './RequestChart.svelte';

// 30 calendar days ending 2026-12-16, with a peak on Dec 5
const dailyRequests = Array.from({ length: 30 }, (_, i) => {
	const date = new Date(Date.UTC(2026, 10, 17 + i)).toISOString().slice(0, 10);
	return { date, requests: date === '2026-12-05' ? 40 : i % 7 };
});

afterEach(() => {
	document.body.innerHTML = '';
});

/** A tile-sized box: the chart fills its parent, as in a dashboard tile. */
function tile(height = 360) {
	const box = document.createElement('div');
	box.style.width = '640px';
	box.style.height = `${height}px`;
	document.body.append(box);
	return box;
}

it('draws the line with ECharts, labelled for screen readers', async () => {
	await page.viewport(800, 600);
	const screen = await render(RequestChart, { target: tile(), props: { dailyRequests } });
	const plot = screen.container.querySelector('[data-chart]')!;
	await expect.poll(() => plot.querySelector('svg'), { timeout: 15_000 }).not.toBeNull();
	expect(plot.getAttribute('aria-label')).toMatch(/most on Dec 5 \(40\)/);
	expect(screen.container.textContent).toContain(
		`${dailyRequests.reduce((n, d) => n + d.requests, 0)}`
	);
});

it('starts the chart only once its box has a size', async () => {
	const box = tile(0);
	const screen = await render(RequestChart, { target: box, props: { dailyRequests } });
	const plot = screen.container.querySelector('[data-chart]')!;
	await new Promise((r) => setTimeout(r, 300));
	expect(plot.querySelector('svg')).toBeNull(); // no size, no chart (and no ECharts warning)
	box.style.height = '360px';
	await expect.poll(() => plot.querySelector('svg'), { timeout: 15_000 }).not.toBeNull();
});

it('the table view lists every day, by calendar day in any time zone', async () => {
	const screen = await render(RequestChart, { target: tile(), props: { dailyRequests } });
	await userEvent.click(screen.getByRole('button', { name: 'Show table' }));
	const rows = [...screen.container.querySelectorAll('tbody tr')].map((r) => r.textContent!.trim());
	expect(rows).toHaveLength(30);
	// '2026-12-05' is a Saturday; formatted in local time west of UTC it would read Fri, Dec 4
	expect(rows).toContain('Sat, Dec 540');
	await userEvent.click(screen.getByRole('button', { name: 'Show chart' }));
	expect(screen.container.querySelector('tbody')).toBeNull();
});
