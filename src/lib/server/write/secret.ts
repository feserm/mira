/**
 * The write credential's secret in memory, and its encryption at rest (docs/write-back-plan.md W4).
 *
 * `Secret` keeps the token out of anything that serializes or prints an object: `JSON.stringify`,
 * template strings, `console.log`/`util.inspect` and SvelteKit's page data all see `[redacted]`. The
 * value comes out only through `reveal()`, which only the GitLab calls use.
 */
import { inspect } from 'node:util';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';

const REDACTED = '[redacted]';

export class Secret {
	readonly #value: string;
	constructor(value: string) {
		this.#value = value;
	}
	reveal(): string {
		return this.#value;
	}
	toJSON() {
		return REDACTED;
	}
	toString() {
		return REDACTED;
	}
	[inspect.custom]() {
		return REDACTED;
	}
}

/** Encrypts under `WRITE_CREDENTIAL_KEY` (better-auth's XChaCha20-Poly1305 with a key derived from it,
 *  the same primitive that protects the stored OIDC tokens under `BETTER_AUTH_SECRET`). */
export function encryptSecret(secret: Secret, key: string): Promise<string> {
	return symmetricEncrypt({ key, data: secret.reveal() });
}

/** Undefined when the ciphertext does not open under `key` (the key was rotated, or the row is damaged). */
export async function decryptSecret(ciphertext: string, key: string): Promise<Secret | undefined> {
	try {
		const value = await symmetricDecrypt({ key, data: ciphertext });
		return value ? new Secret(value) : undefined;
	} catch {
		return undefined;
	}
}
