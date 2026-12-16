<script lang="ts">
	import { untrack } from 'svelte';
	import { page } from '$app/state';
	import { sendPageView } from '$lib/page-views';
	import './layout.css';
	import favicon from '$lib/assets/mira-favicon.png';
	import Header from '$lib/components/layout/Header.svelte';

	let { children, data } = $props();

	// Not afterNavigate: on the first load SvelteKit can call it before this layout has registered, and
	// that page view is lost. Deriveds, so that a reload of the data or a new query string does not count.
	const routeId = $derived(page.route.id);
	const path = $derived(page.url.pathname);
	$effect(() => {
		void path; // /arcs/a to /arcs/b is the same route but a new view
		const id = routeId;
		untrack(() => {
			if (data.pageViews && id) sendPageView(data.pageViews, id);
		});
	});
</script>

<svelte:head><link rel="icon" href={favicon} /></svelte:head>

<div class="min-h-screen bg-base-200">
	<Header />
	{@render children()}
</div>
