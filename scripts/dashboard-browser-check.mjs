// Drives the dashboard grid (ADR 0006) in the BUILT app, in a real Chromium, with the CSP enforcing: drag,
// resize, add, remove, the keyboard path and the "⋯" menu, then a reload; a narrow viewport; reduced motion;
// and a stored legacy 4-column layout. Fails on any CSP violation, any report counted at /csp-report, any
// console error or warning, and any <style> element the page adds while it is used. Needs what
// scripts/csp-browser-check.mjs needs (a built app, a throwaway Postgres with the migrations applied,
// Playwright's Chromium):
//   DATABASE_URL=postgres://postgres:pw@127.0.0.1:55432/mira_grid_check node scripts/dashboard-browser-check.mjs
// SCREENSHOT_DIR=<dir> also saves a screenshot per view (including every widget at its minimum size).
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import postgres from 'postgres';
import { symmetricEncrypt } from 'better-auth/crypto';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL)
	throw new Error('set DATABASE_URL (a throwaway database with the migrations applied)');
const APP = 'http://localhost:3997';
const STUB_PORT = 3996;
const SECRET = '0123456789abcdef0123456789abcdef';
const METRICS_TOKEN = 'm'.repeat(40);
const SHOTS = process.env.SCREENSHOT_DIR;
const failures = [];
const note = (ok, message) => {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`);
	if (!ok) failures.push(message);
	return ok;
};

// ---- the stand-in for PLANTdataHUB (as in csp-browser-check.mjs) --------------------------------------------
const stub = createServer((req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${STUB_PORT}`);
	const json = (body, headers = {}) => {
		res.writeHead(200, { 'content-type': 'application/json', ...headers });
		res.end(JSON.stringify(body));
	};
	if (url.pathname === '/.well-known/openid-configuration')
		return json({
			issuer: `http://127.0.0.1:${STUB_PORT}`,
			authorization_endpoint: `http://127.0.0.1:${STUB_PORT}/oauth/authorize`,
			token_endpoint: `http://127.0.0.1:${STUB_PORT}/oauth/token`,
			userinfo_endpoint: `http://127.0.0.1:${STUB_PORT}/oauth/userinfo`,
			jwks_uri: `http://127.0.0.1:${STUB_PORT}/oauth/discovery/keys`
		});
	if (url.pathname === '/api/v4/projects')
		return json([], { 'x-page': '1', 'x-per-page': '24', 'x-total-pages': '1', 'x-total': '0' });
	res.writeHead(404, { 'content-type': 'text/plain' });
	res.end('not found');
});
await new Promise((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));

const server = spawn('node', ['build/index.js'], {
	env: {
		...process.env,
		DATABASE_URL,
		ORIGIN: APP,
		PORT: '3997',
		BETTER_AUTH_SECRET: SECRET,
		OIDC_ISSUER_URL: `http://127.0.0.1:${STUB_PORT}`,
		OIDC_CLIENT_ID: 'ci',
		NODE_ENV: 'development', // lets ORIGIN be http; the build is the production build
		CSP_MODE: 'enforce',
		XFF_DEPTH: '1',
		METRICS_TOKEN
	},
	stdio: ['ignore', 'ignore', 'inherit']
});
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });

const userId = 'grid-user';
const stored = async () =>
	(await sql`select layout from user_dashboards where user_id = ${userId}`)[0]?.layout;
/** JSON with sorted keys: jsonb does not keep the key order it was given. */
const canonical = (value) =>
	JSON.stringify(value, (_, v) =>
		v && typeof v === 'object' && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
			: v
	);
// Chromium's headless shell has no Web Bluetooth, so it reports the `bluetooth` entry of the app's
// Permissions-Policy (security-headers.ts) as unknown on every page. Not the dashboard's: listed apart.
const HEADER_NOISE = /Permissions-Policy header: Unrecognized feature: 'bluetooth'/;
const byId = (items) => Object.fromEntries(items.map(({ id, x, y, w, h }) => [id, [x, y, w, h]]));
const byType = (items) =>
	Object.fromEntries(items.map(({ type, x, y, w, h }) => [type, [x, y, w, h]]));
const cspReports = async () => {
	const metrics = await fetch(`${APP}/metrics`, {
		headers: { authorization: `Bearer ${METRICS_TOKEN}` }
	}).then((r) => r.text());
	return [...metrics.matchAll(/^mira_csp_violations_total\{([^}]*)\} (\d+)$/gm)].map(
		(m) => `${m[1]} ${m[2]}`
	);
};

