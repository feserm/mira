/**
 * The GitLab writer of `POST /observations` (docs/write-back-plan.md W7, ADR 0007 sections 1, 2, 6 and
 * 7): one accepted batch becomes exactly one commit on the ARC's default branch, or none. Nothing else:
 * no HTTP route, no response shape, no re-import (W8 and W9).
 *
 * Under the ARC's write lock (`lockArcWrite`, across pods; and one write per ARC at a time in this
 * process, so waiting writes do not each hold a database connection) it
 *   1. reads the default branch's head, then every assay workbook (in investigation order, from the
 *      stored RO-Crate) and every data file the datamap and the current workbooks name, **at that
 *      commit**, each with its own `last_commit_id` (`X-Gitlab-Last-Commit-Id` of the same read);
 *   2. runs the planner on them, so the idempotency check is against git, not the database, and stops
 *      when there is nothing to do;
 *   3. for a file stored as a Git LFS pointer, uploads the new content through the LFS batch API and
 *      commits the **pointer text**; any other file is committed as its new bytes;
 *   4. commits everything in one `POST /repository/commits` with `last_commit_id` on every update. A
 *      stale one (`400 The file has changed since you started editing it`) is retried once from a fresh
 *      read, then `WriteConflict`;
 *   5. reads every LFS file it wrote back as stored and confirms it is still the pointer it sent. If not,
 *      the file is recorded in `ro_crate_staging.write_blocked_files` (the ARC page shows it) and later
 *      batches that would write to it are refused, until the file is an LFS pointer again.
 *
 * Measured on PLANTdataHUB (GitLab 19.6.1-ee) on 2026-12-17, with a scratch ARC's project service
 * account (one commit):
 *   - The LFS batch endpoint is `<project web url>.git/info/lfs/objects/batch`, Basic auth with the
 *     bot's username and token; the scope `api` suffices. The `upload` action points back at the GitLab
 *     host (`.../gitlab-lfs/objects/<oid>/<size>`), so the web pod needs no egress beyond PLANTdataHUB
 *     for the upload. Its headers carry `Transfer-Encoding: chunked`, which Node's fetch refuses: it is
 *     dropped. `verify` is not offered (handled anyway). An object already present gets no actions.
 *   - Committing the pointer text with an `update` action keeps the file a pointer.
 *   - Reading a pointer with `lfs=true` answers `302` to the object storage
 *     (`s3.bwsfs.uni-freiburg.de`, a pre-signed URL). The redirect is followed here by hand, and the
 *     token goes only to the GitLab origin. (Node's fetch would drop `Authorization` on a cross-origin
 *     redirect too, but not `PRIVATE-TOKEN`; this module never sends that header.)
 *
 * Errors: `BatchRejected` (nothing may be written: from the planner, or a file the writer stopped
 * writing to), `WriteRefused` (PLANTdataHUB refuses the service account: a 403 for the client, with the
 * fix), `WriteConflict` (stale twice, or the ARC's lock not free in time: 409 or 503), `GitlabUnavailable`
 * (no usable answer; also when the commit request itself gets none, in which case the commit may or may
 * not exist: a retry by the client is safe because the planner finds the rows already there).
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { roCrateStaging, type WriteBlockedFile } from '$lib/server/db/schema';
import { config } from '$lib/server/env';
import { readDataFiles } from '$lib/server/etl/datamap';
import { LFS_POINTER, MAX_DATA_FILE_BYTES, readCapped } from '$lib/server/etl/extract';
import type { StagedDataFile } from '$lib/server/etl/observations';
import { lockArcWrite } from '$lib/server/etl/queue';
import { fetchWithTimeout } from '$lib/server/fetch-timeout';
import { errorMessage, logger } from '$lib/server/log';
import { plantdatahubLimits } from '$lib/server/plantdatahub';
import { version as miraVersion } from '../../../../package.json';
import { readAssayWorkbook } from './assay-workbook';
import type { WriteCredential } from './credential';
import { GitlabUnavailable } from './gitlab-checks';
import {
	BatchRejected,
	planBatch,
	withCurrentProcesses,
	type ArcUnit,
	type AssayFile,
	type PlanResult,
	type PostedObservation
} from './plan';

/** How long a write waits for another write to the same ARC (on another pod) to finish. */
export const WRITE_LOCK_WAIT_MS = 60_000;
/** The author of every write-back commit, whichever service account makes it (ADR 0007 section 8). */
export const COMMIT_AUTHOR = 'MIRA[bot]';
/** Postgres SQLSTATE `lock_not_available`. */
const LOCK_NOT_AVAILABLE = '55P03';
const STALE = /has changed since you started editing it/i;
const LFS_JSON = 'application/vnd.git-lfs+json';

