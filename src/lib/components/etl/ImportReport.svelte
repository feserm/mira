<script lang="ts">
	import type { ImportReport } from '$lib/types/etl';

	/** What the last Transform made of the ARC's data files (see etl/observations.ts). */
	let { report }: { report: ImportReport } = $props();

	const matched = (f: ImportReport['dataFiles'][number]) =>
		f.matchedBy.rowSelector + f.matchedBy.sampleName + f.matchedBy.sampleNameWithoutToken;
	const skipped = (f: ImportReport['dataFiles'][number]) =>
		f.skippedRows.reduce((sum, s) => sum + s.count, 0);
	const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
	const assayOf = (path: string) => path.match(/^assays\/([^/]+)\//)?.[1] ?? path;
</script>

<div class="mt-4 rounded-box border border-base-300 bg-base-200/40 p-4 text-sm">
	<h3 class="font-medium">Observations</h3>
	<p class="mt-1 text-xs text-base-content/60">
		{report.observations} observations of {report.variables} variables from
		{report.dataFiles.length} data files described by the datamaps.
	</p>

	{#if report.warnings.length}
		<ul class="mt-3 flex flex-col gap-1">
			{#each report.warnings as warning, i (i)}
				<li class="text-xs text-warning">{warning}</li>
			{/each}
		</ul>
	{/if}

	{#if report.dataFiles.length}
		<ul class="mt-3 flex flex-col gap-3">
			{#each report.dataFiles as file (file.path)}
				<li>
					<div class="flex flex-wrap items-baseline gap-x-2">
						<span class="font-medium">{assayOf(file.path)}</span>
						<span class="text-xs break-all text-base-content/50" title={file.path}>
							{fileName(file.path)}
						</span>
					</div>
					{#if file.error}
						<p class="text-xs text-error">Not imported: {file.error}</p>
					{:else}
						<p class="text-xs text-base-content/70">
							{file.observations} observations; {matched(file)} of {file.rows} rows placed on an observation
							unit{#if file.matchedBy.sampleNameWithoutToken}
								({file.matchedBy.sampleNameWithoutToken} only by leaving out "{file.droppedToken}"
								from the sample name){/if}{#if skipped(file)}, {skipped(file)} skipped{/if}.
						</p>
						{#if file.skippedRows.length || file.warnings.length}
							<ul class="mt-1 ml-4 list-disc text-xs">
								{#each file.skippedRows as skip (skip.reason)}
									<li class="text-warning">
										{skip.count} rows skipped: {skip.reason}
										{#if skip.examples.length}(e.g. {skip.examples.join(', ')}){/if}
									</li>
								{/each}
								{#each file.warnings as warning, i (i)}
									<li class="text-warning">{warning}</li>
								{/each}
							</ul>
						{/if}
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</div>