try {
	for (let i = 0; i < 50; i++) {
		if (
			await fetch(`${APP}/healthz`)
				.then((r) => r.ok)
				.catch(() => false)
		)
			break;
		await new Promise((r) => setTimeout(r, 200));
	}

	// ---- a signed-in admin with no stored layout, and some traffic for the charts ----------------------------
	const token = 'grid-session-token-0123456789abcdef';
	await sql`delete from user_dashboards where user_id = ${userId}`;
	await sql`delete from session where user_id = ${userId}`;
	await sql`delete from account where user_id = ${userId}`;
	await sql`delete from "user" where id = ${userId}`;
	await sql`insert into "user" (id, name, email, email_verified, role) values (${userId}, 'Grid Check', 'grid@example.org', true, 'admin')`;
	await sql`insert into account (id, account_id, provider_id, user_id, access_token, refresh_token, access_token_expires_at, updated_at)
		values ('grid-acc', 'gl-2', 'oidc', ${userId},
			${await symmetricEncrypt({ key: SECRET, data: 'glpat-stub' })},
			${await symmetricEncrypt({ key: SECRET, data: 'glrt-stub' })},
			${new Date(Date.now() + 3_600_000)}, now())`;
	await sql`insert into session (id, token, user_id, expires_at, updated_at)
		values ('grid-session', ${token}, ${userId}, ${new Date(Date.now() + 3_600_000)}, now())`;
	// traffic on every one of the last 30 days, uneven, so the request chart has a shape to draw
	await sql`delete from request_logs`;
	await sql`insert into request_logs (endpoint, method, response_time_ms, status, created_at)
		select case when n % 2 = 0 then '/[repo]/brapi/v2/studies' else '/[repo]/brapi/v2/trials' end,
			'GET', 20 + n % 60, 200, now() - make_interval(days => d, hours => n % 20)
		from generate_series(0, 29) as d, generate_series(1, 3 + (d * 7) % 11) as n`;
	const cookie = encodeURIComponent(
		`${token}.${createHmac('sha256', SECRET).update(token).digest('base64')}`
	);

	// CHROMIUM_PATH: a browser Playwright did not install itself
	const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });

	/** A context with the watchers every view needs; `done()` checks and reports them. `allow`: console
	 *  messages this view causes on purpose. */
	async function open(label, options, { allow } = {}) {
		const context = await browser.newContext(options);
		await context.addCookies([{ name: 'better-auth.session_token', value: cookie, url: APP }]);
		await context.addInitScript(() => {
			window.__violations = [];
			document.addEventListener('securitypolicyviolation', (e) =>
				window.__violations.push(`${e.violatedDirective} blocked=${e.blockedURI}`)
			);
		});
		const page = await context.newPage();
		const messages = [];
		const noise = [];
		page.on(
			'console',
			(m) =>
				['error', 'warning'].includes(m.type()) &&
				!allow?.test(m.text()) &&
				(HEADER_NOISE.test(m.text()) ? noise : messages).push(m.text())
		);
		page.on('pageerror', (e) => messages.push(String(e)));
		let styles = 0;
		const goto = async (path = '/') => {
			await page.goto(`${APP}${path}`, { waitUntil: 'networkidle' });
			styles = await page.evaluate(
				() => document.querySelectorAll('style').length + document.styleSheets.length
			);
		};
		const done = async () => {
			const violations = await page.evaluate(() => window.__violations);
			note(violations.length === 0, `${label}: no CSP violation ${violations.join(' | ')}`);
			note(messages.length === 0, `${label}: console clean ${messages.join(' | ')}`);
			if (noise.length)
				console.log(
					`info ${label}: ${noise.length} × "${noise[0]}" (the Permissions-Policy header)`
				);
			const after = await page.evaluate(
				() => document.querySelectorAll('style').length + document.styleSheets.length
			);
			note(
				after === styles,
				`${label}: no <style> element or style sheet added (${styles} → ${after})`
			);
			if (SHOTS)
				await page.screenshot({
					path: `${SHOTS}/${label.replace(/\W+/g, '_')}.png`,
					fullPage: true
				});
			await context.close();
		};
		return { page, goto, done };
	}

	const tileIds = (page) =>
		page.$$eval('[data-tile-id]', (tiles) => tiles.map((t) => t.getAttribute('data-tile-id')));
	const pitch = (page) =>
		page.$eval('[role="region"][aria-label="Dashboard"]', (grid) => {
			const gap = parseFloat(getComputedStyle(grid).columnGap);
			return { x: (grid.getBoundingClientRect().width + gap) / 12, y: 112 + gap };
		});
	const saved = (page) =>
		page
			.waitForResponse((r) => r.url().includes('saveLayout') && r.request().method() === 'POST', {
				timeout: 5000
			})
			.then((r) => r.json())
			.then((body) => body.type)
			.catch((e) => `no save (${e.message})`);
	/** A real mouse drag (Playwright input, not synthetic events) from the middle of `locator`. */
	async function drag(page, locator, dx, dy) {
		await locator.scrollIntoViewIfNeeded();
		const box = await locator.boundingBox();
		const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 5 });
		const placeholder = await page.locator('[data-testid="placeholder"]').isVisible();
		await page.mouse.move(x + dx, y + dy, { steps: 5 });
		await page.mouse.up();
		return placeholder;
	}
	/** What the page shows: each tile's grid area, from the computed style. */
	const shown = (page) =>
		page.$$eval('[data-tile-id]', (tiles) =>
			Object.fromEntries(
				tiles.map((t) => {
					const s = getComputedStyle(t);
					const span = (v) => Number(v.replace('span ', ''));
					return [
						t.getAttribute('data-tile-id'),
						[
							Number(s.gridColumnStart) - 1,
							Number(s.gridRowStart) - 1,
							span(s.gridColumnEnd),
							span(s.gridRowEnd)
						]
					];
				})
			)
		);

	// ---- 1. desktop: every edit path, then a reload ---------------------------------------------------------
	{
		const view = await open('desktop 1280', { viewport: { width: 1280, height: 900 } });
		const { page } = view;
		await view.goto();
		const ids = await tileIds(page);
		note(
			JSON.stringify(ids) ===
				JSON.stringify([
					'default-RequestChart',
					'default-ServerStats',
					'default-ResponseTimes',
					'default-EndpointPopularity',
					'default-UserStats'
				]),
			`desktop: the default layout for an admin (${ids.join(', ')})`
		);
		note((await page.locator('[data-grip]').count()) === 0, 'desktop: view mode has no grip');
		const transition = await page.$eval('[data-tile-id]', (t) => {
			const s = getComputedStyle(t);
			return `${s.transitionProperty} ${s.transitionDuration}`;
		});
		note(
			/transform/.test(transition) && !/ 0s$/.test(transition),
			`desktop: tiles transition transform (${transition})`
		);

		await page.getByRole('button', { name: 'Edit dashboard' }).click();
		note(
			(await page.locator('[data-grip]').count()) === 5,
			'desktop: edit mode shows a grip per tile'
		);

		// drag: Response times six columns to the right
		const cell = await pitch(page);
		let save = saved(page);
		const placeholder = await drag(
			page,
			page.getByRole('button', { name: 'Move Response times' }),
			6 * cell.x,
			0
		);
		note(placeholder, 'drag: a placeholder shows the target while dragging');
		note((await save) === 'success', 'drag: saved');
		let layout = byId((await stored()).items);
		note(
			JSON.stringify(layout['default-ResponseTimes']) === '[6,3,6,3]',
			`drag: Response times stored at column 7 (${layout['default-ResponseTimes']})`
		);

		// resize: Request chart two columns narrower, one row taller
		save = saved(page);
		await drag(page, page.locator('[data-resize="default-RequestChart"]'), -2 * cell.x, cell.y);
		note((await save) === 'success', 'resize: saved');
		layout = byId((await stored()).items);
		note(
			JSON.stringify(layout['default-RequestChart']) === '[0,0,6,4]',
			`resize: Request chart stored 6 × 4 (${layout['default-RequestChart']})`
		);

		// add: Active servers
		save = saved(page);
		await page.getByRole('button', { name: 'Add widget' }).click();
		await page.getByRole('button', { name: 'Active servers' }).click();
		note((await save) === 'success', 'add: saved');
		const types = (await stored()).items.map((i) => i.type);
		note(types.includes('ActiveServers'), `add: Active servers stored (${types.join(', ')})`);
		note((await page.locator('[data-tile-id]').count()) === 6, 'add: six tiles on screen');

		// remove: User stats, through its menu
		save = saved(page);
		await page.locator('[data-menu="default-UserStats"]').click(); // the summary
		await page
			.locator('[data-tile-id="default-UserStats"]')
			.getByRole('button', { name: 'Remove' })
			.click();
		note((await save) === 'success', 'remove: saved');
		note(
			!(await stored()).items.some((i) => i.type === 'UserStats'),
			'remove: User stats no longer stored'
		);

		// keyboard: Server stats down one row and one column narrower, dropped with Enter
		const grip = page.getByRole('button', { name: 'Move Server stats' });
		await grip.focus();
		save = saved(page);
		await page.keyboard.press('Enter');
		const pickedUp = await page.locator('[data-testid="announcer"]').textContent();
		note(
			/^\s*Picked up Server stats/.test(pickedUp),
			`keyboard: "${pickedUp.trim().slice(0, 60)}…"`
		);
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Shift+ArrowLeft');
		const moved = (await page.locator('[data-testid="announcer"]').textContent()).trim();
		note(
			moved === 'Server stats, row 2, column 9, 3 columns wide, 3 rows tall',
			`keyboard: "${moved}"`
		);
		await page.keyboard.press('Enter');
		note((await save) === 'success', 'keyboard: saved');
		const dropped = (await page.locator('[data-testid="announcer"]').textContent()).trim();
		note(/^Dropped Server stats/.test(dropped), `keyboard: "${dropped}"`);
		note(
			(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) ===
				'Move Server stats',
			'keyboard: focus stays on the grip after the drop'
		);
		note(
			byId((await stored()).items)['default-ServerStats'][2] === 3,
			'keyboard: Server stats stored 3 columns wide'
		);
		// Escape cancels
		const before = JSON.stringify(await stored());
		await page.keyboard.press('Space');
		await page.keyboard.press('ArrowLeft');
		await page.keyboard.press('Escape');
		await page.waitForTimeout(1500);
		note(JSON.stringify(await stored()) === before, 'keyboard: Escape cancels, nothing saved');

		// the menu: a disabled entry, then Taller
		await page.locator('[data-menu="default-RequestChart"]').click();
		const menu = page.locator('[data-tile-id="default-RequestChart"] ul');
		note(
			await menu.getByRole('button', { name: 'Move up' }).isDisabled(),
			'menu: Move up is disabled in the top row'
		);
		save = saved(page);
		await menu.getByRole('button', { name: 'Taller' }).click();
		note((await save) === 'success', 'menu: Taller saved');
		note(
			byId((await stored()).items)['default-RequestChart'][3] === 5,
			'menu: Request chart stored 5 rows tall'
		);

		await page.getByRole('button', { name: 'Done' }).click();
		note((await page.locator('[data-grip]').count()) === 0, 'done: back to view mode');

		// reload: the page shows exactly what is stored
		await view.goto();
		const last = byId((await stored()).items);
		const onScreen = await shown(page);
		note(
			JSON.stringify(
				Object.keys(onScreen)
					.sort()
					.map((k) => [k, onScreen[k]])
			) ===
				JSON.stringify(
					Object.keys(last)
						.sort()
						.map((k) => [k, last[k]])
				),
			`reload: the page shows the stored layout ${JSON.stringify(onScreen)}`
		);
		note(!(await page.locator('.alert-error').isVisible()), 'reload: no save error shown');
		await view.done();
	}

	// ---- 1b. the request chart, light and dark: drawn, hover tooltip, table view ---------------------------------
	for (const colorScheme of ['light', 'dark']) {
		const view = await open(`request chart ${colorScheme}`, {
			viewport: { width: 1280, height: 900 },
			colorScheme
		});
		const { page } = view;
		await view.goto();
		const tile = page.locator('[data-tile-id="default-RequestChart"]');
		const plot = tile.locator('[data-chart] svg').first();
		await plot.waitFor({ timeout: 10_000 }).catch(() => {});
		note(await plot.isVisible(), `request chart ${colorScheme}: drawn`);
		const box = await plot.boundingBox();
		await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
		const tip = tile.getByText(/^[\d,]+ requests$/);
		await tip.waitFor({ timeout: 3000 }).catch(() => {});
		note(
			await tip.isVisible(),
			`request chart ${colorScheme}: hover shows "${(await tip.textContent().catch(() => '')) ?? ''}"`
		);
		if (SHOTS) await tile.screenshot({ path: `${SHOTS}/request_chart_hover_${colorScheme}.png` });
		await page.mouse.move(0, 0);
		await tile.getByRole('button', { name: 'Show table' }).click();
		const rows = await tile.locator('tbody tr').count();
		note(rows === 30, `request chart ${colorScheme}: the table view lists ${rows} days`);
		await tile.getByRole('button', { name: 'Show chart' }).click();
		note(await plot.isVisible(), `request chart ${colorScheme}: back to the chart`);
		await view.done();
	}

	// ---- 2. a failed save: the alert, the layout stays, Try again ----------------------------------------------
	{
		const view = await open(
			'save failure',
			{ viewport: { width: 1280, height: 900 } },
			{ allow: /status of 500/ }
		);
		const { page } = view;
		await view.goto();
		await page.route('**/*saveLayout*', (route) => route.fulfill({ status: 500, body: 'down' }));
		await page.getByRole('button', { name: 'Edit dashboard' }).click();
		await page.locator('[data-menu="default-RequestChart"]').click();
		await page
			.locator('[data-tile-id="default-RequestChart"] ul')
			.getByRole('button', { name: 'Shorter' })
			.click();
		const alert = page.getByRole('alert');
		await alert.waitFor({ timeout: 5000 }).catch(() => {});
		note(
			(await alert.textContent().catch(() => ''))?.includes('Your layout could not be saved'),
			'save failure: the alert says so'
		);
		const kept = (await shown(page))['default-RequestChart'];
		note(kept?.[3] === 4, `save failure: the layout stays on screen (${kept})`);
		await page.unroute('**/*saveLayout*');
		const save = saved(page);
		await page.getByRole('button', { name: 'Try again' }).click();
		note((await save) === 'success', 'save failure: Try again saves');
		await page
			.getByRole('alert')
			.waitFor({ state: 'detached', timeout: 3000 })
			.catch(() => {});
		note(!(await page.getByRole('alert').isVisible()), 'save failure: the alert goes away');
		await view.done();
	}

	// ---- 3. narrow: a plain list in reading order, no edit mode ------------------------------------------------
	{
		const view = await open('narrow 390', {
			viewport: { width: 390, height: 844 },
			isMobile: true
		});
		const { page } = view;
		await view.goto();
		const items = (await stored()).items;
		const reading = [...items].sort((a, b) => a.y - b.y || a.x - b.x).map((i) => i.id);
		note(
			JSON.stringify(await tileIds(page)) === JSON.stringify(reading),
			'narrow: tiles in reading order'
		);
		const widths = await page.$$eval('[data-tile-id]', (tiles) =>
			tiles.map((t) => Math.round(t.getBoundingClientRect().width))
		);
		note(
			new Set(widths).size === 1 && widths[0] > 340,
			`narrow: full width (${widths.join(', ')})`
		);
		note(
			!(await page.getByRole('button', { name: 'Edit dashboard' }).isVisible()),
			'narrow: no edit button'
		);
		note(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
			'narrow: no horizontal scroll'
		);
		await view.done();
	}

	// ---- 4. reduced motion: no transform transition, editing still works ----------------------------------------
	{
		const view = await open('reduced motion', {
			viewport: { width: 1280, height: 900 },
			reducedMotion: 'reduce'
		});
		const { page } = view;
		await view.goto();
		const transition = await page.$eval('[data-tile-id]', (t) => {
			const s = getComputedStyle(t);
			return `${s.transitionProperty} ${s.transitionDuration}`;
		});
		note(/ 0s$/.test(transition), `reduced motion: no transition (${transition})`);
		await page.getByRole('button', { name: 'Edit dashboard' }).click();
		const cell = await pitch(page);
		const save = saved(page);
		await drag(
			page,
			page.getByRole('button', { name: 'Move Active servers' }),
			-cell.x * 20,
			-cell.y * 20
		);
		note((await save) === 'success', 'reduced motion: a drag saves');
		await page.getByRole('button', { name: 'Done' }).click();
		await view.done();
	}

	// ---- 5. a legacy 4-column layout with the RevenueChart that never existed -----------------------------------
	{
		const legacy = [
			{ id: 'revenue', x: 0, y: 0, w: 4, h: 3, type: 'RevenueChart' },
			{ id: 'users', x: 4, y: 0, w: 2, h: 3, type: 'UserStats' },
			{ id: 'server-stats', x: 0, y: 3, w: 4, h: 3, type: 'ServerStats' },
			{ id: 'times', x: 0, y: 6, w: 2, h: 2, type: 'ResponseTimes' },
			{ id: 'popular', x: 2, y: 6, w: 2, h: 2, type: 'EndpointPopularity' }
		];
		await sql`delete from user_dashboards where user_id = ${userId}`;
		await sql`insert into user_dashboards (user_id, layout) values (${userId}, ${sql.json(legacy)})`;
		const view = await open('legacy layout', { viewport: { width: 1280, height: 900 } });
		const { page } = view;
		await view.goto();
		const onScreen = await shown(page);
		const expected = {
			users: [6, 0, 6, 3],
			'server-stats': [0, 3, 12, 3],
			times: [0, 6, 6, 2],
			popular: [6, 6, 6, 2]
		};
		note(
			JSON.stringify(onScreen) === JSON.stringify(expected),
			`legacy: converted to 12 columns, RevenueChart dropped ${JSON.stringify(onScreen)}`
		);
		note(
			canonical(await stored()) === canonical(legacy),
			'legacy: the stored row is not rewritten by the read'
		);
		await sql`update "user" set role = 'user' where id = ${userId}`;
		await view.goto();
		note(
			JSON.stringify(await tileIds(page)) === JSON.stringify(['server-stats', 'times', 'popular']),
			'legacy: a non-admin does not get the stored User stats'
		);
		await sql`update "user" set role = 'admin' where id = ${userId}`;
		await view.done();
	}

	// ---- 6. every widget at its minimum size (for the screenshots) ------------------------------------------------
	{
		const minimum = [
			{ id: 'chart', type: 'RequestChart', x: 0, y: 0, w: 4, h: 3 },
			{ id: 'stats', type: 'ServerStats', x: 4, y: 0, w: 3, h: 2 },
			{ id: 'times', type: 'ResponseTimes', x: 7, y: 0, w: 4, h: 2 },
			{ id: 'popular', type: 'EndpointPopularity', x: 0, y: 3, w: 3, h: 2 },
			{ id: 'servers', type: 'ActiveServers', x: 3, y: 3, w: 7, h: 2 },
			{ id: 'users', type: 'UserStats', x: 0, y: 5, w: 6, h: 2 }
		];
		await sql`update user_dashboards set layout = ${sql.json({ version: 1, items: minimum })} where user_id = ${userId}`;
		for (const width of [1280, 768]) {
			const view = await open(`minimum sizes ${width}`, { viewport: { width, height: 900 } });
			await view.goto();
			note(
				JSON.stringify(byType(minimum)) ===
					JSON.stringify(
						byType(
							Object.entries(await shown(view.page)).map(([id, [x, y, w, h]]) => ({
								type: minimum.find((m) => m.id === id).type,
								x,
								y,
								w,
								h
							}))
						)
					),
				`minimum sizes ${width}: all six at their minimum`
			);
			await view.done();
		}
	}

	await browser.close();
	await new Promise((r) => setTimeout(r, 500)); // browsers send reports a moment late
	const reports = await cspReports();
	note(
		reports.length === 0,
		`/csp-report received nothing (${reports.join('; ') || 'no counter'})`
	);

	// the control, so that "nothing" is not a counter that never counts
	{
		const control = await chromium.launch({
			executablePath: process.env.CHROMIUM_PATH || undefined
		});
		const page = await control.newPage();
		await page.goto(`${APP}/`, { waitUntil: 'networkidle' });
		await page.evaluate(() => {
			const el = document.createElement('style');
			el.textContent = 'body { color: red }';
			document.head.appendChild(el);
		});
		await page.waitForTimeout(500);
		await control.close();
		await new Promise((r) => setTimeout(r, 500));
		const after = await cspReports();
		note(
			after.length === 1 && after[0].includes('directive="style-src') && after[0].endsWith(' 1'),
			`control: an injected <style> element is reported (${after.join('; ')})`
		);
	}
} finally {
	server.kill();
	stub.close();
	await sql.end({ timeout: 2 });
}

if (failures.length) {
	console.error(`\n${failures.length} check(s) failed`);
	process.exit(1);
}
console.log('\nall checks passed');