/** PLANTdataHUB refuses the service account (token rejected, not allowed to push or to upload). */
export class WriteRefused extends Error {
	constructor(
		message: string,
		readonly fix: string
	) {
		super(message);
		this.name = 'WriteRefused';
	}
}

/** The batch could not be committed because the ARC changed under it twice (`stale`), or another
 *  write to the ARC did not finish in time (`busy`). Nothing was committed; the client may retry. */
export class WriteConflict extends Error {
	constructor(
		readonly reason: 'stale' | 'busy',
		message: string
	) {
		super(message);
		this.name = 'WriteConflict';
	}
}

export interface CommitBatchInput {
	arcId: number;
	/** From `checkWriteReadiness`, which W8 runs first. */
	credential: WriteCredential;
	/** The ARC's RO-Crate as last imported (`ro_crate_staging.raw_ro_crate`): datamap and assay order. */
	rawRoCrate: unknown;
	units: ArcUnit[];
	observations: PostedObservation[];
	/** For the commit's `Uploaded-By` trailers: the owner of the MIRA token that posted, and the
	 *  `uploadedBy` values the client sent (GridScore's), if any. */
	uploadedBy: { tokenOwner: string; client?: string[] };
}

type WritePlan = Extract<PlanResult, { kind: 'write' }>;

export type CommitBatchResult =
	| {
			kind: 'nothing-to-do';
			plan: Extract<PlanResult, { kind: 'nothing-to-do' }>;
			/** the head the plan was checked against */
			head: string;
	  }
	| {
			kind: 'committed';
			plan: WritePlan;
			commit: string;
			/** the head the plan was made on (the commit's parent, unless someone pushed meanwhile) */
			head: string;
			/** 2 when the first commit was stale and the batch was planned again */
			attempts: number;
			/** the data files written as Git LFS objects */
			lfsFiles: string[];
			/** LFS files found stored outside LFS after the commit: no longer written to */
			blocked: WriteBlockedFile[];
			/** LFS files whose check after the commit could not be made (PLANTdataHUB did not answer) */
			unchecked: string[];
	  };

/* --- talking to PLANTdataHUB ------------------------------------------------------------------ */

type Json = Record<string, unknown>;

const issuer = () => new URL(config.oidc.issuerUrl);
const apiUrl = (path: string) => `${config.oidc.issuerUrl}/api/v4${path}`;
const bearer = (credential: WriteCredential) => ({
	Authorization: `Bearer ${credential.secret.reveal()}`
});

const NEW_TOKEN_FIX =
	"Create a new access token for the project's service account on PLANTdataHUB and store it on the ARC's page in MIRA.";

/** Every request here: bounded in time, redirects never followed implicitly. */
async function call(url: string | URL, init: RequestInit, what: string): Promise<Response> {
	try {
		return await fetchWithTimeout(url, { redirect: 'manual', ...init }, plantdatahubLimits);
	} catch (e) {
		logger.warn(`write: ${what}: ${errorMessage(e)}`);
		throw new GitlabUnavailable(`${what}: no answer`);
	}
}

/** Throws `GitlabUnavailable` for any answer but a 2xx. */
async function failUnlessOk(res: Response, what: string): Promise<void> {
	if (res.ok) return;
	await res.body?.cancel();
	throw new GitlabUnavailable(`${what}: status ${res.status}`);
}

async function readJson(res: Response, what: string): Promise<Json> {
	try {
		const body: unknown = await res.json();
		if (body && typeof body === 'object' && !Array.isArray(body)) return body as Json;
	} catch {
		// fall through
	}
	throw new GitlabUnavailable(`${what}: an answer that could not be read`);
}

async function gitlabMessage(res: Response): Promise<string> {
	try {
		const body = (await res.json()) as Json;
		const message = body.message ?? body.error;
		return typeof message === 'string' ? message : JSON.stringify(message);
	} catch {
		return `status ${res.status}`;
	}
}

