import { sql } from 'drizzle-orm';
import {
	check,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid
} from 'drizzle-orm/pg-core';
import { user } from './auth/schema';
import { roCrateStaging } from './staging/schema';

/**
 * The GitLab credential MIRA commits into an ARC with (docs/adr/0007-write-back-observations.md
 * section 8, docs/write-back-plan.md W4): today a project service account's personal access token,
 * stored by a Maintainer of the ARC on the ARC page.
 *
 * - `secret_encrypted` is better-auth's `symmetricEncrypt` under `WRITE_CREDENTIAL_KEY` (never
 *   `BETTER_AUTH_SECRET`). It is never returned to anyone; the page shows the bot and the expiry.
 * - One active row per ARC (`removed_at is null`, unique). Replacing or removing a credential sets
 *   `removed_at` and clears the secret, so the rows that stay say who stored which bot and when.
 * - `validated_at` and `last_error` are the last readiness check's outcome (W4), for the page and W8.
 */
export const arcWriteCredential = pgTable(
	'arc_write_credential',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		arcId: integer('arc_id')
			.notNull()
			.references(() => roCrateStaging.arcId, { onDelete: 'cascade' }),
		kind: text('kind').notNull().default('project_service_account'),
		secretEncrypted: text('secret_encrypted'),
		botUserId: integer('bot_user_id').notNull(),
		botUsername: text('bot_username').notNull(),
		botName: text('bot_name'),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		scopes: text('scopes').array().notNull(),
		createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
		validatedAt: timestamp('validated_at', { withTimezone: true }),
		lastError: text('last_error'),
		removedAt: timestamp('removed_at', { withTimezone: true }),
		removedBy: text('removed_by').references(() => user.id, { onDelete: 'set null' })
	},
	(table) => [
		uniqueIndex('arc_write_credential_one_active_per_arc')
			.on(table.arcId)
			.where(sql`${table.removedAt} is null`),
		index('arc_write_credential_arc_id_idx').on(table.arcId),
		check('arc_write_credential_kind_check', sql`${table.kind} in ('project_service_account')`),
		// an active row always has its secret; a removed one never keeps it
		check(
			'arc_write_credential_secret_check',
			sql`(${table.removedAt} is null) = (${table.secretEncrypted} is not null)`
		)
	]
);
