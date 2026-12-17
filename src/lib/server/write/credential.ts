/**
 * The per-ARC write credential (docs/adr/0007-write-back-observations.md section 8, docs/write-back-plan.md
 * W4): storing, replacing and removing it, resolving it for a write, and the readiness check the ARC
 * page shows and `POST /observations` (W8) runs before any commit.
 *
 * The secret is only ever a `Secret` in memory (redacted in JSON, strings and logs) and ciphertext in
 * `arc_write_credential.secret_encrypted`, under `WRITE_CREDENTIAL_KEY`. Nothing here returns it to a
 * page; `CredentialView` is what may be shown.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { arcWriteCredential, roCrateStaging } from '$lib/server/db/schema';
import { config } from '$lib/server/env';
import { logger } from '$lib/server/log';
import {
	checkPush,
	checkToken,
	EXPIRY_BLOCK_MS,
	EXPIRY_WARN_MS,
	GitlabUnavailable,
	type CredentialProblem
} from './gitlab-checks';
import { decryptSecret, encryptSecret, type Secret } from './secret';

/** What the ARC page may show about a credential: never the secret. */
export interface CredentialView {
	kind: 'project_service_account';
	botUsername: string;
	botName: string | null;
	expiresAt: string;
	createdAt: string;
	validatedAt: string | null;
	lastError: string | null;
}

/** A credential ready to commit with. Only W7/W8 get one, from `checkWriteReadiness`. */
export interface WriteCredential {
	kind: 'project_service_account';
	/** which resolver found it; only `project` exists today */
	source: 'project';
	secret: Secret;
	botUserId: number;
	botUsername: string;
	botName: string | null;
	expiresAt: Date;
}

export type ResolveOutcome =
	| { kind: 'found'; credential: WriteCredential; view: CredentialView; rowId: string }
	| { kind: 'none' }
	| { kind: 'undecryptable'; view: CredentialView; rowId: string };

/**
 * One place a write credential can come from. The project credential is the only one today; a group
 * or an instance service account is another source added to `SOURCES` after it, so routes never change
 * (ADR 0007 section 8: "project credential first").
 */
export interface WriteCredentialSource {
	resolve(arcId: number, key: string): Promise<ResolveOutcome>;
}

type Row = typeof arcWriteCredential.$inferSelect;

function viewOf(row: Row): CredentialView {
	return {
		kind: 'project_service_account',
		botUsername: row.botUsername,
		botName: row.botName,
		expiresAt: row.expiresAt.toISOString(),
		createdAt: row.createdAt.toISOString(),
		validatedAt: row.validatedAt?.toISOString() ?? null,
		lastError: row.lastError
	};
}

const activeRow = (arcId: number) =>
	and(eq(arcWriteCredential.arcId, arcId), isNull(arcWriteCredential.removedAt));

/** The credential a Maintainer stored for this very ARC. */
export const projectCredentialSource: WriteCredentialSource = {
	async resolve(arcId, key) {
		const [row] = await db.select().from(arcWriteCredential).where(activeRow(arcId));
		if (!row?.secretEncrypted) return { kind: 'none' };
		const secret = await decryptSecret(row.secretEncrypted, key);
		if (!secret) return { kind: 'undecryptable', view: viewOf(row), rowId: row.id };
		return {
			kind: 'found',
			rowId: row.id,
			view: viewOf(row),
			credential: {
				kind: 'project_service_account',
				source: 'project',
				secret,
				botUserId: row.botUserId,
				botUsername: row.botUsername,
				botName: row.botName,
				expiresAt: row.expiresAt
			}
		};
	}
};

const SOURCES: WriteCredentialSource[] = [projectCredentialSource];

/** The first source that has a credential for this ARC (or cannot open the one it has). */
export async function resolveWriteCredential(arcId: number): Promise<ResolveOutcome> {
	const key = config.writeBack?.credentialKey;
	if (!key) return { kind: 'none' };
	for (const source of SOURCES) {
		const outcome = await source.resolve(arcId, key);
		if (outcome.kind !== 'none') return outcome;
	}
	return { kind: 'none' };
}

const NOT_CONFIGURED: CredentialProblem = {
	code: 'not-configured',
	message: 'Writing into ARCs is not switched on for this MIRA server.',
	fix: 'Ask the MIRA operators to set WRITE_BACK_ENABLED and WRITE_CREDENTIAL_KEY.'
};

export type Readiness =
	| {
			state: 'ready';
			credential: WriteCredential;
			view: CredentialView;
			branch: string;
			expiresInDays: number;
			/** set when the credential expires within 30 days */
			warning?: string;
	  }
	| { state: 'not-ready'; problem: CredentialProblem; view?: CredentialView }
	| { state: 'unavailable'; message: string; view?: CredentialView };

const days = (ms: number) => Math.floor(ms / (24 * 3600_000));

async function recordCheck(rowId: string, error: string | null, now: Date) {
	await db
		.update(arcWriteCredential)
		.set(error === null ? { validatedAt: now, lastError: null } : { lastError: error })
		.where(eq(arcWriteCredential.id, rowId));
}

/**
 * Can MIRA write into this ARC right now? Asks PLANTdataHUB with the credential itself, every time (a
 * revoked token or a changed branch rule shows at once): the token is valid, has the scope `api` and is
 * not about to expire (`EXPIRY_BLOCK_MS`), its service account is a Developer or more here, and GitLab
 * lets it push to the default branch. Otherwise the exact fix. Records the outcome on the row.
 */