/** 401 and 403 from GitLab's API with the service account: the credential no longer works here. */
async function refusedOr(res: Response, what: string): Promise<never> {
	if (res.status === 401) {
		await res.body?.cancel();
		throw new WriteRefused(
			`PLANTdataHUB no longer accepts the write credential (${what}).`,
			NEW_TOKEN_FIX
		);
	}
	if (res.status === 403 || res.status === 404) {
		await res.body?.cancel();
		throw new WriteRefused(
			`The service account may no longer read this ARC (${what}: ${res.status}).`,
			"Check that the project's service account is still a member of the ARC (Developer or Maintainer)."
		);
	}
	await failUnlessOk(res, what);
	throw new GitlabUnavailable(`${what}: status ${res.status}`);
}

interface Project {
	defaultBranch: string;
	/** The project's web URL, on the GitLab origin (checked): the LFS endpoint hangs off it. */
	webUrl: string;
}

async function getProject(arcId: number, credential: WriteCredential): Promise<Project> {
	const what = 'reading the project';
	const res = await call(apiUrl(`/projects/${arcId}`), { headers: bearer(credential) }, what);
	if (res.status !== 200) return refusedOr(res, what);
	const body = await readJson(res, what);
	const { default_branch: defaultBranch, web_url: webUrl } = body;
	if (typeof defaultBranch !== 'string' || !defaultBranch)
		throw new BatchRejected('This ARC has no default branch to write to.');
	if (typeof webUrl !== 'string' || new URL(webUrl).origin !== issuer().origin)
		throw new GitlabUnavailable(`${what}: a web URL outside PLANTdataHUB`);
	return { defaultBranch, webUrl: webUrl.replace(/\/+$/, '') };
}

async function getHead(
	arcId: number,
	branch: string,
	credential: WriteCredential
): Promise<string> {
	const what = 'reading the default branch';
	const res = await call(
		apiUrl(`/projects/${arcId}/repository/branches/${encodeURIComponent(branch)}`),
		{ headers: bearer(credential) },
		what
	);
	if (res.status !== 200) return refusedOr(res, what);
	const commit = (await readJson(res, what)).commit as Json | undefined;
	if (typeof commit?.id !== 'string') throw new GitlabUnavailable(`${what}: no head commit`);
	return commit.id;
}

/* --- reading files at a commit ---------------------------------------------------------------- */

interface LfsPointer {
	oid: string;
	size: number;
}

