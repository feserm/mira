import { jsonb, pgTable, text } from 'drizzle-orm/pg-core';

export const userDashboards = pgTable('user_dashboards', {
	userId: text('user_id').primaryKey(),
	// untrusted: every read goes through parseDashboard (src/lib/dashboard/document.ts, ADR 0006)
	layout: jsonb('layout').$type<unknown>().notNull().default([])
});
