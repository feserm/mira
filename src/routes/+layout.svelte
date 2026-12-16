<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import { sendPageView } from '$lib/page-views';
	import './layout.css';
	import favicon from '$lib/assets/mira-favicon.png';
	import Header from '$lib/components/layout/Header.svelte';

	let { children, data } = $props();

	// Also runs once on the first load.
	afterNavigate(({ to }) => {
		if (data.pageViews && to?.route.id) sendPageView(data.pageViews, to.route.id);
	});
</script>

<svelte:head><link rel="icon" href={favicon} /></svelte:head>

<div class="min-h-screen bg-base-200">
	<Header />
	{@render children()}
</div>