/** The pointer text Git LFS writes, byte for byte (spec v1). */
export const lfsPointerText = ({ oid, size }: LfsPointer) =>
	`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;

const startsWithPointer = (bytes: Uint8Array) =>
	Buffer.from(bytes.subarray(0, LFS_POINTER.length)).toString('latin1') === LFS_POINTER;

/** The pointer in a file as stored, `undefined` for a file that is not one, `'unreadable'` for a file
 *  that starts like one but says no oid or size. */
export function parseLfsPointer(stored: Uint8Array): LfsPointer | 'unreadable' | undefined {
	if (!startsWithPointer(stored)) return undefined;
	const text = Buffer.from(stored).toString('utf8');
	const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1];
	const size = /^size (\d+)$/m.exec(text)?.[1];
	return oid && size ? { oid, size: Number(size) } : 'unreadable';
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A file of the repository at one commit: as stored in git, and its content (through LFS if a pointer). */
interface GitFile {
	path: string;
	/** the last commit that changed the file, up to the commit read: the commit's `last_commit_id` */
	lastCommitId: string;
	lfs?: LfsPointer;
	/** the file's content, or null with `error` (what the planner gets as a `StagedDataFile`) */
	content: Uint8Array | null;
	error: string | null;
}

const rawUrl = (arcId: number, path: string, ref: string, lfs: boolean) => {
	const params = new URLSearchParams({ ref, ...(lfs ? { lfs: 'true' } : {}) });
	return apiUrl(`/projects/${arcId}/repository/files/${encodeURIComponent(path)}/raw?${params}`);
};

/** The file as stored at `ref`, without LFS: undefined when it does not exist there. */
async function readStored(
	arcId: number,
	path: string,
	ref: string,
	credential: WriteCredential
): Promise<{ stored: Uint8Array | undefined; lastCommitId: string } | undefined> {
	const what = `reading ${path}`;
	const res = await call(rawUrl(arcId, path, ref, false), { headers: bearer(credential) }, what);
	if (res.status === 404) {
		await res.body?.cancel();
		return undefined;
	}
	if (res.status !== 200) return refusedOr(res, what);
	const lastCommitId = res.headers.get('x-gitlab-last-commit-id');
	if (!lastCommitId) {
		await res.body?.cancel();
		throw new GitlabUnavailable(`${what}: no X-Gitlab-Last-Commit-Id`);
	}
	return { stored: await readCapped(res, MAX_DATA_FILE_BYTES), lastCommitId };
}

/**
 * The content of an LFS object, through GitLab's `lfs=true` read. GitLab answers with a redirect to
 * the object storage; it is followed here, and the token is sent to the GitLab origin only, never to
 * another host. Returns the bytes, or an error for the planner.
 */
async function readLfsObject(
	arcId: number,
	path: string,
	ref: string,
	pointer: LfsPointer,
	credential: WriteCredential
): Promise<{ content: Uint8Array } | { error: string }> {
	if (pointer.size > MAX_DATA_FILE_BYTES)
		return { error: `larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB; not written to` };
	const what = `reading ${path} from Git LFS`;
	let url = new URL(rawUrl(arcId, path, ref, true));
	let res = await call(url, { headers: bearer(credential) }, what);
	for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
		const location = res.headers.get('location');
		await res.body?.cancel();
		if (!location || hops === 3)
			throw new GitlabUnavailable(`${what}: a redirect that leads nowhere`);
		url = new URL(location, url);
		const gitlab = url.origin === issuer().origin;
		if (!gitlab && url.protocol !== 'https:')
			throw new GitlabUnavailable(`${what}: a redirect to a plain-HTTP storage host`);
		res = await call(url, { headers: gitlab ? bearer(credential) : {} }, what);
	}
	if (res.status === 404) {
		await res.body?.cancel();
		return { error: 'the Git LFS object of this file is missing on PLANTdataHUB' };
	}
	if (res.status !== 200) {
		if (url.origin === issuer().origin) return refusedOr(res, what);
		await res.body?.cancel();
		throw new GitlabUnavailable(`${what}: the storage answered ${res.status}`);
	}
	const content = await readCapped(res, MAX_DATA_FILE_BYTES);
	if (!content)
		return { error: `larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB; not written to` };
	if (startsWithPointer(content))
		return { error: 'PLANTdataHUB returned the Git LFS pointer instead of the file' };
	if (content.length !== pointer.size || sha256(content) !== pointer.oid)
		return { error: 'the Git LFS object does not match its pointer' };
	return { content };
}

async function readFile(
	arcId: number,
	path: string,
	ref: string,
	credential: WriteCredential
): Promise<GitFile | undefined> {
	const read = await readStored(arcId, path, ref, credential);
	if (!read) return undefined;
	const { stored, lastCommitId } = read;
	const base = { path, lastCommitId };
	if (!stored)
		return {
			...base,
			content: null,
			error: `larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB; not written to`
		};
	const pointer = parseLfsPointer(stored);
	if (pointer === undefined) return { ...base, content: stored, error: null };
	if (pointer === 'unreadable')
		return { ...base, content: null, error: 'an unreadable Git LFS pointer' };
	const object = await readLfsObject(arcId, path, ref, pointer, credential);
	return 'content' in object
		? { ...base, lfs: pointer, content: object.content, error: null }
		: { ...base, lfs: pointer, content: null, error: object.error };
}

/* --- what to read ----------------------------------------------------------------------------- */

type Node = Record<string, unknown>;
const listOf = (value: unknown) => (value === undefined ? [] : [value].flat());
const idOf = (value: unknown) =>
	typeof value === 'string' ? value : ((value as Node | null)?.['@id'] as string | undefined);

/**
 * The assay workbooks of the ARC, in investigation order: the assays the RO-Crate's investigation (its
 * root dataset) lists in `hasPart`, in that order, then any other assay dataset in the graph. An assay
 * added since the last import is not in the crate, and its datamap is not either, so it cannot take
 * rows anyway.
 */
export function assayWorkbookPaths(rawRoCrate: unknown): string[] {
	const graph = ((rawRoCrate as Node | null)?.['@graph'] ?? []) as Node[];
	if (!Array.isArray(graph)) return [];
	const isAssay = (node: Node | undefined) => listOf(node?.additionalType).includes('Assay');
	const byId = new Map(graph.map((node) => [idOf(node), node]));
	const root =
		graph.find((node) => listOf(node.additionalType).includes('Investigation')) ?? byId.get('./');
	const ordered = listOf(root?.hasPart)
		.map(idOf)
		.filter((id): id is string => !!id && isAssay(byId.get(id)));
	for (const node of graph) {
		const id = idOf(node);
		if (id && isAssay(node) && !ordered.includes(id)) ordered.push(id);
	}
	return [...new Set(ordered)].map(
		(id) => `${id.replace(/^\.\//, '').replace(/\/+$/, '')}/isa.assay.xlsx`
	);
}

