/**
 * The GitLab questions behind the write credential (docs/write-back-plan.md W4), each answered with the
 * exact fix when the answer is no. Which token asks what was measured on PLANTdataHUB (GitLab 19.6,
 * free plan) in the W4 spike:
 *
 * - the bot's own token: `GET /personal_access_tokens/self` (scopes, state, expiry), `GET /user`,
 *   `GET /projects/:id/members/all/:bot` (its role, also when it comes through a group), and
 *   `GET /projects/:id/repository/branches/:default`, whose `can_push` is GitLab's own answer to "may
 *   this account push to the default branch". That replaces reading the protected-branch rules, which
 *   needs a role the spike could not confirm a Developer has (ADR 0007 section 9).
 * - a person's own OIDC login: `GET /user`, then `GET /projects/:id/members/all/:them`. Not
 *   `permissions.project_access` of the project: it is null for someone who is Owner through a group.
 *
 * Nothing here logs or returns a token. Redirects are not followed.
 */
import { plantdatahubLimits } from '$lib/server/plantdatahub';
import { config } from '$lib/server/env';
import { fetchWithTimeout } from '$lib/server/fetch-timeout';
import { errorMessage, logger } from '$lib/server/log';
import type { Secret } from './secret';

export const ACCESS_LEVEL = { developer: 30, maintainer: 40 } as const;
/** A credential this close to its expiry is not used for a write: a commit must not fail half-way. */
export const EXPIRY_BLOCK_MS = 24 * 3600_000;
/** From here on the ARC page warns that the credential expires soon. */
export const EXPIRY_WARN_MS = 30 * 24 * 3600_000;

/** Why a credential cannot be used, and what the ARC's owner does about it. */
export interface CredentialProblem {
	code:
		| 'token-rejected'
		| 'token-revoked'
		| 'token-inactive'
		| 'scope'
		| 'no-expiry'
		| 'expired'
		| 'expiring'
		| 'not-a-service-account'
		| 'not-a-member'
		| 'role-too-low'
		| 'no-default-branch'
		| 'cannot-push'
		| 'bot-changed'
		| 'key-mismatch'
		| 'no-credential'
		| 'not-configured';
	message: string;
	fix: string;
}

/** GitLab could not be asked (timeout, network, 5xx, 429, an answer we cannot read): try again. */
export class GitlabUnavailable extends Error {
	constructor(readonly what: string) {
		super(`PLANTdataHUB did not answer (${what}). Try again shortly.`);
		this.name = 'GitlabUnavailable';
	}
}

type Json = Record<string, unknown>;

async function get(path: string, token: string): Promise<{ status: number; body?: Json }> {
	let res: Response;
	try {
		res = await fetchWithTimeout(
			`${config.oidc.issuerUrl}/api/v4${path}`,
			{ redirect: 'manual', headers: { Authorization: `Bearer ${token}` } },
			plantdatahubLimits
		);
	} catch (e) {
		logger.warn(`write-credential: PLANTdataHUB call failed: ${errorMessage(e)}`);
		throw new GitlabUnavailable('no answer');
	}
	if (res.status === 429 || res.status >= 500 || (res.status >= 300 && res.status < 400)) {
		await res.body?.cancel();
		throw new GitlabUnavailable(`status ${res.status}`);
	}
	if (res.status !== 200) {
		await res.body?.cancel();
		return { status: res.status };
	}
	try {
		const body: unknown = await res.json();
		if (body && typeof body === 'object' && !Array.isArray(body))
			return { status: 200, body: body as Json };
	} catch {
		// fall through
	}
	throw new GitlabUnavailable('an answer that could not be read');
}

const problem = (code: CredentialProblem['code'], message: string, fix: string) => ({
	code,
	message,
	fix
});

const NEW_TOKEN =
	"Create a new access token for the project's service account on PLANTdataHUB (role Developer or Maintainer, scope api, with an expiry date) and store it here.";

/** What a valid token says about itself and its bot. */
export interface TokenFacts {
	botUserId: number;
	botUsername: string;
	botName: string | null;
	scopes: string[];
	expiresAt: Date;
	accessLevel: number;
}

