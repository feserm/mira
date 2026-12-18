/** A git repository behind the GitLab stub (`stubGitlab(...).repo(...)`), for the GitLab writer's tests
 *  (docs/write-back-plan.md W7). It answers what the writer uses, the way PLANTdataHUB was measured to
 *  answer on 2026-12-17:
 *
 *  - `GET /projects/:id/repository/files/:path/raw?ref=` with `X-Gitlab-Last-Commit-Id`; with `lfs=true`
 *    a pointer file answers `302` to the object storage on another host (`https://storage.test`), which
 *    records the headers it receives;
 *  - `POST /projects/:id/repository/commits` with `update` actions: a `last_commit_id` that is not the
 *    file's last commit is `400 The file has changed since you started editing it: <path>`, a bot whose
 *    role is below the branch's push level is `403 You are not allowed to push into this branch`;
 *  - the LFS batch API at `<web url>.git/info/lfs/objects/batch` (Basic auth, bot username and token),
 *    an `upload` action back on the GitLab host whose headers include `Transfer-Encoding: chunked`, no
 *    `verify` unless asked for, no actions for an object already stored.
 *
 *  And the ARC's CI (W9), as measured on 2026-12-18 (`etl/ci.ts`): `GET .../repository/commits/:sha` with
 *  `last_pipeline`, `GET .../pipelines?sha=`, `GET .../pipelines/:id` and `.../pipelines/:id/jobs` (the
 *  newest run of each job), `GET .../repository/merge_base?refs[]=&refs[]=`, and the RO-Crate package
 *  `isa_arc_json` `0.0.1`: one file per successful `ARC RO-Crate` run, listed with its sha256 and its
 *  pipeline, and the download by name serves the newest. Nothing runs by itself: a test starts a
 *  pipeline (`runPipeline`) and moves its crate job (`setCrateJob`).
 *
 *  It is a model of those answers, not evidence that GitLab gives them. Everything is in memory. */
import { createHash } from 'node:crypto';

export interface RepoCommit {
	id: string;
	parent: string | null;
	message: string;
	authorName?: string;
	authorEmail?: string;
	/** the files changed by the commit */
	paths: string[];
}

export interface RepoStub {
	head(): string;
	commits(): RepoCommit[];
	/** The file as stored in git at `ref` (default: the head). */
	stored(path: string, ref?: string): Uint8Array | undefined;
	/** The file's content at `ref`, through LFS for a pointer. */
	content(path: string, ref?: string): Uint8Array | undefined;
	isPointer(path: string, ref?: string): boolean;
	/** LFS objects in storage, by oid. */
	lfsObjects(): Map<string, Uint8Array>;
	/** Another client pushes: the files become these bytes (as LFS objects if `lfs`). Returns the commit. */
	pushElsewhere(files: Record<string, string | Uint8Array>, opts?: { lfs?: boolean }): string;
	/** Runs `hook` once, before the next commit request is judged (a hook may register the next one). */
	onCommit(hook: () => void): void;
	/** The next commit request answers this (status, GitLab message) instead of committing. */
	failNextCommit(status: number, message: string): void;
	/** Behave like the plain commits API on an update of an LFS file: store the content in git instead of
	 *  the pointer (what the writer must detect). */
	convertPointerUpdates(on: boolean): void;
	/** Offer the `verify` action in the batch answer. */
	offerVerify(on: boolean): void;
	/** Requests that reached the object storage host, with the credentials they carried. */
	storageRequests(): { url: string; authorization: string | null; privateToken: string | null }[];
	/** Requests to the LFS endpoints (batch, upload, verify): which and with which headers. */
	lfsRequests(): { kind: 'batch' | 'upload' | 'verify'; headers: Record<string, string> }[];
	/** How many commit requests arrived (also the refused ones). */
	commitRequests(): number;