interface Snapshot {
	head: string;
	files: Map<string, GitFile>;
	assays: AssayFile[];
	dataFiles: StagedDataFile[];
}

/** Every workbook and data file the planner needs, as at `head`. */
async function readSnapshot(
	arcId: number,
	head: string,
	rawRoCrate: unknown,
	credential: WriteCredential
): Promise<Snapshot> {
	const files = new Map<string, GitFile>();
	const assays: AssayFile[] = [];
	for (const path of assayWorkbookPaths(rawRoCrate)) {
		const file = await readFile(arcId, path, head, credential);
		if (!file) continue; // the assay is gone from git; its data files will be missing too
		if (!file.content) throw new BatchRejected(`${path} cannot be read: ${file.error}`);
		files.set(path, file);
		assays.push({ path, content: file.content });
	}

	// The data files of the datamap, linked to samples by the workbooks as they are now (the planner
	// rebuilds the same view). A workbook ARCtrl cannot read is left to the planner to reject.
	const parsed = [];
	for (const assay of assays) {
		try {
			parsed.push(await readAssayWorkbook(assay.content));
		} catch {
			// planBatch throws BatchRejected for it
		}
	}
	const dataFiles: StagedDataFile[] = [];
	for (const { path } of readDataFiles(withCurrentProcesses(rawRoCrate, parsed))) {
		const file = await readFile(arcId, path, head, credential);
		if (file) files.set(path, file);
		dataFiles.push({
			path,
			content: file?.content ?? null,
			error: file ? file.error : `not found on the default branch`
		});
	}
	return { head, files, assays, dataFiles };
}

/* --- writing ---------------------------------------------------------------------------------- */

const withoutHeaders = (headers: unknown, drop: (name: string) => boolean) =>
	Object.fromEntries(
		Object.entries((headers ?? {}) as Record<string, string>).filter(
			([name]) => !drop(name.toLowerCase())
		)
	);

/**
 * Puts `content` into the ARC's Git LFS storage (if it is not there already) and returns its pointer.
 * Basic auth with the bot's username and token, on the GitLab origin only. The action's headers are
 * sent as given, without `Transfer-Encoding` (Node's fetch refuses it; the body has a known length) and,
 * should an action ever point at another host, without `Authorization`.
 */
async function uploadLfsObject(
	project: Project,
	content: Uint8Array,
	credential: WriteCredential
): Promise<LfsPointer> {
	const pointer = { oid: sha256(content), size: content.length };
	const what = 'the Git LFS upload';
	const basic = `Basic ${Buffer.from(`${credential.botUsername}:${credential.secret.reveal()}`).toString('base64')}`;
	const res = await call(
		`${project.webUrl}.git/info/lfs/objects/batch`,
		{
			method: 'POST',
			headers: { Authorization: basic, Accept: LFS_JSON, 'Content-Type': LFS_JSON },
			body: JSON.stringify({
				operation: 'upload',
				transfers: ['basic'],
				ref: { name: `refs/heads/${project.defaultBranch}` },
				objects: [pointer]
			})
		},
		what
	);
	if (res.status === 401 || res.status === 403) {
		const message = await gitlabMessage(res);
		throw new WriteRefused(
			`PLANTdataHUB refused ${what} (${res.status}: ${message}).`,
			"Check that the project's service account may push to the ARC (Developer or Maintainer) and that its token is valid."
		);
	}
	if (res.status !== 200) {
		if (res.status === 429 || res.status >= 500) await failUnlessOk(res, what);
		throw new Error(`PLANTdataHUB refused ${what} (${res.status}: ${await gitlabMessage(res)})`);
	}
	const body = await readJson(res, what);
	const object = (Array.isArray(body.objects) ? (body.objects as Json[]) : []).find(
		(o) => o.oid === pointer.oid
	);
	if (!object) throw new GitlabUnavailable(`${what}: the object is missing from the answer`);
	if (object.error) {
		const error = object.error as Json;
		throw new Error(`Git LFS refused the object (${error.code}: ${error.message})`);
	}
	const actions = (object.actions ?? {}) as Record<string, { href?: string; header?: unknown }>;

	const send = async (
		action: { href?: string; header?: unknown },
		init: RequestInit,
		step: string
	) => {
		if (typeof action.href !== 'string') throw new GitlabUnavailable(`${what}: no ${step} URL`);
		const url = new URL(action.href);
		const gitlab = url.origin === issuer().origin;
		if (!gitlab && url.protocol !== 'https:')
			throw new GitlabUnavailable(`${what}: a plain-HTTP ${step} URL`);
		const headers = withoutHeaders(
			action.header,
			(name) => name === 'transfer-encoding' || (!gitlab && name === 'authorization')
		);
		const answer = await call(
			url,
			{ ...init, headers: { ...init.headers, ...headers } },
			`${what} (${step})`
		);
		if (answer.ok) {
			await answer.body?.cancel();
			return;
		}
		if (
			answer.status === 429 ||
			answer.status >= 500 ||
			(answer.status >= 300 && answer.status < 400)
		)
			await failUnlessOk(answer, `${what} (${step})`);
		throw new Error(`${what} (${step}) answered ${answer.status}: ${await gitlabMessage(answer)}`);
	};
	if (actions.upload)
		await send(actions.upload, { method: 'PUT', body: new Uint8Array(content) }, 'upload');
	if (actions.verify)
		await send(
			actions.verify,
			{
				method: 'POST',
				headers: { Accept: LFS_JSON, 'Content-Type': LFS_JSON },
				body: JSON.stringify(pointer)
			},
			'verify'
		);
	return pointer;
}

