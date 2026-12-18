/**
 * What MIRA asks PLANTdataHUB about an ARC's CI and its RO-Crate package (docs/write-back-plan.md W9).
 *
 * Measured on PLANTdataHUB (GitLab 19.6) on 2026-12-18, test ARC project 4800:
 *   - `GET /projects/:id/repository/commits/:sha` carries `last_pipeline`; `GET /projects/:id/pipelines?sha=`
 *     finds the same pipeline. A push runs `quality_report_generator` and `ARC RO-Crate` (stage `arc_json`,
 *     about 12 s); the pipeline took under a minute.
 *   - The RO-Crate is the generic package `isa_arc_json`, one version `0.0.1`, which collects a new
 *     `arc-ro-crate-metadata.json` from every pipeline. Downloading it by name serves the newest (a 302 to
 *     object storage). Each package file lists the pipelines that built it, with their `sha`, and its
 *     `file_sha256`. So the commit a download came from is that of the file whose sha256 is the download's;
 *     no listing taken before or after the download could tell it, as a new file may land in between.
 *   - `GET /projects/:id/repository/merge_base?refs[]=a&refs[]=b` answers whether one commit is in the other.
 *
 * The token is a `Secret` (the ARC's write credential, or a user's login wrapped in one): it goes only into
 * the `Authorization` header of a request to the PLANTdataHUB origin, never into an error or a log line.
 * Errors are SvelteKit `HttpError`s, as in `extract.ts`, so the worker's `isTransient` sorts them: 429 and
 * 5xx (502) are retried, 401/403/404 are not.
 */
import { error } from '@sveltejs/kit';
import { config } from '$lib/server/env';
import { fetchWithTimeout } from '$lib/server/fetch-timeout';
import { plantdatahubLimits } from '$lib/server/plantdatahub';
import type { Secret } from '$lib/server/write/secret';

/** The job of PLANTdataHUB's ARC CI that builds the RO-Crate package. */
export const CRATE_JOB = 'ARC RO-Crate';
const CRATE_PACKAGE = { name: 'isa_arc_json', version: '0.0.1' } as const;
const CRATE_FILE = 'arc-ro-crate-metadata.json';

/** GitLab's job and pipeline states that will not change any more. */
const FINISHED = new Set(['success', 'failed', 'canceled', 'skipped']);
export const isFinished = (status: string) => FINISHED.has(status);

type Json = Record<string, unknown>;

const api = (path: string) => `${config.oidc.issuerUrl}/api/v4${path}`;

async function get(path: string, token: Secret, what: string): Promise<Response> {
	const res = await fetchWithTimeout(
		api(path),
		{ redirect: 'manual', headers: { Authorization: `Bearer ${token.reveal()}` } },
		plantdatahubLimits
	);
	if (res.ok) return res;
	await res.body?.cancel();
	if (res.status === 401) error(401, `PLANTdataHUB rejected the access token (${what})`);
	if (res.status === 403 || res.status === 404)
		error(res.status, `PLANTdataHUB denied access (${what}: ${res.status})`);
	error(
		res.status === 429 || res.status >= 500 ? 502 : 500,
		`PLANTdataHUB could not answer (${what}: ${res.status})`
	);
}

async function json<T>(res: Response, what: string): Promise<T> {
	try {
		return (await res.json()) as T;
	} catch {
		error(502, `PLANTdataHUB sent an answer that could not be read (${what})`);
	}
}

export interface Pipeline {
	id: number;
	status: string;
	webUrl: string | null;
}

const pipelineOf = (p: Json | null | undefined): Pipeline | undefined =>
	p && typeof p.id === 'number'
		? {
				id: p.id,
				status: String(p.status ?? ''),
				webUrl: typeof p.web_url === 'string' ? p.web_url : null
			}
		: undefined;

/** The pipeline a commit started: the commit's `last_pipeline`, else the newest pipeline for its sha.
 *  Undefined while GitLab has not created one yet. */
export async function findPipeline(
	arcId: number,
	sha: string,
	token: Secret
): Promise<Pipeline | undefined> {
	const what = 'reading the commit';
	const commit = await json<Json>(
		await get(`/projects/${arcId}/repository/commits/${encodeURIComponent(sha)}`, token, what),
		what
	);
	const last = pipelineOf(commit.last_pipeline as Json | null);
	if (last) return last;
	const params = new URLSearchParams({ sha, order_by: 'id', sort: 'desc', per_page: '1' });
	const list = await json<Json[]>(
		await get(`/projects/${arcId}/pipelines?${params}`, token, 'listing pipelines'),
		'listing pipelines'
	);
	return Array.isArray(list) ? pipelineOf(list[0]) : undefined;
}

