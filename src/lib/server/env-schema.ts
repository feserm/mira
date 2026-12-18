/** Pure validation of the server's environment, kept separate from `env.ts` so it can be unit
 *  tested without SvelteKit's `$env` modules. Error messages name the variable and the rule that
 *  failed, but never echo a value -- several of these are secrets. */

export type DbSsl = 'require' | 'allow' | 'prefer' | 'verify-full';
/** What the Content-Security-Policy does: block (`enforce`), only report (`report-only`), or is not sent. */
export type CspMode = 'enforce' | 'report-only' | 'off';

export interface ServerConfig {
	databaseUrl: string;
	origin: string;
	authSecret: string;
	/** Lower-cased e-mail addresses made admin on sign-in (`ADMIN_EMAILS`). Empty: nobody is admin. */
	adminEmails: string[];
	/** Bearer token that opens `GET /metrics` (`METRICS_TOKEN`). Unset: the endpoint answers 404. */
	metricsToken?: string;
	oidc: {
		issuerUrl: string;
		clientId: string;
		clientSecret?: string;
		scopes: string[];
	};
	db: {
		poolMax: number;
		idleTimeoutSeconds?: number;
		connectTimeoutSeconds?: number;
		ssl?: DbSsl;
		/** Named prepared statements (postgres.js default). Off only behind a pooler that cannot track them. */
		prepare: boolean;
	};
	/** Headers for browsers (docs/security-headers.md). */
	security: {
		cspMode: CspMode;
		/** `Strict-Transport-Security` max-age in seconds; 0 sends no header. Only sent when ORIGIN is https. */
		hstsMaxAgeSeconds: number;
	};
	/** Browser apps on other sites that may call the BrAPI routes with an API token (`BRAPI_CORS_ORIGINS`;
	 *  docs/security-headers.md section 5). Exact origins; empty: no CORS headers at all. */
	brapiCorsOrigins: string[];
	/** Writing observations back into ARCs (docs/adr/0007-write-back-observations.md). Undefined unless
	 *  `WRITE_BACK_ENABLED=true`, which makes `WRITE_CREDENTIAL_KEY` required: the key that encrypts the
	 *  per-ARC GitLab write credentials (`arc_write_credential`), never `BETTER_AUTH_SECRET` (rotating
	 *  that signs everyone out, and must not also wipe every ARC's write access; docs/secret-rotation.md). */
	writeBack?: { credentialKey: string };
	/** How long `POST /observationunits` holds its answer back (`WRITE_RESOLVE_DELAY_MS`, 0 to 10000, default
	 *  1000). A workaround for GridScore: its export reads the `GET /observationunits` it started just
	 *  before the POST without waiting for it, so a GET slower than the POST leaves the unscored plots
	 *  without an id and the export fails ("BrAPI endpoint is missing observation unit for plot in row …").
	 *  0 answers at once. Remove once GridScore waits for its GET (docs/write-back-api.md). */
	writeResolveDelayMs: number;
	/** Matomo instance that counts page views (`MATOMO_URL`, `MATOMO_SITE_ID`; src/lib/page-views.ts). Unset: none. */
	matomo?: { url: string; siteId: string };
	/** The proxies in front of the app. Also read by adapter-node (`XFF_DEPTH`), which this app never asks
	 *  for the client address (docs/rate-limits.md); the better-auth limiter does. */
	proxy: {
		/** How many trusted proxies append to `X-Forwarded-For`: the client is that many entries from the right.
		 *  Unset: the header is not trusted at all and the socket peer is the client. */
		xffDepth?: number;
	};
	/** Timeouts for every outbound HTTP call (PLANTdataHUB). */
	http: {
		headersTimeoutSeconds: number;
		totalTimeoutSeconds: number;
	};
	/** Background ETL worker (see docs/etl-worker.md). The web app only reads `maxAttempts`. */
	etl: {
		concurrency: number;
		leaseSeconds: number;
		pollSeconds: number;
		maxAttempts: number;
		retryDelaySeconds: number;
		shutdownTimeoutSeconds: number;
	};
}