	// --- the CI (W9) ---
	/** Starts a pipeline for `sha` (default: the head) with the jobs `quality_report_generator` and
	 *  `ARC RO-Crate`, the latter in `crate` (default `running`; `success` publishes `crateBody`). */
	runPipeline(sha?: string, opts?: { crate?: string; crateBody?: string }): number;
	/** Moves the pipeline's `ARC RO-Crate` job. `retry`: a new run of the job, as GitLab's retry button.
	 *  `success` publishes `crateBody` (default: a small crate naming the commit) as a package file. */
	setCrateJob(
		pipelineId: number,
		status: string,
		opts?: { crateBody?: string; retry?: boolean }
	): void;
	/** Leaves the `ARC RO-Crate` job out of the next `runPipeline` (a CI without it). */
	withoutCrateJob(on: boolean): void;
	/** How many times the RO-Crate was downloaded. */
	crateDownloads(): number;
}

export const CRATE_JOB_NAME = 'ARC RO-Crate';
const CRATE_PACKAGE_ID = 3768;

export interface RepoContext {
	base: string;
	/** the bot or person a token belongs to; undefined for an unknown token */
	userOf(token: string | undefined): { id: number; username: string } | undefined;
	levelOf(projectId: number, token: string | undefined): number;
	branchOf(projectId: number): { name: string; pushLevel: 0 | 30 | 40 };
}

export const STORAGE = 'https://storage.test';
export const webUrlOf = (base: string, projectId: number) => `${base}/lab/project-${projectId}`;

const POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = (v: string | Uint8Array) => (typeof v === 'string' ? new TextEncoder().encode(v) : v);
const pointerOf = (content: Uint8Array) =>
	new TextEncoder().encode(
		`version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(content)}\nsize ${content.length}\n`
	);
const isPointerBytes = (b: Uint8Array) =>
	Buffer.from(b.subarray(0, POINTER_PREFIX.length)).toString('latin1') === POINTER_PREFIX;
const oidOf = (pointer: Uint8Array) =>
	/^oid sha256:([0-9a-f]{64})$/m.exec(Buffer.from(pointer).toString('utf8'))?.[1];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});

interface Snapshot {
	tree: Map<string, Uint8Array>;
	lastCommit: Map<string, string>;
}

interface Repo {
	stub: RepoStub;
	handle(url: URL, method: string, headers: Headers, body: unknown): Promise<Response | undefined>;
}

