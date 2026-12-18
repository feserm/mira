import { describe, expect, it } from 'vitest';
import { formatEnvErrors, validateEnv } from './env-schema';

const valid = {
	DATABASE_URL: 'postgres://u:p@localhost:5432/db',
	ORIGIN: 'https://mira.example.org',
	BETTER_AUTH_SECRET: 'x'.repeat(32),
	OIDC_ISSUER_URL: 'https://git.example.org',
	OIDC_CLIENT_ID: 'client'
};

describe('validateEnv', () => {
	it('accepts a minimal valid environment and applies defaults', () => {
		const { config, errors } = validateEnv(valid);
		expect(errors).toEqual([]);
		expect(config.db.poolMax).toBe(10);
		expect(config.db.ssl).toBeUndefined();
		expect(config.oidc.clientSecret).toBeUndefined();
		expect(config.oidc.scopes).toEqual(['openid', 'profile', 'email']);
	});

	it('parses ADMIN_EMAILS as a trimmed, lower-cased list, empty by default', () => {
		expect(validateEnv(valid).config.adminEmails).toEqual([]);
		const { config, errors } = validateEnv({
			...valid,
			ADMIN_EMAILS: ' Admin@Example.org , ops@example.org,, '
		});
		expect(errors).toEqual([]);
		expect(config.adminEmails).toEqual(['admin@example.org', 'ops@example.org']);
	});

	it('rejects an ADMIN_EMAILS entry that is not an e-mail address, without echoing it', () => {
		const { errors } = validateEnv({ ...valid, ADMIN_EMAILS: 'admin@example.org, not-an-email' });
		expect(errors).toEqual(['ADMIN_EMAILS must be a comma separated list of e-mail addresses']);
	});

	it('METRICS_TOKEN is optional, needs 32 characters, and is never echoed', () => {
		expect(validateEnv(valid).config.metricsToken).toBeUndefined();
		expect(validateEnv({ ...valid, METRICS_TOKEN: '  ' }).config.metricsToken).toBeUndefined();
		const ok = validateEnv({ ...valid, METRICS_TOKEN: ' ' + 'm'.repeat(40) + ' ' });
		expect(ok.errors).toEqual([]);
		expect(ok.config.metricsToken).toBe('m'.repeat(40));
		const short = validateEnv({ ...valid, METRICS_TOKEN: 'short-secret' });
		expect(short.errors).toEqual(['METRICS_TOKEN must be at least 32 characters']);
		expect(JSON.stringify(short.errors)).not.toContain('short-secret');
	});

	it('write-back is off by default; WRITE_BACK_ENABLED=true requires its own key, never echoed', () => {
		expect(validateEnv(valid).config.writeBack).toBeUndefined();
		// a key alone does not switch it on
		const keyOnly = validateEnv({ ...valid, WRITE_CREDENTIAL_KEY: 'w'.repeat(40) });
		expect(keyOnly.errors).toEqual([]);
		expect(keyOnly.config.writeBack).toBeUndefined();

		const on = validateEnv({
			...valid,
			WRITE_BACK_ENABLED: 'TRUE',
			WRITE_CREDENTIAL_KEY: 'w'.repeat(40)
		});
		expect(on.errors).toEqual([]);
		expect(on.config.writeBack).toEqual({ credentialKey: 'w'.repeat(40) });

		expect(validateEnv({ ...valid, WRITE_BACK_ENABLED: 'true' }).errors).toEqual([
			'WRITE_CREDENTIAL_KEY is required when WRITE_BACK_ENABLED is true'
		]);
		const short = validateEnv({
			...valid,
			WRITE_BACK_ENABLED: 'true',
			WRITE_CREDENTIAL_KEY: 'short-write-key'
		});
		expect(short.errors).toEqual(['WRITE_CREDENTIAL_KEY must be at least 32 characters']);
		expect(JSON.stringify(short)).not.toContain('short-write-key');
		const same = validateEnv({
			...valid,
			WRITE_BACK_ENABLED: 'true',
			WRITE_CREDENTIAL_KEY: valid.BETTER_AUTH_SECRET
		});
		expect(same.errors).toEqual([
			'WRITE_CREDENTIAL_KEY must not be the same as BETTER_AUTH_SECRET'
		]);
		expect(same.config.writeBack).toBeUndefined();
		expect(validateEnv({ ...valid, WRITE_BACK_ENABLED: 'yes' }).errors).toEqual([
			'WRITE_BACK_ENABLED must be true or false'
		]);
	});

	it('CSP_MODE defaults to report-only, and takes enforce, report-only or off', () => {
		expect(validateEnv(valid).config.security.cspMode).toBe('report-only');
		for (const mode of ['enforce', 'report-only', 'off'])
			expect(
				validateEnv({ ...valid, CSP_MODE: ` ${mode.toUpperCase()} ` }).config.security.cspMode
			).toBe(mode);
		expect(validateEnv({ ...valid, CSP_MODE: 'strict' }).errors).toEqual([
			'CSP_MODE must be one of: enforce, report-only, off'
		]);
	});

	it('BRAPI_CORS_ORIGINS defaults to GridScore, takes a list of exact origins, and none', () => {
		expect(validateEnv(valid).config.brapiCorsOrigins).toEqual(['https://gridscore.hutton.ac.uk']);
		const list = validateEnv({
			...valid,
			BRAPI_CORS_ORIGINS: ' https://gridscore.hutton.ac.uk , https://field.example.org:8443,'
		});
		expect(list.errors).toEqual([]);
		expect(list.config.brapiCorsOrigins).toEqual([
			'https://gridscore.hutton.ac.uk',
			'https://field.example.org:8443'
		]);
		expect(validateEnv({ ...valid, BRAPI_CORS_ORIGINS: 'None' }).config.brapiCorsOrigins).toEqual(
			[]
		);
		// http only for local development
		const local = { ...valid, BRAPI_CORS_ORIGINS: 'http://localhost:8080' };
		expect(validateEnv({ ...local, NODE_ENV: 'development' }).errors).toEqual([]);
		expect(validateEnv(local).errors).toHaveLength(1);
	});

	it('WRITE_RESOLVE_DELAY_MS defaults to 1000 ms, takes 0 to 10000, and rejects the rest', () => {
		expect(validateEnv(valid).config.writeResolveDelayMs).toBe(1000);
		expect(validateEnv({ ...valid, WRITE_RESOLVE_DELAY_MS: '0' }).config.writeResolveDelayMs).toBe(
			0
		);
		const max = validateEnv({ ...valid, WRITE_RESOLVE_DELAY_MS: '10000' });
		expect(max.errors).toEqual([]);
		expect(max.config.writeResolveDelayMs).toBe(10_000);
		for (const bad of ['-1', '1.5', 'soon', '10001']) {
			const { errors } = validateEnv({ ...valid, WRITE_RESOLVE_DELAY_MS: bad });
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatch(/^WRITE_RESOLVE_DELAY_MS must be/);
		}
	});

	it.each([
		['a wildcard', '*'],
		['a wildcard host', 'https://*.hutton.ac.uk'],
		['a trailing slash', 'https://gridscore.hutton.ac.uk/'],
		['a path', 'https://gridscore.hutton.ac.uk/app'],
		['upper case', 'https://GridScore.hutton.ac.uk'],
		['the default port spelled out', 'https://gridscore.hutton.ac.uk:443'],
		['no scheme', 'gridscore.hutton.ac.uk'],
		['the null origin', 'null'],
		['another scheme', 'ftp://gridscore.hutton.ac.uk'],
		['only commas', ',,'],
		['one bad entry among good ones', 'https://gridscore.hutton.ac.uk, https://x.org/']
	])('rejects BRAPI_CORS_ORIGINS with %s, without echoing it', (_name, value) => {
		const { errors } = validateEnv({ ...valid, BRAPI_CORS_ORIGINS: value });
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatch(/^BRAPI_CORS_ORIGINS must be/);
		if (value !== ',,') expect(errors[0]).not.toContain(value);
	});

	it('takes MATOMO_URL and MATOMO_SITE_ID together or not at all', () => {
		const url = 'https://stats.example.org/matomo/';
		expect(validateEnv(valid).config.matomo).toBeUndefined();
		const ok = validateEnv({ ...valid, MATOMO_URL: url, MATOMO_SITE_ID: '3' });
		expect(ok.errors).toEqual([]);
		expect(ok.config.matomo).toEqual({ url, siteId: '3' });
		expect(validateEnv({ ...valid, MATOMO_URL: url }).errors).toHaveLength(1);
		expect(
			validateEnv({ ...valid, MATOMO_URL: url.slice(0, -1), MATOMO_SITE_ID: '0' }).errors
		).toHaveLength(2);
	});

	it('HSTS_MAX_AGE defaults to 180 days, and 0 turns the header off', () => {
		expect(validateEnv(valid).config.security.hstsMaxAgeSeconds).toBe(15_552_000);
		expect(validateEnv({ ...valid, HSTS_MAX_AGE: '0' }).config.security.hstsMaxAgeSeconds).toBe(0);
		expect(validateEnv({ ...valid, HSTS_MAX_AGE: '-1' }).errors).toEqual([
			'HSTS_MAX_AGE must be an integer >= 0'
		]);
	});

	it('XFF_DEPTH is unset by default (the header is not trusted) and must be 1 or more', () => {
		expect(validateEnv(valid).config.proxy.xffDepth).toBeUndefined();
		expect(validateEnv({ ...valid, XFF_DEPTH: '2' }).config.proxy.xffDepth).toBe(2);
		expect(validateEnv({ ...valid, XFF_DEPTH: '0' }).errors).toEqual([
			'XFF_DEPTH must be an integer >= 1'
		]);
	});

	it('parses optional settings', () => {
		const { config, errors } = validateEnv({
			...valid,
			OIDC_CLIENT_SECRET: 's',
			OIDC_SCOPES: 'openid  read_api',
			DB_POOL_MAX: '4',
			DB_IDLE_TIMEOUT: '30',
			DB_CONNECT_TIMEOUT: '5',
			DB_SSL: 'verify-full'
		});
		expect(errors).toEqual([]);
		expect(config.oidc.scopes).toEqual(['openid', 'read_api']);
		expect(config.db).toEqual({
			poolMax: 4,
			idleTimeoutSeconds: 30,
			connectTimeoutSeconds: 5,
			ssl: 'verify-full',
			prepare: true
		});
	});

	it('defaults the timeouts and the ETL worker settings', () => {
		const { config, errors } = validateEnv(valid);
		expect(errors).toEqual([]);
		expect(config.http).toEqual({ headersTimeoutSeconds: 30, totalTimeoutSeconds: 300 });
		expect(config.etl).toEqual({
			concurrency: 1,
			leaseSeconds: 60,
			pollSeconds: 5,
			maxAttempts: 3,
			retryDelaySeconds: 30,
			shutdownTimeoutSeconds: 60
		});
	});

	it('parses the timeout and ETL worker settings', () => {
		const { config, errors } = validateEnv({
			...valid,
			HTTP_HEADERS_TIMEOUT: '5',
			HTTP_TIMEOUT: '20',
			ETL_CONCURRENCY: '3',
			ETL_LEASE_SECONDS: '30',
			ETL_POLL_SECONDS: '2',
			ETL_MAX_ATTEMPTS: '1',
			ETL_RETRY_DELAY_SECONDS: '0',
			ETL_SHUTDOWN_TIMEOUT: '10'
		});
		expect(errors).toEqual([]);
		expect(config.http).toEqual({ headersTimeoutSeconds: 5, totalTimeoutSeconds: 20 });
		expect(config.etl.concurrency).toBe(3);
		expect(config.etl.leaseSeconds).toBe(30);
		expect(config.etl.retryDelaySeconds).toBe(0);
	});

	it('rejects bad timeout and ETL worker settings, naming the variable', () => {
		const { errors } = validateEnv({
			...valid,
			HTTP_HEADERS_TIMEOUT: '60',
			HTTP_TIMEOUT: '10',
			ETL_CONCURRENCY: '0',
			ETL_LEASE_SECONDS: '5',
			ETL_MAX_ATTEMPTS: 'many'
		});
		for (const name of [
			'HTTP_HEADERS_TIMEOUT',
			'ETL_CONCURRENCY',
			'ETL_LEASE_SECONDS',
			'ETL_MAX_ATTEMPTS'
		]) {
			expect(errors.some((e) => e.startsWith(name))).toBe(true);
		}
	});

	it('maps DB_SSL=true to require and false to off', () => {
		expect(validateEnv({ ...valid, DB_SSL: 'true' }).config.db.ssl).toBe('require');
		expect(validateEnv({ ...valid, DB_SSL: 'false' }).config.db.ssl).toBeUndefined();
	});

	it('keeps prepared statements on unless DB_PREPARE=false', () => {
		expect(validateEnv(valid).config.db.prepare).toBe(true);
		expect(validateEnv({ ...valid, DB_PREPARE: 'true' }).config.db.prepare).toBe(true);
		expect(validateEnv({ ...valid, DB_PREPARE: 'false' }).config.db.prepare).toBe(false);
		const { errors } = validateEnv({ ...valid, DB_PREPARE: 'off' });
		expect(errors).toEqual(['DB_PREPARE must be true or false']);
	});

	it('reports every missing required variable at once', () => {
		const { errors } = validateEnv({});
		expect(errors).toHaveLength(5);
		for (const name of [
			'DATABASE_URL',
			'ORIGIN',
			'BETTER_AUTH_SECRET',
			'OIDC_ISSUER_URL',
			'OIDC_CLIENT_ID'
		]) {
			expect(errors.some((e) => e.startsWith(name))).toBe(true);
		}
	});

	it('rejects a short secret without echoing it', () => {
		const secret = 'short-secret-value';
		const { errors } = validateEnv({ ...valid, BETTER_AUTH_SECRET: secret });
		expect(errors).toHaveLength(1);
		expect(formatEnvErrors(errors)).not.toContain(secret);
	});

	it('requires https ORIGIN outside development/test', () => {
		const http = { ...valid, ORIGIN: 'http://mira.example.org' };
		expect(validateEnv(http).errors).toHaveLength(1);
		expect(validateEnv({ ...http, NODE_ENV: 'production' }).errors).toHaveLength(1);
		expect(validateEnv({ ...http, NODE_ENV: 'development' }).errors).toEqual([]);
		expect(validateEnv({ ...http, NODE_ENV: 'test' }).errors).toEqual([]);
	});

	it('rejects malformed ORIGIN values', () => {
		expect(validateEnv({ ...valid, ORIGIN: 'not a url' }).errors).toHaveLength(1);
		expect(validateEnv({ ...valid, ORIGIN: 'https://mira.example.org/' }).errors).toHaveLength(1);
		expect(validateEnv({ ...valid, ORIGIN: 'https://mira.example.org/app' }).errors).toHaveLength(
			1
		);
	});

	it('rejects malformed OIDC_ISSUER_URL values', () => {
		for (const OIDC_ISSUER_URL of [
			'nope',
			'https://git.example.org/',
			'https://git.example.org/.well-known/openid-configuration'
		]) {
			expect(validateEnv({ ...valid, OIDC_ISSUER_URL }).errors).toHaveLength(1);
		}
	});

	it('rejects a non-postgres DATABASE_URL and bad numeric/ssl settings', () => {
		const { errors } = validateEnv({
			...valid,
			DATABASE_URL: 'mysql://localhost/db',
			DB_POOL_MAX: '0',
			DB_IDLE_TIMEOUT: 'abc',
			DB_CONNECT_TIMEOUT: '1.5',
			DB_SSL: 'maybe'
		});
		expect(errors).toHaveLength(5);
	});
});
