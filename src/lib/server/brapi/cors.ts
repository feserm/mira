/** CORS for the BrAPI routes (ADR 0007 section 10, docs/security-headers.md section 5). Pure: the allowed
 *  origins in, two functions out that `hooks.server.ts` calls.
 *
 *  The BrAPI routes also accept the session cookie, so a blanket "echo the origin, allow credentials" would
 *  let any page an allowed site serves read data as whoever is signed in to MIRA. CORS headers are therefore
 *  sent only when the request carries an `Authorization` header (or its preflight asks to send one) from an
 *  allowlisted origin. `authenticateBrapi` never falls back to the cookie when that header is present, so
 *  what such a response shows is what the token may see, not what the cookie may see. A cookie-only
 *  cross-origin request gets no CORS headers, and the browser keeps the response from the page. */

/** `/{repo}/brapi/v2` and everything below it. */
export const BRAPI_PATH = /^\/[^/]+\/brapi\/v2(?:\/|$)/;

/** What a cross-origin client may send. GET today; POST and PUT for write-back (W5, W8). */
export const CORS_ALLOWED_METHODS = 'GET, POST, PUT, OPTIONS';
export const CORS_ALLOWED_HEADERS = 'authorization, content-type';
/** Headers a cross-origin client may read besides the CORS-safelisted ones: the request id to quote in a
 *  report, and the hints of a 429 and a 401. */
export const CORS_EXPOSED_HEADERS = 'retry-after, www-authenticate, x-request-id';
/** How long a browser may reuse a preflight. Chromium caps it at 2 hours; 10 minutes keeps a change of the
 *  allowlist quick to take effect. */
export const CORS_MAX_AGE_SECONDS = 600;

export interface BrapiCors {
	/** The answer to an `OPTIONS` request for a BrAPI path, without running any route or auth. */
	preflight(request: Request): Response;
	/** Adds the CORS headers to the response of a BrAPI request when, and only when, it is allowed. */
	decorate(request: Request, response: Response): Response;
}

function addVary(headers: Headers, name: string) {
	const current = headers.get('vary');
	if (!current) return headers.set('vary', name);
	const names = current.split(',').map((v) => v.trim().toLowerCase());
	if (!names.includes(name.toLowerCase()) && !names.includes('*'))
		headers.set('vary', `${current}, ${name}`);
}

/** Sets headers on `response`, or on a copy when its headers are immutable (`Response.redirect()`). */
function withHeaders(response: Response, apply: (h: Headers) => void): Response {
	try {
		apply(response.headers);
		return response;
	} catch {
		const copy = new Response(response.body, response);
		apply(copy.headers);
		return copy;
	}
}

export function brapiCors(allowedOrigins: readonly string[]): BrapiCors {
	const allowed = new Set(allowedOrigins);
	const allowedOrigin = (request: Request) => {
		const origin = request.headers.get('origin');
		return origin !== null && allowed.has(origin) ? origin : undefined;
	};

	return {
		preflight(request) {
			const headers = new Headers({ vary: 'Origin, Access-Control-Request-Headers' });
			const origin = allowedOrigin(request);
			const asked = (request.headers.get('access-control-request-headers') ?? '')
				.split(',')
				.map((h) => h.trim().toLowerCase());
			// Not allowed: a 204 without CORS headers, which the browser treats as a refusal. It says
			// nothing about the route, the repo or the caller, because none of them was looked at.
			if (origin && asked.includes('authorization')) {
				headers.set('access-control-allow-origin', origin);
				headers.set('access-control-allow-credentials', 'true');
				headers.set('access-control-allow-methods', CORS_ALLOWED_METHODS);
				headers.set('access-control-allow-headers', CORS_ALLOWED_HEADERS);
				headers.set('access-control-max-age', String(CORS_MAX_AGE_SECONDS));
			}
			return new Response(null, { status: 204, headers });
		},

		decorate(request, response) {
			const origin = request.headers.has('authorization') ? allowedOrigin(request) : undefined;
			return withHeaders(response, (headers) => {
				// Whether the headers below are sent depends on the Origin, so a cache must keep them apart.
				addVary(headers, 'Origin');
				if (!origin) return;
				headers.set('access-control-allow-origin', origin);
				headers.set('access-control-allow-credentials', 'true');
				headers.set('access-control-expose-headers', CORS_EXPOSED_HEADERS);
			});
		}
	};
}