/** One line of a trailer value: no line breaks or control characters, at most 200 characters. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const trailerValue = (value: string) => value.replace(CONTROL, ' ').trim().slice(0, 200);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** At most this many replaced values are listed one by one in the commit message. */
const MAX_REPLACED_LINES = 50;

/** The commit message: a summary, what changed where, and the trailers (ADR 0007 section 1). */
export function commitMessage(plan: WritePlan, uploadedBy: CommitBatchInput['uploadedBy']): string {
	const created = plan.outcomes.filter((o) => o.status === 'created').length;
	const replaced = plan.report.replaced;
	const summary = created
		? `Add ${plural(created, 'observation')} through MIRA write-back${replaced.length ? `, replacing ${replaced.length}` : ''}`
		: `Replace ${plural(replaced.length, 'observation')} through MIRA write-back`;
	const lines = [summary, ''];
	for (const file of plan.dataFiles) {
		const rows = file.rows.map((r) => r.row);
		if (rows.length) {
			const span =
				rows.length === 1 ? `row ${rows[0]}` : `rows ${rows[0]}-${rows[rows.length - 1]}`;
			lines.push(`- ${file.path}: ${plural(rows.length, 'row')} (${span})`);
		}
		const emptied = [...new Set(file.cleared.map((c) => c.row))];
		if (emptied.length) {
			lines.push(
				`- ${file.path}: ${plural(file.cleared.length, 'cell')} emptied in ${emptied.length === 1 ? 'row' : 'rows'} ${emptied.join(', ')}`
			);
		}
	}
	for (const assay of plan.assays) {
		lines.push(
			`- ${assay.path}: ${plural(assay.addedRows, 'row')}${assay.addedPerformerColumn ? ' and a Performer column' : ''}`
		);
	}
	if (replaced.length) {
		lines.push('', 'Replaced by a later value (the variable holds one value per unit):');
		for (const r of replaced.slice(0, MAX_REPLACED_LINES)) {
			const when = r.instant ? r.instant.toISOString() : 'no date';
			lines.push(
				`- ${trailerValue(r.unit)}, ${trailerValue(r.variable)}: ${JSON.stringify(trailerValue(r.value))} (${when}; ${r.path}, row ${r.row})`
			);
		}
		if (replaced.length > MAX_REPLACED_LINES) {
			lines.push(`- and ${replaced.length - MAX_REPLACED_LINES} more`);
		}
	}
	lines.push('');
	const owner = trailerValue(uploadedBy.tokenOwner);
	if (owner) lines.push(`Uploaded-By: ${owner} (MIRA token)`);
	for (const value of new Set((uploadedBy.client ?? []).map(trailerValue).filter(Boolean))) {
		lines.push(`Uploaded-By: ${value} (client)`);
	}
	lines.push(`Via: MIRA ${miraVersion}`);
	return lines.join('\n');
}

type CommitAction =
	| { action: 'update'; file_path: string; content: string; last_commit_id: string }
	| {
			action: 'update';
			file_path: string;
			content: string;
			encoding: 'base64';
			last_commit_id: string;
	  };

