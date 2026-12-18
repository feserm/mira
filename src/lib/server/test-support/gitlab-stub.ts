/** A stand-in for PLANTdataHUB: the OIDC endpoints (discovery and the refresh grant),
 *  `GET /api/v4/projects/:id`, and the calls behind the write credential (W4: `/personal_access_tokens/self`,
 *  `/user`, `/projects/:id/members/all/:user`, `/projects/:id/repository/branches/:name`), installed as the global `fetch`. It counts refresh grants and project
 *  calls and never exposes the tokens it hands out beyond what the caller passes in. Call
 *  `vi.unstubAllGlobals()` afterwards.
 *
 *  Projects follow GitLab's rules for what the access check relies on: anonymous callers see only
 *  `public` projects (404 otherwise); a bearer token GitLab does not know is a 401; a known token sees
 *  `public` and `internal` projects and `private` ones it is a member of (404 otherwise). */
import { vi } from 'vitest';
import { createRepo, webUrlOf, type RepoStub } from './gitlab-repo-stub';

export type Visibility = 'public' | 'internal' | 'private';

/** How the project endpoint misbehaves: an HTTP status for every call, or `'network'` (the connection
 *  fails), or `'hang'` (never answers; the caller's timeout must cut it off). */
export type ProjectFault = number | 'network' | 'hang';

export interface GitlabStub {
	/** how many `grant_type=refresh_token` requests reached the token endpoint */
	refreshCalls(): number;
	/** Creates or changes a project. `members` are access tokens that belong to it. */
	setProject(id: number, project: { visibility: Visibility; members?: string[] }): void;
	/** Tells the stub which access tokens exist (a token it does not know is a 401). */
	acceptToken(token: string): void;
	rejectToken(token: string): void;
	/** Every project call so far, oldest first: the project id and the token sent (undefined: anonymous). */
	projectCalls(): { id: number; token: string | undefined }[];
	/** Every project call from now on fails this way; `undefined` restores normal answers. */
	failProjects(fault: ProjectFault | undefined): void;

	// --- the write credential (W4) ---
	/** Who a token is (`GET /user`). Also accepts the token. */
	setUser(
		token: string,
		user: { id: number; username: string; name?: string; bot?: boolean }
	): void;
	/** Makes a token a personal access token (`GET /personal_access_tokens/self`); an OAuth token without
	 *  this answers 404 there, as GitLab does. `expiresAt` is GitLab's date, `YYYY-MM-DD`. */
	setPat(
		token: string,
		pat: { scopes: string[]; active?: boolean; revoked?: boolean; expiresAt?: string | null }
	): void;
	/** A user's effective role in a project (`GET /projects/:id/members/all/:user`); 0 removes it. */
	setMember(projectId: number, userId: number, accessLevel: number): void;
	/** The project's default branch and who may push to it (`can_push` in `GET .../branches/:name`):
	 *  30 Developers + Maintainers, 40 Maintainers (GitLab's default), 0 no one. */
	setBranch(projectId: number, branch: { name: string; pushLevel: 0 | 30 | 40 }): void;
	/** Every call to the API outside the project endpoint, oldest first: path and token. */
	apiCalls(): { path: string; token: string | undefined }[];

	// --- the repository (W7) ---
	/** Gives the project a git repository with these files in one first commit (`lfs`: the paths stored
	 *  as Git LFS pointers) and the LFS endpoints; see gitlab-repo-stub.ts. The branch head answered by
	 *  `GET .../branches/:name` is then the repository's. */
	repo(
		projectId: number,
		files: Record<string, string | Uint8Array>,
		opts?: { lfs?: string[] }
	): RepoStub;
}

export interface GitlabStubOptions {
	accessToken?: string;
	refreshToken?: string;
	/** Projects that exist without a `setProject` call: `'public'` (for suites that are not about
	 *  access) or none (404 for everyone). */
	unknownProjects?: 'public';
	/** GitLab semantics: a refresh token works once. The grant answers 400 `invalid_grant` for any
	 *  refresh token but the one issued last (initially this value), and hands out a new one each time. */
	singleUseFrom?: string;
	/** how long the token endpoint takes to answer, so overlapping refreshes really overlap */
	delayMs?: number;
}

