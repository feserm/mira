import { fail } from '@sveltejs/kit';
import { isAdmin } from '$lib/server/auth-guard';
import { eq, sql } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { account, user, userDashboards } from '$lib/server/db/schema';
import { getDashboardAnalytics } from '$lib/server/db/request-analytics';
import { getBrapiTableCounts } from '$lib/server/db/brapi-analytics';
import { accessibleArcs } from '$lib/server/dashboard-access';
import { parseDashboard, serialiseDashboard } from '$lib/dashboard/document';
import { defaultLayout } from '$lib/dashboard/widgets';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	// Anonymous visitors get the landing text; every signed-in user gets the dashboard. Only the
	// admin-only widgets (the user list) are for admins: their data is not loaded for anyone else.
	if (!locals.user) return { layout: defaultLayout(false), authenticated: false };
	const admin = isAdmin(locals);

	const rawServerId = url.searchParams.get('server');
	const requestedServerId = rawServerId === null ? undefined : Number(rawServerId);
	const selectedServerId =
		requestedServerId !== undefined && Number.isInteger(requestedServerId)
			? requestedServerId
			: undefined;

	// The ARC list and the table counts cover only the ARCs this viewer can read on PLANTdataHUB.
	// Request metrics are about the server's traffic and are not filtered (the endpoint list holds
	// route patterns, never repo slugs).
	const { arcs: servers, notice: arcNotice } = await accessibleArcs(locals.user.id);
	// `?server=` narrows the counts to one ARC, but only one the viewer can read.
	const selected = servers.find((s) => s.id === selectedServerId)?.id;
	const countedArcIds = selected !== undefined ? [selected] : servers.map((s) => s.id);

	const [[dashboard], [analytics, brapiTableCounts, users]] = await Promise.all([
		db.select().from(userDashboards).where(eq(userDashboards.userId, locals.user.id)),
		Promise.all([
			getDashboardAnalytics(),
			getBrapiTableCounts(countedArcIds),
			admin
				? db
						.select({
							id: user.id,
							name: user.name,
							email: user.email,
							role: user.role,
							lastAccountUpdate: sql<Date | null>`max(${account.updatedAt})`
						})
						.from(user)
						.leftJoin(account, eq(account.userId, user.id))
						.groupBy(user.id)
						.orderBy(user.name)
				: Promise.resolve([])
		])
	]);

	return {
		// repaired on every read, never written back (ADR 0006)
		layout: dashboard ? parseDashboard(dashboard.layout, { admin }).items : defaultLayout(admin),
		admin,
		authenticated: true,
		analytics,
		brapiTableCounts,
		selectedServerId: selected ?? null,
		servers,
		arcNotice,
		users
	};
};

export const actions: Actions = {
	saveLayout: async ({ request, locals }) => {
		if (!locals.user) return fail(401, { success: false, message: 'Not signed in' });

		const rawLayout = (await request.formData()).get('layout');
		let parsed: unknown;
		try {
			parsed = typeof rawLayout === 'string' ? JSON.parse(rawLayout) : undefined;
		} catch {
			parsed = undefined;
		}
		const result = serialiseDashboard(parsed, { admin: isAdmin(locals) });
		if (!result.ok) {
			return fail(422, {
				success: false,
				field: result.field,
				message: `${result.field} ${result.message}`
			});
		}

		const layout = result.document;
		await db.insert(userDashboards).values({ userId: locals.user.id, layout }).onConflictDoUpdate({
			target: userDashboards.userId,
			set: { layout }
		});

		return { success: true };
	}
};