export interface EnvValidation {
	/** Best-effort config. Only safe to use when `errors` is empty. */
	config: ServerConfig;
	errors: string[];
}

type RawEnv = Record<string, string | undefined>;

const MIN_SECRET_LENGTH = 32;
const DEFAULT_POOL_MAX = 10;
const DEFAULT_SCOPES = 'openid profile email';
const SSL_MODES: readonly DbSsl[] = ['require', 'allow', 'prefer', 'verify-full'];
const CSP_MODES: readonly CspMode[] = ['enforce', 'report-only', 'off'];
/** GridScore (ADR 0007 section 10), the one browser client write-back is built for. */
export const DEFAULT_BRAPI_CORS_ORIGINS = ['https://gridscore.hutton.ac.uk'];
/** GridScore's GET took 50 to 95 ms against the POST's 20 ms for a 224-plot trial (2026-12-18); 1 s leaves
 *  room for much larger trials. The cap keeps a typo from holding requests for minutes. */
const DEFAULT_WRITE_RESOLVE_DELAY_MS = 1000;
const MAX_WRITE_RESOLVE_DELAY_MS = 10_000;
// 180 days. Long enough to matter, short enough that a TLS mistake does not lock people out for a year.
const DEFAULT_HSTS_MAX_AGE = 15_552_000;

function parseUrl(value: string): URL | undefined {
	try {
		return new URL(value);
	} catch {
		return undefined;
	}
}

