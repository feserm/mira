import { brapiError } from '$lib/server/brapi/auth';

/** The largest body a BrAPI write route reads (docs/write-back-plan.md W5): GridScore's units POST for
 *  a 224-plot trial is about 380 KB with its nested observations, so this leaves a wide margin.
 *  adapter-node's own `BODY_SIZE_LIMIT` is applied first; the Dockerfile and the chart set it to 5M
 *  (its default, 512K, would refuse a trial 1.4 times the size of capture B2). */
export const MAX_WRITE_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Reads a request body of at most `maxBytes` as text, counting bytes as they arrive, so a body without
 * (or with a wrong) `content-length` cannot run past the limit. Too large is a 413 in the BrAPI
 * envelope.
 */
export async function readBodyText(
	request: Request,
	maxBytes = MAX_WRITE_BODY_BYTES
): Promise<string> {
	const tooLarge = () => brapiError(413, `The request body is larger than ${maxBytes} bytes`);
	const declared = Number(request.headers.get('content-length') ?? 0);
	if (declared > maxBytes) tooLarge();

	const chunks: Uint8Array[] = [];
	let size = 0;
	if (request.body) {
		const reader = request.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				tooLarge();
			}
			chunks.push(value);
		}
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Parses a request body as JSON. Unreadable JSON is a 400 in the BrAPI envelope; the body is never
 *  echoed in an error. */
export function parseJsonBody(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return brapiError(400, 'The request body is not valid JSON');
	}
}

/**
 * Reads a JSON request body of at most `maxBytes` (`readBodyText`). Too large is a 413, unreadable
 * JSON a 400, both in the BrAPI envelope. The body is never echoed in an error.
 */
export async function readJsonBody(
	request: Request,
	maxBytes = MAX_WRITE_BODY_BYTES
): Promise<unknown> {
	return parseJsonBody(await readBodyText(request, maxBytes));
}