export function stubGitlab(opts: GitlabStubOptions = {}): GitlabStub {
	const base = 'https://gitlab.test';
	const accessToken = opts.accessToken ?? 'glpat-fresh';
	const refreshTokenValue = opts.refreshToken ?? 'glrt-next';
	let refreshes = 0;
	const projects = new Map<number, { visibility: Visibility; members: Set<string> }>();
	const tokens = new Set<string>([accessToken]);
	const calls: { id: number; token: string | undefined }[] = [];
	let fault: ProjectFault | undefined;
	let valid = opts.singleUseFrom;
	const users = new Map<string, { id: number; username: string; name?: string; bot?: boolean }>();
	const pats = new Map<
		string,
		{ scopes: string[]; active?: boolean; revoked?: boolean; expiresAt?: string | null }
	>();
	const memberLevels = new Map<string, number>();
	const branches = new Map<number, { name: string; pushLevel: 0 | 30 | 40 }>();
	const apiCalls: { path: string; token: string | undefined }[] = [];
	const repos = new Map<number, ReturnType<typeof createRepo>>();
	const repoContext = {
		base,
		userOf: (token: string | undefined) =>
			token !== undefined && tokens.has(token) ? users.get(token) : undefined,
		levelOf: (projectId: number, token: string | undefined) => levelOf(projectId, token),
		branchOf: (projectId: number) =>
			branches.get(projectId) ?? { name: 'main', pushLevel: 40 as const }
	};
	const levelOf = (projectId: number, token: string | undefined) => {
		const user = token === undefined ? undefined : users.get(token);
		return user ? (memberLevels.get(`${projectId}:${user.id}`) ?? 0) : 0;
	};
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

	vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		for (const repo of repos.values()) {
			const answer = await repo.handle(
				new URL(url),
				(init?.method ?? 'GET').toUpperCase(),
				new Headers(init?.headers),
				init?.body
			);
			if (answer) return answer;
		}
		if (url === `${base}/.well-known/openid-configuration`) {
			return json({
				issuer: base,
				authorization_endpoint: `${base}/oauth/authorize`,
				token_endpoint: `${base}/oauth/token`,
				userinfo_endpoint: `${base}/oauth/userinfo`,
				jwks_uri: `${base}/oauth/discovery/keys`
			});
		}
		const projectMatch = new RegExp(`^${base}/api/v4/projects/(\\d+)(?:\\?.*)?$`).exec(url);
		if (projectMatch) {
			const id = Number(projectMatch[1]);
			const auth = new Headers(init?.headers).get('authorization');
			const token = auth?.replace(/^Bearer /, '');
			calls.push({ id, token });
			if (fault === 'network') throw new TypeError('fetch failed');
			if (fault === 'hang') {
				return new Promise<Response>((_, reject) =>
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
				);
			}
			if (fault !== undefined) return json({ message: 'fault' }, fault);
			if (token !== undefined && !tokens.has(token))
				return json({ message: '401 Unauthorized' }, 401);
			const project =
				projects.get(id) ??
				(opts.unknownProjects === 'public'
					? { visibility: 'public' as const, members: new Set<string>() }
					: undefined);
			const visible =
				project &&
				(project.visibility === 'public' ||
					(token !== undefined &&
						(project.visibility === 'internal' || project.members.has(token))));
			if (!project || !visible) return json({ message: '404 Project Not Found' }, 404);
			const level = levelOf(id, token);
			return json({
				id,
				visibility: project.visibility,
				path: `project-${id}`,
				namespace: {
					id: 1,
					name: 'Test Group',
					path: 'test-group',
					kind: 'group',
					full_path: 'test-group'
				},
				web_url: webUrlOf(base, id),
				default_branch: branches.get(id)?.name ?? 'main',
				permissions: {
					project_access: level ? { access_level: level } : null,
					group_access: null
				}
			});
		}
		const api = new RegExp(`^${base}/api/v4(/[^?]*)`).exec(url);
		if (api) {
			const path = api[1];
			const auth = new Headers(init?.headers).get('authorization');
			const token = auth?.replace(/^Bearer /, '');
			apiCalls.push({ path, token });
			if (token === undefined || !tokens.has(token))
				return json({ message: '401 Unauthorized' }, 401);
			if (path === '/personal_access_tokens/self') {
				const pat = pats.get(token);
				const user = users.get(token);
				if (!pat || !user) return json({ message: '404 Not Found' }, 404);
				return json({
					id: 1,
					name: 'stub',
					scopes: pat.scopes,
					active: pat.active ?? true,
					revoked: pat.revoked ?? false,
					expires_at: pat.expiresAt === undefined ? '2099-12-31' : pat.expiresAt,
					user_id: user.id
				});
			}
			if (path === '/user') {
				const user = users.get(token);
				if (!user) return json({ message: '404 Not Found' }, 404);
				return json({ name: user.username, bot: false, ...user, state: 'active' });
			}
			const member = /^\/projects\/(\d+)\/members\/all\/(\d+)$/.exec(path);
			if (member) {
				const [projectId, userId] = [Number(member[1]), Number(member[2])];
				if (!levelOf(projectId, token) && !projects.get(projectId)?.members.has(token))
					return json({ message: '404 Project Not Found' }, 404);
				const level = memberLevels.get(`${projectId}:${userId}`);
				if (!level) return json({ message: '404 Not found' }, 404);
				return json({ id: userId, access_level: level, state: 'active' });
			}
			const branch = /^\/projects\/(\d+)\/repository\/branches\/([^/]+)$/.exec(path);
			if (branch) {
				const projectId = Number(branch[1]);
				const rule = branches.get(projectId) ?? { name: 'main', pushLevel: 40 };
				if (decodeURIComponent(branch[2]) !== rule.name)
					return json({ message: '404 Branch Not Found' }, 404);
				const level = levelOf(projectId, token);
				if (!level) return json({ message: '404 Project Not Found' }, 404);
				return json({
					name: rule.name,
					protected: true,
					default: true,
					developers_can_push: rule.pushLevel === 30,
					commit: { id: repos.get(projectId)?.stub.head() ?? '0'.repeat(40) },
					can_push: rule.pushLevel > 0 && level >= rule.pushLevel
				});
			}
		}
		if (url === `${base}/oauth/token`) {
			const body = String(init?.body ?? (input instanceof Request ? await input.text() : ''));
			const form = new URLSearchParams(body);
			if (form.get('grant_type') === 'refresh_token') refreshes++;
			if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
			let refreshToken = refreshTokenValue;
			if (valid !== undefined) {
				if (form.get('refresh_token') !== valid) return json({ error: 'invalid_grant' }, 400);
				refreshToken = valid = `${refreshTokenValue}-${refreshes}`;
			}
			return json({
				access_token: accessToken,
				refresh_token: refreshToken,
				token_type: 'Bearer',
				expires_in: 7200,
				scope: 'openid profile email read_api'
			});
		}
		// anything else is unreachable, as in the other suites
		return new Response('unavailable', { status: 500 });
	});

	return {
		refreshCalls: () => refreshes,
		setProject: (id, p) =>
			void projects.set(id, { visibility: p.visibility, members: new Set(p.members) }),
		acceptToken: (token) => void tokens.add(token),
		rejectToken: (token) => void tokens.delete(token),
		projectCalls: () => [...calls],
		failProjects: (f) => void (fault = f),
		setUser: (token, user) => {
			tokens.add(token);
			users.set(token, user);
		},
		setPat: (token, pat) => void pats.set(token, pat),
		setMember: (projectId, userId, level) => {
			if (level) memberLevels.set(`${projectId}:${userId}`, level);
			else memberLevels.delete(`${projectId}:${userId}`);
		},
		setBranch: (projectId, branch) => void branches.set(projectId, branch),
		apiCalls: () => [...apiCalls],
		repo: (projectId, files, opts) => {
			const repo = createRepo(repoContext, projectId, files, opts);
			repos.set(projectId, repo);
			return repo.stub;
		}
	};
}
