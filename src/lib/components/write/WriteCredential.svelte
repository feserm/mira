<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import type { WriteBackPanel } from '$lib/types/write-back';

	let { panel }: { panel: WriteBackPanel } = $props();

	let submitting = $state(false);
	let confirmRemove = $state(false);

	let bot = $derived(
		panel.credential ? (panel.credential.botName ?? panel.credential.botUsername) : null
	);

	function formatDate(iso: string) {
		return new Date(iso).toLocaleDateString(undefined, {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}

	function formatTime(iso: string) {
		return new Date(iso).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit'
		});
	}

	/** Clears the token field after every answer, also a refused one: it is never kept on the page. */
	const submit: SubmitFunction = () => {
		submitting = true;
		return async ({ formElement, update }) => {
			await update();
			formElement.reset();
			submitting = false;
			confirmRemove = false;
		};
	};
</script>

<section aria-labelledby="write-back-heading">
	<div class="flex flex-wrap items-start justify-between gap-2">
		<div class="min-w-0">
			<h2 id="write-back-heading" class="font-medium">Write-back</h2>
			<p class="mt-1 text-xs text-base-content/50">
				Lets GridScore and other BrAPI clients write observations into this ARC, committed by a
				service account of the project.
			</p>
		</div>
		{#if panel.enabled && panel.imported}
			{#if panel.state === 'ready'}
				<span class="badge badge-success">Ready</span>
			{:else if panel.state === 'unavailable'}
				<span class="badge badge-warning">Not checked</span>
			{:else}
				<span class="badge badge-ghost">Not ready</span>
			{/if}
		{/if}
	</div>

	{#if !panel.enabled}
		<p class="mt-2 text-sm text-base-content/70">
			Writing into ARCs is not switched on for this MIRA server.
		</p>
	{:else if !panel.imported}
		<p class="mt-2 text-sm text-base-content/70">
			Import this ARC once before setting up write-back.
		</p>
	{:else}
		{#if bot && panel.credential}
			<p class="mt-2 text-sm">
				Commits as <span class="font-medium">{bot}</span>; the token is valid until
				{formatDate(panel.credential.expiresAt)}{#if panel.expiresInDays !== null}
					({panel.expiresInDays} days){/if}.
				{#if panel.branch}Pushes to <code>{panel.branch}</code>.{/if}
			</p>
		{/if}
		{#if panel.warning}
			<p class="mt-2 text-sm text-warning">{panel.warning}</p>
		{/if}
		{#if panel.message}
			<div class="mt-2 text-sm">
				<p class={panel.state === 'unavailable' ? 'text-warning' : 'text-error'}>
					{panel.message}
				</p>
				{#if panel.fix}
					<p class="mt-1"><span class="font-medium">Fix:</span> {panel.fix}</p>
				{/if}
			</div>
		{/if}

		{#if panel.reimport}
			{@const r = panel.reimport}
			<div class="mt-2 text-sm" role={r.state === 'failed' ? 'alert' : 'status'}>
				<p class={r.state === 'failed' ? 'text-error' : ''}>
					Last write: commit <code>{r.commit.slice(0, 8)}</code> ({formatTime(r.since)}).
					{#if r.state === 'waiting'}
						<span class="loading loading-xs loading-spinner" aria-hidden="true"></span>
						Waiting for PLANTdataHUB to rebuild the ARC's RO-Crate; MIRA then imports it.
					{:else if r.state === 'importing'}
						<span class="loading loading-xs loading-spinner" aria-hidden="true"></span>
						The RO-Crate is rebuilt; MIRA imports it once the running import has ended.
					{:else if r.state === 'done'}
						The RO-Crate was rebuilt and MIRA imports it (see the import status above); the
						observations appear in GET requests after that.
					{:else}
						Not imported automatically.
					{/if}
				</p>
				{#if r.state === 'failed' && r.message}
					<p class="mt-1">{r.message}</p>
				{/if}
			</div>
		{/if}

		{#if panel.blockedFiles.length}
			<div class="mt-2 text-sm" role="alert">
				<p class="text-error">
					MIRA stopped writing to {panel.blockedFiles.length === 1
						? 'one data file'
						: `${panel.blockedFiles.length} data files`}: a write-back commit left
					{panel.blockedFiles.length === 1 ? 'it' : 'them'} stored in git instead of Git LFS.
				</p>
				<ul class="mt-1 list-disc pl-5">
					{#each panel.blockedFiles as file (file.path)}
						<li>
							<code>{file.path}</code> (commit <code>{file.commit.slice(0, 8)}</code>, {formatDate(
								file.at
							)})
							<p class="mt-1"><span class="font-medium">Fix:</span> {file.fix}</p>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if panel.writeReport.length}
			<details class="mt-2 text-sm">
				<summary class="cursor-pointer">
					Write report: {panel.writeReport.length}
					{panel.writeReport.length === 1 ? 'entry' : 'entries'}
				</summary>
				<p class="mt-1 text-xs text-base-content/50">
					What clients posted that MIRA did not write, where it chose between several data files,
					and writes whose RO-Crate the ARC's CI did not rebuild. The same entry from a later export
					is counted, not repeated.
				</p>
				<ul class="mt-1 list-disc pl-5">
					{#each panel.writeReport as entry (`${entry.kind}:${entry.message}`)}
						<li
							class={entry.kind.endsWith('rejected') || entry.kind.startsWith('ci-')
								? 'text-error'
								: ''}
						>
							{entry.message}
							<span class="text-xs text-base-content/50">
								({formatDate(entry.lastAt)}{#if entry.count > 1}, {entry.count} times since {formatDate(
										entry.firstAt
									)}{/if})
							</span>
						</li>
					{/each}
				</ul>
			</details>
		{/if}

		{#if panel.canManage}
			<form
				method="POST"
				action="?/storeWriteCredential"
				class="mt-3 flex flex-wrap items-end gap-2"
				use:enhance={submit}
			>
				<label class="form-control min-w-64 flex-1">
					<span class="label-text text-xs">
						{bot ? 'Replace the token' : 'Access token of the project service account (scope api)'}
					</span>
					<input
						type="password"
						name="token"
						required
						maxlength="255"
						autocomplete="off"
						spellcheck="false"
						class="input-bordered input w-full input-sm"
					/>
				</label>
				<button type="submit" class="btn btn-primary btn-sm" disabled={submitting}>
					{bot ? 'Replace' : 'Store'}
				</button>
			</form>
			{#if bot}
				<form method="POST" action="?/removeWriteCredential" class="mt-2" use:enhance={submit}>
					{#if confirmRemove}
						<span class="text-sm">MIRA will no longer be able to write into this ARC.</span>
						<button type="submit" class="btn btn-error btn-xs" disabled={submitting}>Remove</button>
						<button
							type="button"
							class="btn btn-ghost btn-xs"
							onclick={() => (confirmRemove = false)}>Cancel</button
						>
					{:else}
						<button
							type="button"
							class="btn btn-ghost btn-xs"
							onclick={() => (confirmRemove = true)}
						>
							Remove the write credential
						</button>
					{/if}
				</form>
			{/if}
			<p class="mt-2 text-xs text-base-content/50">
				Stored encrypted and never shown again. Only Maintainers of this ARC can change it.
			</p>
		{/if}
	{/if}
</section>
