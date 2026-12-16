<script lang="ts">
	import { deserialize } from '$app/forms';
	import type { PageProps } from './$types';
	import { IconCheck, IconPencil, IconPlus, IconRestore } from '@tabler/icons-svelte-runes';
	import DashboardGrid from '$lib/components/dashboard/DashboardGrid.svelte';
	import UserStats from '$lib/components/dashboard/UserStats.svelte';
	import ResponseTimes from '$lib/components/dashboard/ResponseTimes.svelte';
	import ActiveServers from '$lib/components/dashboard/ActiveServers.svelte';
	import EndpointPopularity from '$lib/components/dashboard/EndpointPopularity.svelte';
	import RequestChart from '$lib/components/dashboard/RequestChart.svelte';
	import ServerStats from '$lib/components/dashboard/ServerStats.svelte';
	import { compactUp, findSpace } from '$lib/dashboard/layout';
	import {
		MAX_ITEMS,
		availableWidgets,
		defaultLayout,
		type DashboardLayoutItem,
		type WidgetDefinition
	} from '$lib/dashboard/widgets';

	let { data }: PageProps = $props();

	// The layout on screen is this page's own from here on: a later load (`?server=`) must not undo an edit
	// that is still waiting to be saved.
	const initialLayout = () => data.layout;
	let items = $state.raw<DashboardLayoutItem[]>(initialLayout());
	let editing = $state(false);
	let confirmingReset = $state(false);
	let saveFailed = $state(false);

	// Saving: one second after the last change, flushed when the tab is hidden. A failed save keeps the
	// layout on screen and says so; it is not retried by itself.
	const SAVE_DELAY_MS = 1000;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	let unsaved = false;
	let saving = Promise.resolve();

	function changed(next: DashboardLayoutItem[]) {
		items = next;
		unsaved = true;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => save(), SAVE_DELAY_MS);
	}

	function save({ keepalive = false } = {}) {
		clearTimeout(saveTimer);
		if (!unsaved) return saving;
		unsaved = false;
		const body = new FormData();
		body.append('layout', JSON.stringify(items));
		// one save at a time, in order, so an older layout never lands after a newer one
		saving = saving.then(async () => {
			try {
				const response = await fetch('?/saveLayout', {
					method: 'POST',
					body,
					keepalive,
					headers: { accept: 'application/json' }
				});
				// an action answers 200 with { type: 'failure' } for fail(): the type is what counts
				const result = deserialize(await response.text());
				if (!response.ok || result.type !== 'success') throw new Error(`save: ${result.type}`);
				saveFailed = false;
			} catch {
				unsaved = true;
				saveFailed = true;
			}
		});
		return saving;
	}

	function retry() {
		unsaved = true;
		save();
	}

	function flushOnHide() {
		if (document.visibilityState === 'hidden' && unsaved) save({ keepalive: true });
	}

	function add(widget: WidgetDefinition) {
		const id = `${widget.type}-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
		const at = findSpace(items, widget.w, widget.h);
		changed(compactUp([...items, { id, type: widget.type, ...at, w: widget.w, h: widget.h }]));
		(document.activeElement as HTMLElement | null)?.blur(); // closes the add menu
	}

	function reset() {
		confirmingReset = false;
		changed(defaultLayout(data.admin ?? false));
		save();
	}
</script>

<svelte:head><title>Dashboard · Mira</title></svelte:head>
<svelte:document onvisibilitychange={flushOnHide} />

{#if !data.authenticated}
	<div class="mx-auto max-w-2xl px-4 py-20 text-center sm:px-6">
		<p class="text-sm font-medium tracking-wide text-primary uppercase">Workspace overview</p>
		<h1 class="mt-3 text-3xl font-bold tracking-tight">Your dashboard awaits</h1>
		<p class="mt-3 text-base-content/60">Log in to arrange and save your workspace widgets.</p>
	</div>
{:else}
	{@const analytics = data.analytics}
	<div class="mx-auto max-w-full pb-24">
		{#if data.arcNotice}
			<div class="mx-2 mt-2 alert alert-warning" role="status">{data.arcNotice}</div>
		{/if}
		{#if saveFailed}
			<div class="mx-2 mt-2 alert alert-error" role="alert">
				<span>Your layout could not be saved.</span>
				<button class="btn btn-sm" onclick={retry}>Try again</button>
			</div>
		{/if}

		<DashboardGrid {items} {editing} onchange={changed}>
			{#snippet tile(item)}
				{#if item.type === 'EndpointPopularity'}
					<EndpointPopularity endpoints={analytics?.endpointPopularity ?? []} />
				{:else if item.type === 'RequestChart'}
					<RequestChart dailyRequests={analytics?.dailyRequests ?? []} />
				{:else if item.type === 'ResponseTimes'}
					<ResponseTimes
						endpoints={analytics?.responseTimes ?? []}
						medianResponseTimeMs={analytics?.medianResponseTimeMs ?? 0}
					/>
				{:else if item.type === 'UserStats'}
					<UserStats users={data.users ?? []} />
				{:else if item.type === 'ActiveServers'}
					<ActiveServers servers={data.servers ?? []} />
				{:else if item.type === 'ServerStats'}
					<ServerStats
						counts={data.brapiTableCounts ?? []}
						servers={data.servers ?? []}
						selectedServerId={data.selectedServerId}
					/>
				{/if}
			{/snippet}
		</DashboardGrid>
	</div>

	<!-- no edit mode below md: there the dashboard is a plain list -->
	<div class="fixed right-6 bottom-6 z-40 flex items-center gap-3 max-md:hidden">
		{#if editing}
			<button
				class="btn btn-circle btn-lg"
				aria-label="Reset to default"
				title="Reset to default"
				onclick={() => (confirmingReset = true)}
			>
				<IconRestore size={24} />
			</button>
			<div class="dropdown dropdown-end dropdown-top">
				<button
					class="btn btn-circle btn-lg"
					aria-label="Add widget"
					title={items.length >= MAX_ITEMS ? `At most ${MAX_ITEMS} widgets` : 'Add widget'}
					disabled={items.length >= MAX_ITEMS}
				>
					<IconPlus size={24} />
				</button>
				<ul class="menu dropdown-content z-1 mb-3 w-56 rounded-box bg-base-100 p-2 shadow-lg">
					<li class="menu-title">Add widget</li>
					{#each availableWidgets(data.admin ?? false) as widget (widget.type)}
						<li><button onclick={() => add(widget)}>{widget.label}</button></li>
					{/each}
				</ul>
			</div>
		{/if}
		<button
			class="btn btn-circle btn-lg btn-primary"
			aria-label={editing ? 'Done' : 'Edit dashboard'}
			title={editing ? 'Done' : 'Edit dashboard'}
			onclick={() => {
				editing = !editing;
				if (!editing) save();
			}}
		>
			{#if editing}<IconCheck size={24} />{:else}<IconPencil size={24} />{/if}
		</button>
	</div>

	{#if confirmingReset}
		<dialog
			class="modal"
			aria-labelledby="reset-title"
			{@attach (dialog) => dialog.showModal()}
			onclose={() => (confirmingReset = false)}
		>
			<div class="modal-box">
				<h2 id="reset-title" class="text-lg font-bold">Reset the dashboard?</h2>
				<p class="py-4">The default widgets replace your layout. This cannot be undone.</p>
				<div class="modal-action">
					<button class="btn" onclick={() => (confirmingReset = false)}>Cancel</button>
					<button class="btn btn-primary" onclick={reset}>Reset</button>
				</div>
			</div>
		</dialog>
	{/if}
{/if}
