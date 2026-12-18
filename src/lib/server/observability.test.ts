/** The request line and the metrics of a `POST /observations` batch (docs/write-back-plan.md W8): the
 *  outcome and the counts from `locals.write`, through the same path as every other request. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLogSink } from '$lib/server/log';
import { registry } from '$lib/server/metrics';
import { observeRequest } from '$lib/server/observability';
import type { WriteSummary } from '$lib/types/write-back';

const enqueued = vi.hoisted(() => [] as unknown[]);
vi.mock('$lib/server/db/request-logs', () => ({
	enqueueRequestLog: (log: unknown) => enqueued.push(log)
}));

const ROUTE = '/[repo]/brapi/v2/observations';

function finish(write: WriteSummary | undefined, status: number) {
	const lines: string[] = [];
	setLogSink((line) => lines.push(line));
	observeRequest({
		request: new Request('http://localhost/Lab%2FGrid/brapi/v2/observations', { method: 'POST' }),
		locals: { user: { id: 'alice' }, authMethod: 'token', write },
		route: { id: ROUTE }
	} as never).finish(status, { brapi: true });
	setLogSink(undefined);
	return JSON.parse(lines[0]);
}

const counter = async (name: string, outcome: string) => {
	const line = (await registry.render())
		.split('\n')
		.find((l) => l.startsWith(`${name}{outcome="${outcome}"}`));
	return line ? Number(line.split(' ').at(-1)) : 0;
};

afterEach(() => {
	enqueued.length = 0;
});

describe('observeRequest with a write batch', () => {
	it('adds the outcome and the counts to the request line, and counts batch and observations', async () => {
		const before = {
			batches: await counter('mira_write_batches_total', 'committed'),
			created: await counter('mira_write_observations_total', 'created'),
			exists: await counter('mira_write_observations_total', 'exists'),
			rejected: await counter('mira_write_observations_total', 'rejected')
		};
		const line = finish(
			{ outcome: 'committed', posted: 7, created: 1, exists: 5, rejected: 1, commit: 'abc123' },
			200
		);
		expect(line).toMatchObject({
			msg: 'request',
			route: ROUTE,
			status: 200,
			writeOutcome: 'committed',
			writePosted: 7,
			writeCreated: 1,
			writeExists: 5,
			writeRejected: 1,
			writeCommit: 'abc123'
		});
		expect(await counter('mira_write_batches_total', 'committed')).toBe(before.batches + 1);
		expect(await counter('mira_write_observations_total', 'created')).toBe(before.created + 1);
		expect(await counter('mira_write_observations_total', 'exists')).toBe(before.exists + 5);
		expect(await counter('mira_write_observations_total', 'rejected')).toBe(before.rejected + 1);
		// the request_logs row is the ordinary one: route pattern, method, status
		expect(enqueued).toEqual([expect.objectContaining({ endpoint: ROUTE, method: 'POST' })]);
	});

	it('counts a refused batch, and leaves other requests without write fields', async () => {
		const before = await counter('mira_write_batches_total', 'refused');
		const refused = finish(
			{ outcome: 'refused', posted: 3, created: 0, exists: 0, rejected: 0 },
			403
		);
		expect(refused).toMatchObject({ writeOutcome: 'refused', status: 403 });
		expect(await counter('mira_write_batches_total', 'refused')).toBe(before + 1);

		const plain = finish(undefined, 200);
		expect(Object.keys(plain).filter((k) => k.startsWith('write'))).toEqual([]);
	});
});
