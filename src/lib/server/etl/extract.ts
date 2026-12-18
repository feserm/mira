import { createHash } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { roCrateDataFile, roCrateStaging } from '$lib/server/db/schema';
import {
	getArc,
	plantdatahubFetch,
	repositoryFileUrl,
	roCrateDownloadUrl
} from '$lib/server/plantdatahub';
import { logger } from '$lib/server/log';
import { Secret } from '$lib/server/write/secret';
import { crateCommitOf } from './ci';
import { readDataFiles } from './datamap';
import { errorMessage } from './errors';

/** Largest data file Extract downloads; anything bigger is recorded as skipped. */
export const MAX_DATA_FILE_BYTES = 50 * 1024 * 1024;

/** How every Git LFS pointer file starts. */
export const LFS_POINTER = 'version https://git-lfs.github.com/spec/';

interface DownloadedFile {
	path: string;
	content: Buffer | null;
	sha256: string | null;
	error: string | null;
}

const failedFile = (path: string, message: string): DownloadedFile => ({
	path,
	content: null,
	sha256: null,
	error: message
});

/** Reads at most `limit` bytes; undefined when the body is longer. */
export async function readCapped(res: Response, limit: number): Promise<Buffer | undefined> {
	const declared = Number(res.headers.get('content-length'));
	if (declared > limit) {
		await res.body?.cancel();
		return undefined;
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of res.body ?? []) {
		size += chunk.byteLength;
		if (size > limit) {
			await res.body?.cancel();
			return undefined;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/**
 * One data file from the ARC's repository. Problems that concern only this file (missing, too big,
 * denied) are recorded on it so Transform can report them; problems that will affect every request
 * (expired token, PLANTdataHUB down) fail the step, as for the RO-Crate itself.
 */
async function downloadDataFile(
	token: string,
	arcId: number,
	path: string,
	ref: string
): Promise<DownloadedFile> {
	// The RO-Crate may also reference remote files by URL; only files of the ARC itself are read.
	if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
		return failedFile(path, 'not a file in the ARC repository');
	}
	const res = await plantdatahubFetch(
		repositoryFileUrl(String(arcId), path.replace(/^\.\//, ''), ref),
		token
	);
	if (!res.ok) {
		await res.body?.cancel();
		if (res.status === 401) error(401, 'PLANTdataHUB rejected the access token');
		if (res.status === 429 || res.status >= 500) {
			error(502, `PLANTdataHUB could not deliver ${path} (${res.status})`);
		}
		return failedFile(
			path,
			res.status === 404
				? `not found on branch ${ref}`
				: res.status === 403
					? 'PLANTdataHUB denied access to the file'
					: `PLANTdataHUB answered ${res.status}`
		);
	}
	const content = await readCapped(res, MAX_DATA_FILE_BYTES);
	if (!content) {
		return failedFile(path, `larger than ${MAX_DATA_FILE_BYTES / 1024 / 1024} MB; not imported`);
	}
	if (content.subarray(0, LFS_POINTER.length).toString('latin1') === LFS_POINTER) {
		return failedFile(path, 'PLANTdataHUB returned the Git LFS pointer instead of the file');
	}
	return {
		path,
		content,
		sha256: createHash('sha256').update(content).digest('hex'),
		error: null
	};
}

/** The commit the downloaded RO-Crate was built from (`ci.ts`), recorded so a re-import after a write
 *  knows whether it already has the write (docs/write-back-plan.md W9). Not knowing it fails nothing:
 *  that re-import then extracts once more. */
async function readCrateCommit(
	token: string,
	arcId: number,
	body: Buffer
): Promise<string | undefined> {
	const sha256 = createHash('sha256').update(body).digest('hex');
	try {
		const commit = await crateCommitOf(arcId, sha256, new Secret(token));
		if (!commit)
			logger.warn('etl: no package file of the RO-Crate matches the download', { arc_id: arcId });
		return commit;
	} catch (e) {
		logger.warn(`etl: could not tell which commit the RO-Crate is from: ${errorMessage(e)}`, {
			arc_id: arcId
		});
		return undefined;
	}
}

export async function extractRoCrate(token: string, userId: string, arcId: number): Promise<void> {
	const [project, res] = await Promise.all([
		getArc(token, String(arcId)),
		plantdatahubFetch(roCrateDownloadUrl(String(arcId)), token)
	]);
	if (!res.ok) {
		if (res.status === 401 || res.status === 403) {
			error(res.status, 'PLANTdataHUB denied access to the RO-Crate metadata');
		}
		error(
			res.status === 404 ? 404 : res.status >= 500 || res.status === 429 ? 502 : 500,
			'Could not fetch RO-Crate metadata from PLANTdataHUB'
		);
	}

	const body = Buffer.from(await res.arrayBuffer());
	const raw: unknown = JSON.parse(body.toString('utf8'));
	const now = new Date();
	const crateCommit = await readCrateCommit(token, arcId, body);

	// The files the datamaps describe, at the commit the RO-Crate was built from, so the files and the
	// crate agree. When that commit is not known, from the default branch (Transform compares checksums
	// and reports a mismatch).
	const ref = crateCommit ?? project.default_branch;
	const dataFiles: DownloadedFile[] = [];
	for (const { path } of readDataFiles(raw)) {
		dataFiles.push(
			ref
				? await downloadDataFile(token, arcId, path, ref)
				: failedFile(path, 'the repository has no default branch')
		);
	}

	await db.transaction(async (tx) => {
		await tx
			.insert(roCrateStaging)
			.values({
				arcId,
				path: project.path,
				groupPath: project.namespace.full_path,
				groupName: project.namespace.name,
				rawRoCrate: raw,
				crateCommit: crateCommit ?? null,
				extractStatus: 'success',
				extractedAt: now,
				extractedBy: userId
			})
			.onConflictDoUpdate({
				target: roCrateStaging.arcId,
				set: {
					path: project.path,
					groupPath: project.namespace.full_path,
					groupName: project.namespace.name,
					rawRoCrate: raw,
					crateCommit: crateCommit ?? null,
					extractStatus: 'success',
					extractError: null,
					extractedAt: now,
					extractedBy: userId
				}
			});
		await tx.delete(roCrateDataFile).where(eq(roCrateDataFile.arcId, arcId));
		if (dataFiles.length) {
			await tx.insert(roCrateDataFile).values(dataFiles.map((file) => ({ arcId, ...file })));
		}
	});
}