/** Midnight UTC of GitLab's `expires_at` date: the token stops working on that day. */
export function expiryOf(value: unknown): Date | undefined {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined;
	const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Validation on save and the first half of readiness: the token is a live `api` token with an expiry,
 * it belongs to a service account (a bot), and that account is a Developer or more in this project.
 * Throws `GitlabUnavailable` when GitLab cannot be asked.
 */
export async function checkToken(
	arcId: number,
	secret: Secret,
	now: Date
): Promise<{ ok: true; facts: TokenFacts } | { ok: false; problem: CredentialProblem }> {
	const token = secret.reveal();
	const self = await get('/personal_access_tokens/self', token);
	if (self.status === 401 || self.status === 403 || self.status === 404 || !self.body)
		return {
			ok: false,
			problem: problem(
				'token-rejected',
				'PLANTdataHUB does not accept this token: it was revoked, has expired, or is not a personal access token.',
				NEW_TOKEN
			)
		};
	const t = self.body;
	if (t.revoked === true)
		return { ok: false, problem: problem('token-revoked', 'This token was revoked.', NEW_TOKEN) };
	if (t.active === false)
		return {
			ok: false,
			problem: problem('token-inactive', 'This token is not active.', NEW_TOKEN)
		};
	const scopes = Array.isArray(t.scopes) ? t.scopes.filter((s) => typeof s === 'string') : [];
	if (!scopes.includes('api'))
		return {
			ok: false,
			problem: problem(
				'scope',
				`This token has the scope ${scopes.join(', ') || '(none)'}, but committing needs the scope api.`,
				NEW_TOKEN
			)
		};
	const expiresAt = expiryOf(t.expires_at);
	if (!expiresAt)
		return {
			ok: false,
			problem: problem('no-expiry', 'This token has no expiry date.', NEW_TOKEN)
		};
	if (expiresAt.getTime() <= now.getTime())
		return {
			ok: false,
			problem: problem('expired', `This token expired on ${t.expires_at}.`, NEW_TOKEN)
		};

	const me = await get('/user', token);
	if (!me.body)
		return {
			ok: false,
			problem: problem('token-rejected', 'PLANTdataHUB does not accept this token.', NEW_TOKEN)
		};
	const botUserId = me.body.id;
	const botUsername = me.body.username;
	if (typeof botUserId !== 'number' || typeof botUsername !== 'string')
		throw new GitlabUnavailable('an answer that could not be read');
	const botName = typeof me.body.name === 'string' ? me.body.name : null;
	if (me.body.bot !== true)
		return {
			ok: false,
			problem: problem(
				'not-a-service-account',
				`This token belongs to ${botUsername}, a person, not a service account. Commits would carry their name and stop when they leave.`,
				"Create a service account for this project on PLANTdataHUB (Settings, Access tokens, or the project's service accounts), give it the role Developer or Maintainer, and store a token of that account."
			)
		};

	const member = await get(`/projects/${arcId}/members/all/${botUserId}`, token);
	const level = member.body?.access_level;
	const account = botName ?? botUsername;
	if (!member.body || member.body.state === 'blocked' || typeof level !== 'number')
		return {
			ok: false,
			problem: problem(
				'not-a-member',
				`${account} is not a member of this ARC.`,
				`Add ${account} to this project on PLANTdataHUB with the role Developer or Maintainer (Manage, Members).`
			)
		};
	if (level < ACCESS_LEVEL.developer)
		return {
			ok: false,
			problem: problem(
				'role-too-low',
				`${account} is a member of this ARC with a role that cannot push (access level ${level}).`,
				`Give ${account} the role Developer or Maintainer in this project on PLANTdataHUB (Manage, Members).`
			)
		};

	return {
		ok: true,
		facts: { botUserId, botUsername, botName, scopes, expiresAt, accessLevel: level }
	};
}

/** The second half of readiness: may the bot push to the default branch? `can_push` comes from GitLab
 *  for the bot itself, so it already accounts for the role and the protected-branch rules. */
export async function checkPush(
	arcId: number,
	secret: Secret,
	facts: TokenFacts
): Promise<{ ok: true; branch: string } | { ok: false; problem: CredentialProblem }> {
	const token = secret.reveal();
	const project = await get(`/projects/${arcId}`, token);
	const branch = project.body?.default_branch;
	if (typeof branch !== 'string' || !branch)
		return {
			ok: false,
			problem: problem(
				'no-default-branch',
				'This ARC has no default branch to write to.',
				'Push a first commit to the ARC on PLANTdataHUB.'
			)
		};
	const res = await get(
		`/projects/${arcId}/repository/branches/${encodeURIComponent(branch)}`,
		token
	);
	if (!res.body) throw new GitlabUnavailable(`branch answered ${res.status}`);
	if (res.body.can_push === true) return { ok: true, branch };

	const account = facts.botName ?? facts.botUsername;
	const where = `Settings, Repository, Protected branches, "${branch}", Allowed to push and merge`;
	return {
		ok: false,
		problem: problem(
			'cannot-push',
			`${account} may not push to ${branch}: the branch is protected for a higher role than ${account}'s.`,
			facts.accessLevel < ACCESS_LEVEL.maintainer
				? `Either make ${account} a Maintainer of this ARC (Manage, Members), or allow Developers + Maintainers to push to ${branch} (${where}); the second also lets every human Developer push.`
				: `Allow Maintainers to push to ${branch} (${where}). If pushing must stay "No one", MIRA cannot write into this ARC.`
		)
	};
}

/** Whether `userId`'s own PLANTdataHUB login is a Maintainer (or Owner) of the project. Effective role,
 *  so membership through a group counts. Throws `GitlabUnavailable`. */
export async function userIsMaintainer(arcId: number, userToken: string): Promise<boolean> {
	const me = await get('/user', userToken);
	if (typeof me.body?.id !== 'number') return false;
	const member = await get(`/projects/${arcId}/members/all/${me.body.id}`, userToken);
	const level = member.body?.access_level;
	return (
		typeof level === 'number' &&
		level >= ACCESS_LEVEL.maintainer &&
		member.body?.state !== 'blocked'
	);
}