export interface CrateJobState {
	pipeline: Pipeline;
	/** the newest run of `ARC RO-Crate` in the pipeline; undefined if the pipeline has none */
	job?: { id: number; status: string; webUrl: string | null };
}

/** Where the pipeline's `ARC RO-Crate` job stands. A retried job counts by its newest run. */
export async function crateJobState(
	arcId: number,
	pipelineId: number,
	token: Secret
): Promise<CrateJobState> {
	const jobsWhat = 'listing the pipeline jobs';
	const jobs = await json<Json[]>(
		await get(`/projects/${arcId}/pipelines/${pipelineId}/jobs?per_page=100`, token, jobsWhat),
		jobsWhat
	);
	const crate = (Array.isArray(jobs) ? jobs : [])
		.filter((j) => j.name === CRATE_JOB && typeof j.id === 'number')
		.sort((a, b) => (b.id as number) - (a.id as number))[0];
	const what = 'reading the pipeline';
	const pipeline = pipelineOf(
		await json<Json>(await get(`/projects/${arcId}/pipelines/${pipelineId}`, token, what), what)
	) ?? { id: pipelineId, status: '', webUrl: null };
	return {
		pipeline,
		job: crate && {
			id: crate.id as number,
			status: String(crate.status ?? ''),
			webUrl: typeof crate.web_url === 'string' ? crate.web_url : null
		}
	};
}

/** Whether `commit` is in the history of `tip` (the same commit, or an ancestor). A commit GitLab does not
 *  know (rewritten history) is not. */
export async function containsCommit(
	arcId: number,
	tip: string,
	commit: string,
	token: Secret
): Promise<boolean> {
	if (tip === commit) return true;
	const params = new URLSearchParams();
	params.append('refs[]', commit);
	params.append('refs[]', tip);
	try {
		const base = await json<Json>(
			await get(`/projects/${arcId}/repository/merge_base?${params}`, token, 'comparing commits'),
			'comparing commits'
		);
		return base.id === commit;
	} catch (e) {
		// GitLab answers 400 or 404 for a ref it does not have (`get` reports a 400 as a 500; a 5xx is a 502)
		if (e && typeof e === 'object' && 'status' in e && [400, 404, 500].includes(e.status as number))
			return false;
		throw e;
	}
}

/**
 * The commit an RO-Crate download came from: the newest `arc-ro-crate-metadata.json` of the crate package
 * whose sha256 is `sha256`, and the newest pipeline that built it. Undefined when no file matches (among
 * the newest 100 files) or the package cannot be listed.
 */
export async function crateCommitOf(
	arcId: number,
	sha256: string,
	token: Secret
): Promise<string | undefined> {
	const params = new URLSearchParams({
		package_type: 'generic',
		package_name: CRATE_PACKAGE.name,
		package_version: CRATE_PACKAGE.version
	});
	const packages = await json<Json[]>(
		await get(`/projects/${arcId}/packages?${params}`, token, 'listing packages'),
		'listing packages'
	);
	const pkg = (Array.isArray(packages) ? packages : []).find(
		(p) => p.name === CRATE_PACKAGE.name && p.version === CRATE_PACKAGE.version
	);
	if (typeof pkg?.id !== 'number') return undefined;

	const filesParams = new URLSearchParams({ per_page: '100', order_by: 'id', sort: 'desc' });
	const files = await json<Json[]>(
		await get(
			`/projects/${arcId}/packages/${pkg.id}/package_files?${filesParams}`,
			token,
			'listing package files'
		),
		'listing package files'
	);
	const file = (Array.isArray(files) ? files : [])
		.filter((f) => f.file_name === CRATE_FILE && f.file_sha256 === sha256)
		.sort((a, b) => Number(b.id) - Number(a.id))[0];
	const pipelines = Array.isArray(file?.pipelines) ? (file.pipelines as Json[]) : [];
	const newest = pipelines
		.filter((p) => typeof p.sha === 'string')
		.sort((a, b) => Number(b.id) - Number(a.id))[0];
	return newest?.sha as string | undefined;
}