async function postCommit(
	arcId: number,
	project: Project,
	credential: WriteCredential,
	message: string,
	actions: CommitAction[]
): Promise<{ commit: string } | 'stale'> {
	const what = 'the commit';
	const res = await call(
		apiUrl(`/projects/${arcId}/repository/commits`),
		{
			method: 'POST',
			headers: { ...bearer(credential), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				branch: project.defaultBranch,
				commit_message: message,
				actions,
				author_name: COMMIT_AUTHOR,
				author_email: `${credential.botUsername}@noreply.${issuer().host}`
			})
		},
		what
	);
	if (res.status === 201) {
		const id = (await readJson(res, what)).id;
		if (typeof id !== 'string') throw new GitlabUnavailable(`${what}: no commit id in the answer`);
		return { commit: id };
	}
	if (res.status === 429 || res.status >= 500 || (res.status >= 300 && res.status < 400))
		await failUnlessOk(res, what);
	const gitlab = await gitlabMessage(res);
	if (res.status === 400 && STALE.test(gitlab)) return 'stale';
	if (res.status === 401)
		throw new WriteRefused('PLANTdataHUB no longer accepts the write credential.', NEW_TOKEN_FIX);
	if (res.status === 403 || res.status === 404)
		throw new WriteRefused(
			`PLANTdataHUB refused the commit to ${project.defaultBranch} (${res.status}: ${gitlab}).`,
			`Make the project's service account a Maintainer of the ARC, or allow Developers to push to ${project.defaultBranch}; the ARC's page in MIRA shows which.`
		);
	throw new Error(`PLANTdataHUB refused the commit (${res.status}: ${gitlab})`);
}

/* --- blocked files ---------------------------------------------------------------------------- */

/** What the ARC's owner does so MIRA writes to a blocked file again. */
export const blockedFileFix = (path: string) =>
	`Store ${path} in Git LFS again (for example with ARCitect, or \`git lfs migrate import --include="${path}"\`) and push; MIRA writes to it again once it is an LFS file.`;

export const blockedMessage = (file: WriteBlockedFile) =>
	`MIRA stopped writing to ${file.path}: ${file.reason} ${blockedFileFix(file.path)}`;

async function saveBlocked(arcId: number, blocked: WriteBlockedFile[]): Promise<void> {
	await db
		.update(roCrateStaging)
		.set({ writeBlockedFiles: blocked })
		.where(eq(roCrateStaging.arcId, arcId));
}

/* --- the write -------------------------------------------------------------------------------- */

// One write per ARC at a time in this process, before the database lock: a queue of writes to one ARC
// then holds one pool connection, not one each.
const running = new Map<number, Promise<unknown>>();

function oneAtATime<T>(arcId: number, work: () => Promise<T>): Promise<T> {
	const previous = running.get(arcId) ?? Promise.resolve();
	const result = previous.then(work, work);
	const settled = result.then(
		() => undefined,
		() => undefined
	);
	running.set(arcId, settled);
	void settled.then(() => {
		if (running.get(arcId) === settled) running.delete(arcId);
	});
	return result;
}

function isLockTimeout(e: unknown): boolean {
	const err = e as { code?: string; cause?: { code?: string } };
	return err?.code === LOCK_NOT_AVAILABLE || err?.cause?.code === LOCK_NOT_AVAILABLE;
}

/**
 * Writes a batch into the ARC as one commit on its default branch, or finds there is nothing to write.
 * The caller (W8) has checked readiness and passes its credential. See the module comment for the
 * steps and the errors.
 */
export function commitBatch(input: CommitBatchInput): Promise<CommitBatchResult> {
	return oneAtATime(input.arcId, () =>
		db.transaction(async (tx) => {
			try {
				await lockArcWrite(tx, input.arcId, WRITE_LOCK_WAIT_MS);
			} catch (e) {
				if (isLockTimeout(e))
					throw new WriteConflict(
						'busy',
						`Another write to this ARC did not finish within ${WRITE_LOCK_WAIT_MS / 1000} s. Try again.`
					);
				throw e;
			}
			return writeLocked(input);
		})
	);
}

