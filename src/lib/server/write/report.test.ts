import { describe, expect, it, vi } from 'vitest';
import { MAX_ENTRIES, mergeWriteReport } from './report';

// report.ts imports $lib/server/db, which connects from the validated env at import time; CI has
// no .env, and mergeWriteReport is pure.
vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);

const at = (day: number) => new Date(Date.UTC(2026, 11, day));

describe('mergeWriteReport', () => {
	it('adds new entries and counts a repeat from a later batch instead of repeating it', () => {
		const first = mergeWriteReport(
			[],
			[
				{ kind: 'rejected', message: 'A' },
				{ kind: 'tie-break', message: 'B' }
			],
			at(17)
		);
		expect(first).toHaveLength(2);
		const second = mergeWriteReport(first, [{ kind: 'rejected', message: 'A' }], at(18));
		expect(second[0]).toEqual({
			kind: 'rejected',
			message: 'A',
			firstAt: at(17).toISOString(),
			lastAt: at(18).toISOString(),
			count: 2
		});
		expect(second[1]).toMatchObject({ message: 'B', count: 1 });
	});

	it('counts an entry once per batch, keeps kinds apart, and keeps the newest entries only', () => {
		const once = mergeWriteReport(
			[],
			[
				{ kind: 'rejected', message: 'A' },
				{ kind: 'rejected', message: 'A' },
				{ kind: 'warning', message: 'A' }
			],
			at(17)
		);
		expect(once.map((e) => [e.kind, e.count])).toEqual([
			['rejected', 1],
			['warning', 1]
		]);

		let report = once;
		for (let i = 0; i < MAX_ENTRIES + 5; i++)
			report = mergeWriteReport(report, [{ kind: 'rejected', message: `m${i}` }], at(18));
		expect(report).toHaveLength(MAX_ENTRIES);
		expect(report.some((e) => e.message === 'A')).toBe(false); // the oldest went
	});
});