export function createRepo(
	ctx: RepoContext,
	projectId: number,
	files: Record<string, string | Uint8Array>,
	opts: { lfs?: string[] } = {}
): Repo {
	const lfs = new Map<string, Uint8Array>();
	const snapshots = new Map<string, Snapshot>();
	const commits: RepoCommit[] = [];
	const storage: ReturnType<RepoStub['storageRequests']> = [];
	const lfsRequests: ReturnType<RepoStub['lfsRequests']> = [];
	let hooks: (() => void)[] = [];
	let failNext: { status: number; message: string } | undefined;
	let convert = false;
	let verify = false;
	let commitCalls = 0;
	const webUrl = webUrlOf(ctx.base, projectId);
	type CiJob = { id: number; name: string; status: string };
	const pipelines = new Map<number, { id: number; sha: string; jobs: CiJob[] }>();
	const crateFiles: {
		id: number;
		sha256: string;
		body: string;
		pipelineId: number;
		sha: string;
	}[] = [];
	let nextPipeline = 43_000 + projectId * 100;
	let nextJob = 106_000 + projectId * 100;
	let nextFile = 115_000 + projectId * 100;
	let noCrateJob = false;
	let downloads = 0;
	const pipelineStatus = (p: { jobs: CiJob[] }) => {
		const newest = [...new Map(p.jobs.map((j) => [j.name, j])).values()];
		if (newest.some((j) => !['success', 'failed', 'canceled', 'skipped'].includes(j.status)))
			return 'running';
		return newest.every((j) => j.status === 'success') ? 'success' : 'failed';
	};
	const pipelineJson = (p: { id: number; sha: string; jobs: CiJob[] }) => ({
		id: p.id,
		sha: p.sha,
		ref: ctx.branchOf(projectId).name,
		status: pipelineStatus(p),
		source: 'push',
		web_url: `${webUrl}/-/pipelines/${p.id}`
	});
	const ancestors = (sha: string) => {
		const seen: string[] = [];
		for (let c = commits.find((x) => x.id === sha); c; c = commits.find((x) => x.id === c!.parent))
			seen.push(c.id);
		return seen;
	};
	const publish = (pipelineId: number, body: string) => {
		const p = pipelines.get(pipelineId)!;
		crateFiles.push({
			id: nextFile++,
			sha256: sha256(bytes(body)),
			body,
			pipelineId,
			sha: p.sha
		});
	};

	const head = () => commits[commits.length - 1].id;
	const commit = (
		changes: Map<string, Uint8Array>,
		message: string,
		author?: { name?: string; email?: string }
	) => {
		const parent = commits.length ? head() : null;
		const previous = parent ? snapshots.get(parent)! : { tree: new Map(), lastCommit: new Map() };
		const id = createHash('sha1').update(`${projectId}:${commits.length}:${message}`).digest('hex');
		const tree = new Map(previous.tree);
		const lastCommit = new Map(previous.lastCommit);
		for (const [path, content] of changes) {
			tree.set(path, content);
			lastCommit.set(path, id);
		}
		snapshots.set(id, { tree, lastCommit });
		commits.push({
			id,
			parent,
			message,
			authorName: author?.name,
			authorEmail: author?.email,
			paths: [...changes.keys()]
		});
		return id;
	};
	const asStored = (content: Uint8Array, inLfs: boolean) => {
		if (!inLfs) return content;
		lfs.set(sha256(content), content);
		return pointerOf(content);
	};
	commit(
		new Map(
			Object.entries(files).map(([path, v]) => [
				path,
				asStored(bytes(v), !!opts.lfs?.includes(path))
			])
		),
		'initial commit'
	);

	const snapshotAt = (ref: string | null | undefined) => {
		const id = !ref || ref === ctx.branchOf(projectId).name ? head() : ref;
		return snapshots.get(id);
	};
	const resolve = (stored: Uint8Array | undefined) => {
		if (!stored || !isPointerBytes(stored)) return stored;
		const oid = oidOf(stored);
		return oid ? lfs.get(oid) : undefined;
	};
	const basicUser = (headers: Headers) => {
		const auth = headers.get('authorization');
		if (!auth?.startsWith('Basic ')) return undefined;
		const [username, ...rest] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
		const token = rest.join(':');
		const user = ctx.userOf(token);
		return user && user.username === username ? { user, token } : undefined;
	};

	const stub: RepoStub = {
		head,
		commits: () => commits.map((c) => ({ ...c })),
		stored: (path, ref) => snapshotAt(ref)?.tree.get(path),
		content: (path, ref) => resolve(snapshotAt(ref)?.tree.get(path)),
		isPointer: (path, ref) => {
			const stored = snapshotAt(ref)?.tree.get(path);
			return !!stored && isPointerBytes(stored);
		},
		lfsObjects: () => new Map(lfs),
		pushElsewhere: (changed, o) =>
			commit(
				new Map(Object.entries(changed).map(([p, v]) => [p, asStored(bytes(v), !!o?.lfs)])),
				'a push from elsewhere'
			),
		onCommit: (hook) => void hooks.push(hook),
		failNextCommit: (status, message) => void (failNext = { status, message }),
		convertPointerUpdates: (on) => void (convert = on),
		offerVerify: (on) => void (verify = on),
		storageRequests: () => [...storage],
		lfsRequests: () => [...lfsRequests],
		commitRequests: () => commitCalls,
		runPipeline: (sha, o) => {
			const id = nextPipeline++;
			const p = { id, sha: sha ?? head(), jobs: [] as CiJob[] };
			pipelines.set(id, p);
			p.jobs.push({ id: nextJob++, name: 'quality_report_generator', status: 'success' });
			if (!noCrateJob) {
				p.jobs.push({ id: nextJob++, name: CRATE_JOB_NAME, status: o?.crate ?? 'running' });
				if (o?.crate === 'success') publish(id, o.crateBody ?? `{"commit":"${p.sha}"}`);
			}
			return id;
		},
		setCrateJob: (pipelineId, status, o) => {
			const p = pipelines.get(pipelineId);
			if (!p) throw new Error(`no pipeline ${pipelineId}`);
			const runs = p.jobs.filter((j) => j.name === CRATE_JOB_NAME);
			if (o?.retry || !runs.length) p.jobs.push({ id: nextJob++, name: CRATE_JOB_NAME, status });
			else runs[runs.length - 1].status = status;
			if (status === 'success') publish(pipelineId, o?.crateBody ?? `{"commit":"${p.sha}"}`);
		},
		withoutCrateJob: (on) => void (noCrateJob = on),
		crateDownloads: () => downloads
	};

	async function handle(
		url: URL,
		method: string,
		headers: Headers,
		body: unknown
	): Promise<Response | undefined> {
		const api = `/api/v4/projects/${projectId}/repository`;
		const token = headers.get('authorization')?.replace(/^Bearer /, '');

		// the object storage: pre-signed URLs, no credentials needed
		if (url.origin === STORAGE) {
			storage.push({
				url: url.toString(),
				authorization: headers.get('authorization'),
				privateToken: headers.get('private-token')
			});
			const object = lfs.get(url.pathname.split('/').pop() ?? '');
			return object
				? new Response(new Uint8Array(object))
				: new Response('NoSuchKey', { status: 404 });
		}
		if (url.origin !== ctx.base) return undefined;

		const raw = new RegExp(`^${api}/files/([^/]+)/raw$`).exec(url.pathname);
		if (raw && method === 'GET') {
			if (!ctx.userOf(token)) return json({ message: '401 Unauthorized' }, 401);
			if (!ctx.levelOf(projectId, token)) return json({ message: '404 Project Not Found' }, 404);
			const path = decodeURIComponent(raw[1]);
			const snapshot = snapshotAt(url.searchParams.get('ref'));
			const stored = snapshot?.tree.get(path);
			if (!snapshot || !stored) return json({ message: '404 File Not Found' }, 404);
			if (url.searchParams.get('lfs') === 'true' && isPointerBytes(stored)) {
				const oid = oidOf(stored);
				if (oid && lfs.has(oid))
					return new Response(null, {
						status: 302,
						headers: { location: `${STORAGE}/arcgit-lfs/${oid}?X-Amz-Signature=stub` }
					});
			}
			return new Response(new Uint8Array(stored), {
				headers: {
					'content-type': 'text/plain; charset=utf-8',
					'x-gitlab-last-commit-id': snapshot.lastCommit.get(path)!,
					'x-gitlab-file-path': path
				}
			});
		}

		// --- the CI and the RO-Crate package (W9) ---
		const projectApi = `/api/v4/projects/${projectId}`;
		if (method === 'GET' && url.pathname.startsWith(`${projectApi}/`)) {
			const sub = url.pathname.slice(projectApi.length);
			const ci =
				/^\/repository\/commits\/[0-9a-f]+$|^\/repository\/merge_base$|^\/pipelines(\/\d+(\/jobs)?)?$|^\/packages(\/\d+\/package_files|\/generic\/.*)?$/.test(
					sub
				);
			if (ci) {
				if (!ctx.userOf(token)) return json({ message: '401 Unauthorized' }, 401);
				if (!ctx.levelOf(projectId, token)) return json({ message: '404 Project Not Found' }, 404);
			}
			const commitMatch = /^\/repository\/commits\/([0-9a-f]+)$/.exec(sub);
			if (commitMatch) {
				const c = commits.find((x) => x.id === commitMatch[1]);
				if (!c) return json({ message: '404 Commit Not Found' }, 404);
				const last = [...pipelines.values()]
					.filter((p) => p.sha === c.id)
					.sort((a, b) => b.id - a.id)[0];
				return json({
					id: c.id,
					parent_ids: c.parent ? [c.parent] : [],
					last_pipeline: last ? pipelineJson(last) : null
				});
			}
			if (sub === '/repository/merge_base') {
				const [a, b] = url.searchParams.getAll('refs[]');
				if (!commits.some((c) => c.id === a) || !commits.some((c) => c.id === b))
					return json({ message: '404 Not Found' }, 404);
				const inB = new Set(ancestors(b));
				const base = ancestors(a).find((id) => inB.has(id));
				return base ? json({ id: base }) : json({ message: '404 Not Found' }, 404);
			}
			if (sub === '/pipelines') {
				const sha = url.searchParams.get('sha');
				return json(
					[...pipelines.values()]
						.filter((p) => !sha || p.sha === sha)
						.sort((a, b) => b.id - a.id)
						.map(pipelineJson)
				);
			}
			const pipelineMatch = /^\/pipelines\/(\d+)(\/jobs)?$/.exec(sub);
			if (pipelineMatch) {
				const p = pipelines.get(Number(pipelineMatch[1]));
				if (!p) return json({ message: '404 Not found' }, 404);
				if (!pipelineMatch[2]) return json(pipelineJson(p));
				// without include_retried, GitLab lists the newest run of each job
				const newest = [...new Map(p.jobs.map((j) => [j.name, j])).values()];
				return json(
					newest
						.sort((a, b) => b.id - a.id)
						.map((j) => ({ ...j, web_url: `${webUrl}/-/jobs/${j.id}`, pipeline: { id: p.id } }))
				);
			}
			if (sub === '/packages') {
				if (!crateFiles.length) return json([]);
				return json([
					{ id: CRATE_PACKAGE_ID, name: 'isa_arc_json', version: '0.0.1', package_type: 'generic' }
				]);
			}
			if (sub === `/packages/${CRATE_PACKAGE_ID}/package_files`) {
				const desc = url.searchParams.get('sort') === 'desc';
				const files = [...crateFiles].sort((a, b) => (desc ? b.id - a.id : a.id - b.id));
				return json(
					files.map((f) => ({
						id: f.id,
						package_id: CRATE_PACKAGE_ID,
						file_name: 'arc-ro-crate-metadata.json',
						size: f.body.length,
						file_md5: null,
						file_sha1: null,
						file_sha256: f.sha256,
						pipelines: [pipelineJson(pipelines.get(f.pipelineId)!)]
					}))
				);
			}
			if (sub === '/packages/generic/isa_arc_json/0.0.1/arc-ro-crate-metadata.json') {
				const newest = crateFiles[crateFiles.length - 1];
				if (!newest) return json({ message: '404 Package Not Found' }, 404);
				downloads++;
				return new Response(newest.body, {
					headers: { 'content-type': 'application/octet-stream' }
				});
			}
		}

		if (url.pathname === `${api}/commits` && method === 'POST') {
			commitCalls++;
			const user = ctx.userOf(token);
			if (!user) return json({ message: '401 Unauthorized' }, 401);
			const level = ctx.levelOf(projectId, token);
			if (!level) return json({ message: '404 Project Not Found' }, 404);
			const due = hooks;
			hooks = [];
			for (const hook of due) hook();
			if (failNext) {
				const { status, message } = failNext;
				failNext = undefined;
				return json({ message }, status);
			}
			const request = JSON.parse(String(body)) as {
				branch: string;
				commit_message: string;
				author_name?: string;
				author_email?: string;
				actions: {
					action: string;
					file_path: string;
					content: string;
					encoding?: string;
					last_commit_id?: string;
				}[];
			};
			const branch = ctx.branchOf(projectId);
			if (request.branch !== branch.name)
				return json({ message: 'You can only create or edit files when you are on a branch' }, 400);
			if (!(branch.pushLevel > 0 && level >= branch.pushLevel))
				return json({ message: 'You are not allowed to push into this branch' }, 403);
			const current = snapshots.get(head())!;
			const changes = new Map<string, Uint8Array>();
			for (const a of request.actions) {
				if (a.action !== 'update') return json({ message: `unsupported action ${a.action}` }, 400);
				if (!current.tree.has(a.file_path))
					return json({ message: "A file with this name doesn't exist" }, 400);
				if (a.last_commit_id && a.last_commit_id !== current.lastCommit.get(a.file_path))
					return json(
						{
							message: `The file has changed since you started editing it: ${a.file_path}`
						},
						400
					);
				let content: Uint8Array =
					a.encoding === 'base64'
						? new Uint8Array(Buffer.from(a.content, 'base64'))
						: new TextEncoder().encode(a.content);
				if (convert && isPointerBytes(content)) content = resolve(content) ?? content;
				changes.set(a.file_path, content);
			}
			const id = commit(changes, request.commit_message, {
				name: request.author_name,
				email: request.author_email
			});
			return json(
				{ id, short_id: id.slice(0, 8), message: request.commit_message, last_pipeline: null },
				201
			);
		}

		const project = webUrl.slice(ctx.base.length);
		if (url.pathname.startsWith(`${project}.git/`)) {
			const kind = url.pathname.endsWith('/info/lfs/objects/batch')
				? 'batch'
				: url.pathname.includes('/gitlab-lfs/objects/verify')
					? 'verify'
					: url.pathname.includes('/gitlab-lfs/objects/')
						? 'upload'
						: undefined;
			if (!kind) return undefined;
			lfsRequests.push({ kind, headers: Object.fromEntries(headers.entries()) });
			const who = basicUser(headers);
			if (!who) return json({ message: 'Access forbidden. Check your access level.' }, 401);
			if (ctx.levelOf(projectId, who.token) < 30)
				return json({ message: 'Access forbidden. Check your access level.' }, 403);

			if (kind === 'batch' && method === 'POST') {
				const request = JSON.parse(String(body)) as {
					operation: string;
					objects: { oid: string; size: number }[];
				};
				const auth = headers.get('authorization')!;
				return json(
					{
						objects: request.objects.map(({ oid, size }) => ({
							oid,
							size,
							authenticated: true,
							actions: lfs.has(oid)
								? {}
								: {
										upload: {
											href: `${webUrl}.git/gitlab-lfs/objects/${oid}/${size}`,
											header: {
												Authorization: auth,
												'Content-Type': 'application/octet-stream',
												'Transfer-Encoding': 'chunked'
											}
										},
										...(verify
											? {
													verify: {
														href: `${webUrl}.git/gitlab-lfs/objects/verify`,
														header: { Authorization: auth }
													}
												}
											: {})
									}
						}))
					},
					200,
					{ 'content-type': 'application/vnd.git-lfs+json; charset=utf-8' }
				);
			}
			if (kind === 'upload' && method === 'PUT') {
				const [oid, size] = url.pathname.split('/').slice(-2);
				const content = new Uint8Array(
					body instanceof Uint8Array ? body : Buffer.from(String(body ?? ''))
				);
				if (sha256(content) !== oid || content.length !== Number(size))
					return json({ message: 'the object does not match its oid' }, 422);
				lfs.set(oid, content);
				return new Response(null, { status: 200 });
			}
			if (kind === 'verify' && method === 'POST') {
				const { oid } = JSON.parse(String(body)) as { oid: string };
				return lfs.has(oid) ? json({}) : json({ message: 'Not found' }, 404);
			}
		}
		return undefined;
	}

	return { stub, handle };
}
