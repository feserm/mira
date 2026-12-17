import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { expiryOf } from './gitlab-checks';
import { decryptSecret, encryptSecret, Secret } from './secret';

// gitlab-checks reads the validated env at import time; CI has no .env
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);

const KEY = 'k'.repeat(40);

describe('Secret', () => {
	const secret = new Secret('glpat-do-not-print');

	it('prints and serializes as [redacted] everywhere, and only reveal() gives the value', () => {
		expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
		expect(`${secret}`).toBe('[redacted]');
		expect(inspect({ secret })).not.toContain('glpat');
		expect(secret.reveal()).toBe('glpat-do-not-print');
	});

	it('round-trips through encryption, and another key cannot open it', async () => {
		const ciphertext = await encryptSecret(secret, KEY);
		expect(ciphertext).not.toContain('glpat');
		expect((await decryptSecret(ciphertext, KEY))?.reveal()).toBe('glpat-do-not-print');
		expect(await decryptSecret(ciphertext, 'o'.repeat(40))).toBeUndefined();
		expect(await decryptSecret('not ciphertext', KEY)).toBeUndefined();
	});
});

describe('expiryOf', () => {
	it("reads GitLab's date as midnight UTC, the moment the token stops working", () => {
		expect(expiryOf('2027-12-17')?.toISOString()).toBe('2027-12-17T00:00:00.000Z');
		expect([expiryOf(null), expiryOf('soon'), expiryOf(undefined)]).toEqual([
			undefined,
			undefined,
			undefined
		]);
	});
});