export function validateEnv(raw: RawEnv): EnvValidation {
	const errors: string[] = [];
	const get = (name: string): string => raw[name]?.trim() ?? '';

	const required = (name: string): string => {
		const value = get(name);
		if (!value) errors.push(`${name} is required but not set`);
		return value;
	};

	const databaseUrl = required('DATABASE_URL');
	if (databaseUrl) {
		const url = parseUrl(databaseUrl);
		if (!url || !['postgres:', 'postgresql:'].includes(url.protocol)) {
			errors.push('DATABASE_URL must be a postgres:// or postgresql:// URL');
		}
	}

	const origin = required('ORIGIN');
	if (origin) {
		const url = parseUrl(origin);
		const nodeEnv = get('NODE_ENV');
		const relaxed = nodeEnv === 'development' || nodeEnv === 'test';
		if (!url || !['http:', 'https:'].includes(url.protocol)) {
			errors.push('ORIGIN must be a valid http(s) URL such as https://mira.example.org');
		} else if (url.pathname !== '/' || url.search || url.hash || origin.endsWith('/')) {
			errors.push('ORIGIN must be only scheme, host and port, with no path or trailing slash');
		} else if (url.protocol !== 'https:' && !relaxed) {
			errors.push('ORIGIN must use https unless NODE_ENV is development or test');
		}
	}

	const authSecret = required('BETTER_AUTH_SECRET');
	if (authSecret && authSecret.length < MIN_SECRET_LENGTH) {
		errors.push(`BETTER_AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
	}

	const adminEmails = get('ADMIN_EMAILS')
		.split(',')
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
	if (adminEmails.some((e) => !/^[^\s@]+@[^\s@]+$/.test(e))) {
		errors.push('ADMIN_EMAILS must be a comma separated list of e-mail addresses');
	}

	const metricsToken = get('METRICS_TOKEN');
	if (metricsToken && metricsToken.length < MIN_SECRET_LENGTH) {
		errors.push(`METRICS_TOKEN must be at least ${MIN_SECRET_LENGTH} characters`);
	}

	const issuerUrl = required('OIDC_ISSUER_URL');
	if (issuerUrl) {
		if (!parseUrl(issuerUrl)) {
			errors.push('OIDC_ISSUER_URL must be a valid URL');
		} else if (issuerUrl.endsWith('/')) {
			errors.push('OIDC_ISSUER_URL must not have a trailing slash');
		} else if (issuerUrl.includes('/.well-known')) {
			errors.push('OIDC_ISSUER_URL must be the base issuer, without the /.well-known suffix');
		}
	}

	const clientId = required('OIDC_CLIENT_ID');

	const integer = (name: string, min: number): number | undefined => {
		const value = get(name);
		if (!value) return undefined;
		const parsed = Number(value);
		if (!Number.isInteger(parsed) || parsed < min) {
			errors.push(`${name} must be an integer >= ${min}`);
			return undefined;
		}
		return parsed;
	};

	const poolMax = integer('DB_POOL_MAX', 1) ?? DEFAULT_POOL_MAX;
	const idleTimeoutSeconds = integer('DB_IDLE_TIMEOUT', 0);
	const connectTimeoutSeconds = integer('DB_CONNECT_TIMEOUT', 1);

	let ssl: DbSsl | undefined;
	const sslRaw = get('DB_SSL').toLowerCase();
	if (sslRaw === 'true') {
		ssl = 'require';
	} else if (sslRaw && sslRaw !== 'false') {
		if ((SSL_MODES as readonly string[]).includes(sslRaw)) {
			ssl = sslRaw as DbSsl;
		} else {
			errors.push(`DB_SSL must be one of: ${SSL_MODES.join(', ')}, true, false`);
		}
	}

	let prepare = true;
	const prepareRaw = get('DB_PREPARE').toLowerCase();
	if (prepareRaw === 'false') {
		prepare = false;
	} else if (prepareRaw && prepareRaw !== 'true') {
		errors.push('DB_PREPARE must be true or false');
	}

	const headersTimeoutSeconds = integer('HTTP_HEADERS_TIMEOUT', 1) ?? 30;
	const totalTimeoutSeconds = integer('HTTP_TIMEOUT', 1) ?? 300;
	if (headersTimeoutSeconds > totalTimeoutSeconds) {
		errors.push('HTTP_HEADERS_TIMEOUT must not be larger than HTTP_TIMEOUT');
	}

	let cspMode: CspMode = 'report-only';
	const cspRaw = get('CSP_MODE').toLowerCase();
	if ((CSP_MODES as readonly string[]).includes(cspRaw)) {
		cspMode = cspRaw as CspMode;
	} else if (cspRaw) {
		errors.push(`CSP_MODE must be one of: ${CSP_MODES.join(', ')}`);
	}
	const hstsMaxAgeSeconds = integer('HSTS_MAX_AGE', 0) ?? DEFAULT_HSTS_MAX_AGE;
	const xffDepth = integer('XFF_DEPTH', 1);

	// Exact origins only: a pattern or a wildcard would let any page on a matching host act with a token
	// that page holds, and `null` (sandboxed frames, file://) is no origin at all. `none` turns CORS off.
	let brapiCorsOrigins = DEFAULT_BRAPI_CORS_ORIGINS;
	const corsRaw = get('BRAPI_CORS_ORIGINS');
	if (corsRaw.toLowerCase() === 'none') {
		brapiCorsOrigins = [];
	} else if (corsRaw) {
		brapiCorsOrigins = corsRaw
			.split(',')
			.map((o) => o.trim())
			.filter(Boolean);
		const nodeEnv = get('NODE_ENV');
		const relaxed = nodeEnv === 'development' || nodeEnv === 'test';
		const bad = brapiCorsOrigins.filter((o) => {
			const url = parseUrl(o);
			if (!url || url.origin !== o || o.includes('*')) return true; // also a path, a trailing slash, upper case
			return url.protocol !== 'https:' && !(relaxed && url.protocol === 'http:');
		});
		if (bad.length > 0 || brapiCorsOrigins.length === 0)
			errors.push(
				'BRAPI_CORS_ORIGINS must be none, or a comma separated list of exact origins, https://host[:port] in lower case with no path or trailing slash (http only when NODE_ENV is development or test)'
			);
	}

	const matomoUrl = get('MATOMO_URL');
	const matomoSiteId = get('MATOMO_SITE_ID');
	if (Boolean(matomoUrl) !== Boolean(matomoSiteId))
		errors.push('MATOMO_URL and MATOMO_SITE_ID must be set together');
	if (matomoUrl) {
		const url = parseUrl(matomoUrl);
		if (url?.protocol !== 'https:' || !url.pathname.endsWith('/') || url.search || url.hash)
			errors.push('MATOMO_URL must be an https URL with a trailing slash');
	}
	if (matomoSiteId && !/^[1-9]\d*$/.test(matomoSiteId))
		errors.push('MATOMO_SITE_ID must be a positive integer');

	// Write-back is switched on explicitly rather than inferred from the key being set: a key dropped from a
	// Secret by mistake must stop the app with this message, not quietly turn write-back off.
	let writeBack: ServerConfig['writeBack'];
	const writeBackRaw = get('WRITE_BACK_ENABLED').toLowerCase();
	if (writeBackRaw === 'true') {
		const credentialKey = get('WRITE_CREDENTIAL_KEY');
		if (!credentialKey) {
			errors.push('WRITE_CREDENTIAL_KEY is required when WRITE_BACK_ENABLED is true');
		} else if (credentialKey.length < MIN_SECRET_LENGTH) {
			errors.push(`WRITE_CREDENTIAL_KEY must be at least ${MIN_SECRET_LENGTH} characters`);
		} else if (credentialKey === authSecret) {
			errors.push('WRITE_CREDENTIAL_KEY must not be the same as BETTER_AUTH_SECRET');
		} else {
			writeBack = { credentialKey };
		}
	} else if (writeBackRaw && writeBackRaw !== 'false') {
		errors.push('WRITE_BACK_ENABLED must be true or false');
	}

	let writeResolveDelayMs = integer('WRITE_RESOLVE_DELAY_MS', 0) ?? DEFAULT_WRITE_RESOLVE_DELAY_MS;
	if (writeResolveDelayMs > MAX_WRITE_RESOLVE_DELAY_MS) {
		errors.push(`WRITE_RESOLVE_DELAY_MS must be at most ${MAX_WRITE_RESOLVE_DELAY_MS}`);
		writeResolveDelayMs = DEFAULT_WRITE_RESOLVE_DELAY_MS;
	}

	const leaseSeconds = integer('ETL_LEASE_SECONDS', 10) ?? 60;

	return {
		errors,
		config: {
			databaseUrl,
			origin,
			authSecret,
			adminEmails,
			metricsToken: metricsToken || undefined,
			oidc: {
				issuerUrl,
				clientId,
				clientSecret: get('OIDC_CLIENT_SECRET') || undefined,
				scopes: (get('OIDC_SCOPES') || DEFAULT_SCOPES).split(/\s+/)
			},
			db: { poolMax, idleTimeoutSeconds, connectTimeoutSeconds, ssl, prepare },
			security: { cspMode, hstsMaxAgeSeconds },
			brapiCorsOrigins,
			writeBack,
			writeResolveDelayMs,
			matomo: matomoUrl && matomoSiteId ? { url: matomoUrl, siteId: matomoSiteId } : undefined,
			proxy: { xffDepth },
			http: { headersTimeoutSeconds, totalTimeoutSeconds },
			etl: {
				concurrency: integer('ETL_CONCURRENCY', 1) ?? 1,
				leaseSeconds,
				pollSeconds: integer('ETL_POLL_SECONDS', 1) ?? 5,
				maxAttempts: integer('ETL_MAX_ATTEMPTS', 1) ?? 3,
				retryDelaySeconds: integer('ETL_RETRY_DELAY_SECONDS', 0) ?? 30,
				shutdownTimeoutSeconds: integer('ETL_SHUTDOWN_TIMEOUT', 0) ?? 60
			}
		}
	};
}

export function formatEnvErrors(errors: string[]): string {
	return `Invalid server configuration (${errors.length} problem${errors.length === 1 ? '' : 's'}):\n${errors
		.map((e) => `  - ${e}`)
		.join('\n')}`;
}