export async function checkWriteReadiness(arcId: number, now = new Date()): Promise<Readiness> {
	if (!config.writeBack) return { state: 'not-ready', problem: NOT_CONFIGURED };
	const outcome = await resolveWriteCredential(arcId);
	if (outcome.kind === 'none')
		return {
			state: 'not-ready',
			problem: {
				code: 'no-credential',
				message: 'No write credential is stored for this ARC.',
				fix: "A Maintainer of this ARC creates a token for the project's service account on PLANTdataHUB (role Developer or Maintainer, scope api) and stores it on this page."
			}
		};
	if (outcome.kind === 'undecryptable') {
		const problem: CredentialProblem = {
			code: 'key-mismatch',
			message:
				'The stored token can no longer be read: the server key that protects it was changed.',
			fix: 'A Maintainer of this ARC stores the token again (or a new one).'
		};
		await recordCheck(outcome.rowId, problem.message, now);
		return { state: 'not-ready', problem, view: { ...outcome.view, lastError: problem.message } };
	}

	const { credential, view, rowId } = outcome;
	const fail = async (problem: CredentialProblem): Promise<Readiness> => {
		await recordCheck(rowId, `${problem.message} ${problem.fix}`, now);
		return { state: 'not-ready', problem, view: { ...view, lastError: problem.message } };
	};
	try {
		const token = await checkToken(arcId, credential.secret, now);
		if (!token.ok) return await fail(token.problem);
		if (token.facts.botUserId !== credential.botUserId)
			return await fail({
				code: 'bot-changed',
				message: `The stored token now belongs to ${token.facts.botUsername}, not to ${credential.botUsername}.`,
				fix: 'A Maintainer of this ARC stores the token again.'
			});
		const left = token.facts.expiresAt.getTime() - now.getTime();
		if (left <= EXPIRY_BLOCK_MS)
			return await fail({
				code: 'expiring',
				message: `The token expires within a day (${token.facts.expiresAt.toISOString().slice(0, 10)}).`,
				fix: "Create a new token for the project's service account and store it on this page."
			});
		const push = await checkPush(arcId, credential.secret, token.facts);
		if (!push.ok) return await fail(push.problem);

		await recordCheck(rowId, null, now);
		const expiresInDays = days(left);
		return {
			state: 'ready',
			credential: { ...credential, expiresAt: token.facts.expiresAt },
			view: { ...view, validatedAt: now.toISOString(), lastError: null },
			branch: push.branch,
			expiresInDays,
			warning:
				left <= EXPIRY_WARN_MS
					? `The token expires in ${expiresInDays} day${expiresInDays === 1 ? '' : 's'}: store a new one before then.`
					: undefined
		};
	} catch (e) {
		if (e instanceof GitlabUnavailable) return { state: 'unavailable', message: e.message, view };
		throw e;
	}
}

export type StoreResult =
	{ ok: true; view: CredentialView } | { ok: false; problem: CredentialProblem };

/**
 * Validates a token for this ARC and makes it the ARC's write credential, replacing the active one.
 * The caller has checked that `userId` is a Maintainer of the ARC. Throws `GitlabUnavailable`.
 */
export async function storeWriteCredential(
	arcId: number,
	userId: string,
	secret: Secret,
	now = new Date()
): Promise<StoreResult> {
	const key = config.writeBack?.credentialKey;
	if (!key) return { ok: false, problem: NOT_CONFIGURED };
	const checked = await checkToken(arcId, secret, now);
	if (!checked.ok) return { ok: false, problem: checked.problem };
	const facts = checked.facts;
	const secretEncrypted = await encryptSecret(secret, key);

	const row = await db.transaction(async (tx) => {
		// one writer per ARC at a time, so two saves cannot both insert an active row
		await tx.execute(
			sql`select 1 from ${roCrateStaging} where ${roCrateStaging.arcId} = ${arcId} for update`
		);
		await tx
			.update(arcWriteCredential)
			.set({ removedAt: now, removedBy: userId, secretEncrypted: null })
			.where(activeRow(arcId));
		const [inserted] = await tx
			.insert(arcWriteCredential)
			.values({
				arcId,
				secretEncrypted,
				botUserId: facts.botUserId,
				botUsername: facts.botUsername,
				botName: facts.botName,
				expiresAt: facts.expiresAt,
				scopes: facts.scopes,
				createdBy: userId,
				createdAt: now,
				validatedAt: now
			})
			.returning();
		return inserted;
	});
	logger.info('write-credential: stored', {
		arc_id: arcId,
		bot: facts.botUsername,
		user_id: userId,
		expires_at: facts.expiresAt.toISOString().slice(0, 10)
	});
	return { ok: true, view: viewOf(row) };
}

/** Removes the ARC's active credential (the row stays, without its secret). False if there was none. */
export async function removeWriteCredential(
	arcId: number,
	userId: string,
	now = new Date()
): Promise<boolean> {
	const removed = await db
		.update(arcWriteCredential)
		.set({ removedAt: now, removedBy: userId, secretEncrypted: null })
		.where(activeRow(arcId))
		.returning({ id: arcWriteCredential.id });
	if (removed.length) logger.info('write-credential: removed', { arc_id: arcId, user_id: userId });
	return removed.length > 0;
}
