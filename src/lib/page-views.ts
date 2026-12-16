/** Page view counting with Matomo, through its HTTP API and not its script: no code from another site runs
 *  in the app (docs/security-headers.md). What is sent is the route pattern (`/arcs/[id]`), never the address,
 *  because a page URL can hold an ARC id, and nothing about the user. No cookies. */
export interface PageViewTarget {
	/** Matomo's base URL with a trailing slash. */
	url: string;
	siteId: string;
}

export function pageViewUrl(target: PageViewTarget, origin: string, routeId: string): string {
	const params = new URLSearchParams({
		idsite: target.siteId,
		rec: '1',
		apiv: '1',
		send_image: '0',
		url: origin + routeId,
		action_name: routeId
	});
	return `${target.url}matomo.php?${params}`;
}

/** Best effort: a blocked or failed request never reaches the user. Respects Do Not Track. */
export function sendPageView(target: PageViewTarget, routeId: string): void {
	if (navigator.doNotTrack === '1') return;
	fetch(pageViewUrl(target, location.origin, routeId), {
		mode: 'no-cors',
		credentials: 'omit',
		keepalive: true
	}).catch(() => {});
}