async function writeLocked(input: CommitBatchInput): Promise<CommitBatchResult> {
	const { arcId, credential } = input;
	const [staging] = await db
		.select({ blocked: roCrateStaging.writeBlockedFiles })
		.from(roCrateStaging)
		.where(eq(roCrateStaging.arcId, arcId));
	if (!staging) throw new BatchRejected('This ARC has not been imported into MIRA.');
	let blocked = staging.blocked;
	const project = await getProject(arcId, credential);

	for (let attempt = 1; ; attempt++) {
		const head = await getHead(arcId, project.defaultBranch, credential);
		const snapshot = await readSnapshot(arcId, head, input.rawRoCrate, credential);

		// A blocked file that is an LFS pointer again may be written to again.
		const lifted = blocked.filter((b) => snapshot.files.get(b.path)?.lfs);
		if (lifted.length) {
			blocked = blocked.filter((b) => !lifted.includes(b));
			await saveBlocked(arcId, blocked);
			logger.info('write: files are LFS again, writing to them again', {
				arc_id: arcId,
				files: lifted.map((b) => b.path).join(', ')
			});
		}

		const plan = await planBatch({
			arcId,
			rawRoCrate: input.rawRoCrate,
			dataFiles: snapshot.dataFiles,
			assays: snapshot.assays,
			units: input.units,
			observations: input.observations
		});
		if (plan.kind === 'nothing-to-do') return { kind: 'nothing-to-do', plan, head };

		const changed = [...plan.dataFiles, ...plan.assays];
		const refused = blocked.find((b) => changed.some((c) => c.path === b.path));
		if (refused) throw new BatchRejected(blockedMessage(refused));

		const actions: CommitAction[] = [];
		const pointers = new Map<string, string>();
		for (const change of changed) {
			const file = snapshot.files.get(change.path);
			if (!file) throw new Error(`${change.path} was planned but not read`);
			if (file.lfs) {
				const text = lfsPointerText(await uploadLfsObject(project, change.content, credential));
				pointers.set(change.path, text);
				actions.push({
					action: 'update',
					file_path: change.path,
					content: text,
					last_commit_id: file.lastCommitId
				});
			} else {
				actions.push({
					action: 'update',
					file_path: change.path,
					content: Buffer.from(change.content).toString('base64'),
					encoding: 'base64',
					last_commit_id: file.lastCommitId
				});
			}
		}

		const posted = await postCommit(
			arcId,
			project,
			credential,
			commitMessage(plan, input.uploadedBy),
			actions
		);
		if (posted === 'stale') {
			if (attempt < 2) {
				logger.info('write: the ARC changed since it was read; planning again', { arc_id: arcId });
				continue;
			}
			throw new WriteConflict(
				'stale',
				'The ARC changed twice while this batch was being written. Nothing was committed; try again.'
			);
		}

		// Is every LFS file still a pointer? (ADR 0007 section 6)
		const newlyBlocked: WriteBlockedFile[] = [];
		const unchecked: string[] = [];
		for (const [path, text] of pointers) {
			try {
				const read = await readStored(arcId, path, posted.commit, credential);
				const stored = read?.stored ? Buffer.from(read.stored).toString('utf8') : undefined;
				if (stored === text) continue;
				newlyBlocked.push({
					path,
					commit: posted.commit,
					reason: `after commit ${posted.commit.slice(0, 8)} it is stored in git, not as a Git LFS pointer.`,
					at: new Date().toISOString()
				});
			} catch (e) {
				if (!(e instanceof GitlabUnavailable || e instanceof WriteRefused)) throw e;
				unchecked.push(path);
			}
		}
		if (newlyBlocked.length) {
			blocked = [
				...blocked.filter((b) => !newlyBlocked.some((n) => n.path === b.path)),
				...newlyBlocked
			];
			await saveBlocked(arcId, blocked);
			logger.error('write: a data file is no longer stored in Git LFS; stopped writing to it', {
				arc_id: arcId,
				commit: posted.commit,
				files: newlyBlocked.map((b) => b.path).join(', ')
			});
		}
		if (unchecked.length)
			logger.warn('write: could not check that the LFS files are still pointers', {
				arc_id: arcId,
				commit: posted.commit,
				files: unchecked.join(', ')
			});
		logger.info('write: committed', {
			arc_id: arcId,
			commit: posted.commit,
			attempts: attempt,
			data_files: plan.dataFiles.length,
			rows: plan.dataFiles.reduce((n, f) => n + f.rows.length, 0),
			replaced: plan.report.replaced.length
		});
		return {
			kind: 'committed',
			plan,
			commit: posted.commit,
			head,
			attempts: attempt,
			lfsFiles: [...pointers.keys()],
			blocked: newlyBlocked,
			unchecked
		};
	}
}
