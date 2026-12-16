// `pnpm dev`: everything the dev server needs, in one terminal.
//   1. the local Postgres from compose.yaml, waited on until it answers (skipped when DATABASE_URL is not local),
//   2. the pending migrations (`drizzle-kit migrate`, the same SQL the migration Job runs),
//   3. the ETL worker, rebuilt on change (`vite build --watch`, vite.worker.config.ts) and restarted on each build,
//   4. `vite dev`, with this script's arguments (`pnpm dev --open`, `pnpm dev --host`).
// Ctrl+C stops the worker and Vite; the database keeps running (`docker compose stop` stops it).
// `pnpm dev:web` is Vite alone.
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = { ...process.env, FORCE_COLOR: process.stdout.isTTY ? '1' : '0' };
const log = (message) => console.log(`\x1b[36m[dev]\x1b[0m ${message}`);
const fail = (message) => {
	console.error(`\x1b[31m[dev]\x1b[0m ${message}`);
	process.exit(1);
};

// The tools' own entry points, run with this Node: `pnpm exec` would start each in a process group of its
// own, which Ctrl+C in the terminal does not reach.
const VITE = 'node_modules/vite/bin/vite.js';
const DRIZZLE_KIT = 'node_modules/drizzle-kit/bin.cjs';
const node = process.execPath;

/** Runs a command to completion; resolves with its exit code. */
const run = (command, args, options = {}) =>
	new Promise((resolve) => {
		const child = spawn(command, args, { stdio: 'inherit', env, ...options });
		child.on('error', () => resolve(127));
		child.on('exit', (code) => resolve(code ?? 1));
	});

if (!process.env.DATABASE_URL)
	fail('DATABASE_URL is not set: copy .env.example to .env and fill it in.');

// ---- 1. Postgres ---------------------------------------------------------------------------------------------
const { hostname } = new URL(process.env.DATABASE_URL);
if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
	log('starting Postgres (docker compose) …');
	if ((await run('docker', ['compose', 'up', '--detach', '--wait', 'db'])) !== 0)
		fail('could not start Postgres with `docker compose up`. Is Docker running?');
} else {
	log(`DATABASE_URL points at ${hostname}, not this machine: not starting the local Postgres.`);
}

// ---- 2. migrations ------------------------------------------------------------------------------------------
log('applying migrations …');
if ((await run(node, [DRIZZLE_KIT, 'migrate'])) !== 0)
	fail(
		'the migrations failed (above). A database made with `pnpm db:push` has no migration history: ' +
			'run `pnpm db:push` instead, or start from an empty database.'
	);

// ---- 3. + 4. the worker and Vite ------------------------------------------------------------------------------
const children = new Set();
/** The exit code once stopping, else undefined. */
let stopping;

/** Starts a long-running child; with `label`, its output is piped through `filter` and prefixed. */
function start(command, args, { label, filter = () => true, extraEnv } = {}) {
	const child = spawn(command, args, {
		env: { ...env, ...extraEnv },
		stdio: label ? ['ignore', 'pipe', 'pipe'] : 'inherit'
	});
	children.add(child);
	child.on('exit', () => {
		children.delete(child);
		if (stopping !== undefined && children.size === 0) process.exit(stopping);
	});
	if (label)
		for (const stream of [child.stdout, child.stderr])
			createInterface({ input: stream }).on('line', (line) => {
				if (stream === child.stderr || filter(line))
					console.log(`\x1b[35m[${label}]\x1b[0m ${line}`);
			});
	return child;
}

function stop(code = 0) {
	if (stopping !== undefined) return;
	stopping = code;
	if (children.size === 0) process.exit(code);
	for (const child of children) child.kill('SIGTERM');
	// the worker hands its job back on SIGTERM (docs/etl-worker.md); give it a moment, then go
	setTimeout(() => process.exit(code), 5000);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

log('starting the ETL worker (rebuilt and restarted on change) …');
rmSync('build-worker/worker.js', { force: true });
start(node, [VITE, 'build', '--config', 'vite.worker.config.ts', '--watch'], {
	label: 'worker build',
	filter: (line) => /error|built in/i.test(line)
});
// node --watch-path restarts the worker whenever the bundle is rewritten
const built = await new Promise((resolve) => {
	const started = Date.now();
	const poll = setInterval(() => {
		if (existsSync('build-worker/worker.js') || Date.now() - started > 60_000) {
			clearInterval(poll);
			resolve(existsSync('build-worker/worker.js'));
		}
	}, 200);
});
if (built)
	start(node, ['--watch-path=build-worker', 'build-worker/worker.js'], {
		label: 'worker',
		filter: (line) => !/^(Restarting|Completed running)/.test(line),
		// as Vite runs the app: allows an http ORIGIN (src/lib/server/env.ts)
		extraEnv: { NODE_ENV: 'development' }
	});
else
	log(
		'the worker did not build within a minute (see [worker build] above); continuing without it.'
	);

log('starting Vite …');
const vite = start(node, [VITE, 'dev', ...process.argv.slice(2)]);
vite.on('exit', (code) => stop(code ?? 0));
