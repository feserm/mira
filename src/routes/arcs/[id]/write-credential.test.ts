/** The write credential on the ARC page (docs/write-back-plan.md W4): store, replace, remove, and the
 *  readiness check, through the real load and actions against Postgres (DML-only role) and a stubbed
 *  PLANTdataHUB. Every test also checks that the secret appears in no answer, no page data, no log line
 *  and no database column but the ciphertext. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isActionFailure, isHttpError } from '@sveltejs/kit';
import { eq, sql } from 'drizzle-orm';
import { resetArcAccessCache } from '$lib/server/arc-access';
import { arcWriteCredential, roCrateStaging } from '$lib/server/db/schema';
import { setLogSink } from '$lib/server/log';
import { authenticatedLocals } from '$lib/server/test-support/brapi-event';
import { useTestDb } from '$lib/server/test-support/db-mock';
import {
	createDmlTestDb,
	hasTestDb,
	placeholderWithoutDb,
	type DmlTestDb
} from '$lib/server/test-support/dml-db';
import { envModule, TEST_WRITE_CREDENTIAL_KEY } from '$lib/server/test-support/env-mock';
import { stubGitlab, type GitlabStub } from '$lib/server/test-support/gitlab-stub';
import { seedOidcLogin } from '$lib/server/test-support/oidc-seed';
import { stageArc } from '$lib/server/test-support/seed';
import { checkWriteReadiness, resolveWriteCredential } from '$lib/server/write/credential';
import { actions, load } from './+page.server';

vi.mock('$lib/server/db', async () => (await import('$lib/server/test-support/db-mock')).dbModule);
vi.mock(
	'$lib/server/env',
	async () => (await import('$lib/server/test-support/env-mock')).envModule
);
vi.mock('$lib/server/auth', () => ({ auth: { api: {} } }));
// The page load fetches the project with the signed-in user's token through better-auth's session.
vi.mock('$lib/server/plantdatahub-token', () => ({
	getAccessToken: async (event: { locals: { user?: { id: string } } }) =>
		`tok-${event.locals.user?.id}`
}));

const ARC = 31;
const OTHER_ARC = 32;
const BOT = { id: 900, username: 'service_account_project_31_abc', name: 'MIRA[bot]', bot: true };
const SECRET = 'glpat-the-very-secret-bot-token-31';
const PEOPLE = { alice: 101, dave: 102 } as const; // alice: Maintainer, dave: Developer

const inDays = (days: number) =>
	new Date(Date.now() + days * 24 * 3600_000).toISOString().slice(0, 10);

describe.skipIf(!hasTestDb)('ARC write credential (stubbed PLANTdataHUB)', () => {
	let t: DmlTestDb;
	let gitlab: GitlabStub;
	let logs: string[];
	let quiet: ReturnType<typeof vi.spyOn>;

	beforeAll(async () => {
		t = await createDmlTestDb();
		useTestDb(t.db);
		for (const who of ['alice', 'dave'] as const)
			await seedOidcLogin(t.db, who, { accessToken: `tok-${who}` });
		await stageArc(t.db, ARC, 'Lab/Writable');
		await stageArc(t.db, OTHER_ARC, 'Lab/Other');
	});
	afterAll(async () => {
		useTestDb(undefined);
		await t?.drop();
	});
	beforeEach(async () => {
		await t.db.delete(arcWriteCredential);
		resetArcAccessCache();
		envModule.config.writeBack = { credentialKey: TEST_WRITE_CREDENTIAL_KEY };
		logs = [];
		setLogSink((line) => logs.push(line));
		quiet = vi.spyOn(console, 'log').mockImplementation(() => {});

		gitlab = stubGitlab();
		gitlab.setUser('tok-alice', { id: PEOPLE.alice, username: 'alice' });
		gitlab.setUser('tok-dave', { id: PEOPLE.dave, username: 'dave' });
		gitlab.setUser(SECRET, BOT);
		gitlab.setPat(SECRET, { scopes: ['api'], expiresAt: inDays(200) });
		for (const id of [ARC, OTHER_ARC]) {
			gitlab.setProject(id, { visibility: 'private', members: ['tok-alice', 'tok-dave', SECRET] });
			gitlab.setMember(id, PEOPLE.alice, 40);
			gitlab.setMember(id, PEOPLE.dave, 30);
			gitlab.setBranch(id, { name: 'main', pushLevel: 40 });
		}
		gitlab.setMember(ARC, BOT.id, 40);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		setLogSink(undefined);
		quiet.mockRestore();
		// the secret never leaves: no log line, whatever the test did
		expect(logs.join('\n')).not.toContain(SECRET);
	});

	function event(who: string, form: Record<string, string> = {}, id = ARC) {
		const body = new FormData();
		for (const [k, v] of Object.entries(form)) body.set(k, v);
		return {
			locals: authenticatedLocals(who),
			params: { id: String(id) },
			url: new URL(`http://localhost/arcs/${id}`),
			request: new Request(`http://localhost/arcs/${id}`, { method: 'POST', body }),
			setHeaders: () => {}
		};
	}

	/** The action's answer as a client sees it, checked for the secret. */
	async function act(
		name: 'storeWriteCredential' | 'removeWriteCredential',
		...args: Parameters<typeof event>
	) {
		let answer: { status: number; message?: string; success?: boolean };
		try {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const res: any = await actions[name](event(...args) as any);
			answer = isActionFailure(res)
				? { status: res.status, ...(res.data as unknown as { message: string }) }
				: { status: 200, ...res };
		} catch (e) {
			if (!isHttpError(e)) throw e;
			answer = { status: e.status, message: e.body.message };
		}
		expect(JSON.stringify(answer)).not.toContain(SECRET);
		return answer;
	}

	const store = (who = 'alice', token = SECRET) => act('storeWriteCredential', who, { token });

	/** What the page gets, checked for the secret. */
	async function panel(who = 'alice') {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const data: any = await load(event(who) as any);
		expect(JSON.stringify(data)).not.toContain(SECRET);
		return data.writeBack;
	}

	const rows = () =>
		t.db.select().from(arcWriteCredential).where(eq(arcWriteCredential.arcId, ARC));

	it('stores a valid token encrypted, shows only the bot and the expiry, and is ready', async () => {
		const res = await store();
		expect(res).toMatchObject({ status: 200, success: true });
		expect(res.message).toContain('MIRA[bot]');

		const [row] = await rows();
		expect(row).toMatchObject({
			kind: 'project_service_account',
			botUserId: BOT.id,
			botUsername: BOT.username,
			botName: 'MIRA[bot]',
			scopes: ['api'],
			createdBy: 'alice',
			removedAt: null
		});
		expect(row.secretEncrypted).toBeTruthy();
		const dump = await t.db.execute(
			sql`select to_jsonb(c)::text as row from arc_write_credential c`
		);
		expect(JSON.stringify(dump)).not.toContain(SECRET);

		const view = await panel();
		expect(view).toMatchObject({
			enabled: true,
			imported: true,
			canManage: true,
			state: 'ready',
			branch: 'main',
			warning: null,
			credential: { botUsername: BOT.username, botName: 'MIRA[bot]', lastError: null }
		});
		expect(view.expiresInDays).toBeGreaterThan(190);

		// W8 gets the token back through the resolver, wrapped: it serializes and prints as [redacted]
		const resolved = await resolveWriteCredential(ARC);
		expect(resolved.kind).toBe('found');
		if (resolved.kind !== 'found') return;
		expect(resolved.credential.secret.reveal()).toBe(SECRET);
		expect(JSON.stringify(resolved)).not.toContain(SECRET);
		expect(`${resolved.credential.secret}`).toBe('[redacted]');
	});

	it('refuses a token without the scope api, naming the fix, and stores nothing', async () => {
		gitlab.setPat(SECRET, { scopes: ['read_api'], expiresAt: inDays(200) });
		const res = await store();
		expect(res.status).toBe(400);
		expect(res.message).toMatch(
			/scope read_api, but committing needs the scope api.*Create a new access token/
		);
		expect(await rows()).toEqual([]);
	});

	it('refuses an expired token', async () => {
		gitlab.setPat(SECRET, { scopes: ['api'], expiresAt: inDays(-1) });
		const res = await store();
		expect(res.status).toBe(400);
		expect(res.message).toMatch(/expired on/);
		expect(await rows()).toEqual([]);
	});

	it('refuses a revoked token, whether GitLab says so or no longer knows it', async () => {
		gitlab.setPat(SECRET, { scopes: ['api'], revoked: true, expiresAt: inDays(200) });
		expect((await store()).message).toMatch(/revoked/);
		gitlab.rejectToken(SECRET);
		expect((await store()).message).toMatch(/does not accept this token/);
		expect(await rows()).toEqual([]);
	});

	it('refuses a token whose service account is not a member of this ARC', async () => {
		gitlab.setMember(ARC, BOT.id, 0);
		const res = await store();
		expect(res.status).toBe(400);
		expect(res.message).toMatch(/MIRA\[bot\] is not a member of this ARC.*Developer or Maintainer/);
		expect(await rows()).toEqual([]);
	});

	it("refuses a person's own token", async () => {
		gitlab.setUser(SECRET, { ...BOT, bot: false });
		expect((await store()).message).toMatch(/a person, not a service account/);
		expect(await rows()).toEqual([]);
	});

	it('a Developer bot with main protected for Maintainers is stored but not ready, with both fixes', async () => {
		gitlab.setMember(ARC, BOT.id, 30);
		expect((await store()).status).toBe(200);
		const view = await panel();
		expect(view.state).toBe('not-ready');
		expect(view.message).toMatch(/may not push to main/);
		expect(view.fix).toMatch(
			/make MIRA\[bot\] a Maintainer.*or allow Developers \+ Maintainers to push to main/
		);
		const [row] = await rows();
		expect(row.lastError).toMatch(/may not push to main/);

		gitlab.setBranch(ARC, { name: 'main', pushLevel: 30 }); // the owner allows Developers to push
		expect((await panel()).state).toBe('ready');
		expect((await rows())[0].lastError).toBeNull();
	});

	it('a Maintainer bot on a branch nobody may push to is told so', async () => {
		await store();
		gitlab.setBranch(ARC, { name: 'main', pushLevel: 0 });
		const view = await panel();
		expect(view.state).toBe('not-ready');
		expect(view.fix).toMatch(/Allow Maintainers to push to main.*MIRA cannot write/);
	});

	it('a token revoked after it was stored makes the ARC not ready, with the fix', async () => {
		await store();
		gitlab.rejectToken(SECRET);
		const readiness = await checkWriteReadiness(ARC);
		expect(readiness).toMatchObject({
			state: 'not-ready',
			problem: { code: 'token-rejected', fix: expect.stringMatching(/Create a new access token/) }
		});
		expect(JSON.stringify(readiness)).not.toContain(SECRET);
	});

	it('warns 30 days before the expiry, and is not ready on the last day', async () => {
		gitlab.setPat(SECRET, { scopes: ['api'], expiresAt: inDays(10) });
		await store();
		const view = await panel();
		expect(view.state).toBe('ready');
		expect(view.warning).toMatch(/expires in \d+ days/);
		const [row] = await rows(); // 12 hours before the token stops working
		const lastDay = await checkWriteReadiness(
			ARC,
			new Date(row.expiresAt.getTime() - 12 * 3600_000)
		);
		expect(lastDay).toMatchObject({ state: 'not-ready', problem: { code: 'expiring' } });
	});

	it('a Developer of the ARC may not store, replace or remove the credential (403), and the token is not even tried', async () => {
		const res = await store('dave');
		expect(res).toMatchObject({ status: 403, message: expect.stringMatching(/Only a Maintainer/) });
		expect(await rows()).toEqual([]);
		expect(gitlab.apiCalls().filter((c) => c.token === SECRET)).toEqual([]);

		await store('alice');
		expect((await act('removeWriteCredential', 'dave')).status).toBe(403);
		expect((await rows())[0].removedAt).toBeNull();
		expect((await panel('dave')).canManage).toBe(false);
	});

	it('replaces the active credential and keeps the old row without its secret', async () => {
		await store();
		await store();
		const all = await rows();
		expect(all).toHaveLength(2);
		const [active, old] = [all.filter((r) => !r.removedAt), all.filter((r) => r.removedAt)];
		expect(active).toHaveLength(1);
		expect(old[0]).toMatchObject({ secretEncrypted: null, removedBy: 'alice' });
	});

	it('removes the credential: no secret kept, the ARC is no longer ready', async () => {
		await store();
		expect(await act('removeWriteCredential', 'alice')).toMatchObject({
			status: 200,
			success: true
		});
		const [row] = await rows();
		expect(row).toMatchObject({ secretEncrypted: null, removedBy: 'alice' });
		expect((await panel()).state).toBe('not-ready');
		expect((await resolveWriteCredential(ARC)).kind).toBe('none');
		expect((await act('removeWriteCredential', 'alice')).status).toBe(404);
	});

	it('a credential stored for one ARC does nothing for another', async () => {
		await store();
		expect(await checkWriteReadiness(OTHER_ARC)).toMatchObject({
			state: 'not-ready',
			problem: { code: 'no-credential' }
		});
	});

	it('after WRITE_CREDENTIAL_KEY changes, the stored token cannot be read and must be stored again', async () => {
		await store();
		envModule.config.writeBack = { credentialKey: 'r'.repeat(40) };
		const view = await panel();
		expect(view).toMatchObject({ state: 'not-ready' });
		expect(view.message).toMatch(/server key that protects it was changed/);
	});

	it('lists the data files write-back stopped writing to, with the fix (W7)', async () => {
		const path = 'assays/scoring/dataset/scores.txt';
		await t.db
			.update(roCrateStaging)
			.set({
				writeBlockedFiles: [
					{
						path,
						commit: 'c'.repeat(40),
						reason: 'after commit cccccccc it is stored in git, not as a Git LFS pointer.',
						at: '2026-12-17T12:00:00.000Z'
					}
				]
			})
			.where(eq(roCrateStaging.arcId, ARC));
		try {
			const shown = await panel();
			expect(shown.blockedFiles).toEqual([
				expect.objectContaining({ path, commit: 'c'.repeat(40) })
			]);
			expect(shown.blockedFiles[0].fix).toContain(`git lfs migrate import --include="${path}"`);
		} finally {
			await t.db
				.update(roCrateStaging)
				.set({ writeBlockedFiles: [] })
				.where(eq(roCrateStaging.arcId, ARC));
		}
		expect((await panel()).blockedFiles).toEqual([]);
	});

	it('with write-back switched off the page says so and the actions refuse', async () => {
		envModule.config.writeBack = undefined;
		expect(await panel()).toMatchObject({ enabled: false, credential: null });
		expect((await store()).status).toBe(400);
		expect(await rows()).toEqual([]);
	});

	it('refuses an empty or malformed token field without asking PLANTdataHUB about it', async () => {
		expect((await store('alice', '   ')).status).toBe(400);
		expect((await store('alice', 'two words')).status).toBe(400);
		expect(gitlab.apiCalls().filter((c) => c.path === '/personal_access_tokens/self')).toEqual([]);
	});

	it('answers 503 when PLANTdataHUB fails during validation, storing nothing', async () => {
		const real = globalThis.fetch;
		vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
			String(input).includes('/personal_access_tokens/self')
				? new Response('down', { status: 502 })
				: real(input, init)
		);
		const res = await store();
		expect(res.status).toBe(503);
		expect(await rows()).toEqual([]);
	});
});

placeholderWithoutDb('ARC write credential');
