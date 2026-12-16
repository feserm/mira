<script lang="ts">
	// Daily BrAPI requests as an ECharts line. ECharts is loaded in the browser only, from `./echarts`; the
	// headline total is server-rendered, and the table view lists every day, so no value needs the hover.
	// Colours come from the daisyUI theme at run time, so the chart follows light and dark mode.
	import { IconChartAreaLine, IconTable } from '@tabler/icons-svelte-runes';
	import type { EChartsType } from './echarts';

	type DailyRequests = {
		date: string;
		requests: number;
	};

	let { dailyRequests }: { dailyRequests: DailyRequests[] } = $props();

	let showTable = $state(false);
	let chart = $state.raw<EChartsType>();
	/** Changes with the colour scheme, so the chart is redrawn in the other theme's colours. */
	let scheme = $state(0);

	const totalRequests = $derived(dailyRequests.reduce((total, day) => total + day.requests, 0));
	// the dates are calendar days (YYYY-MM-DD, read as UTC midnight): formatted in UTC so no day shifts
	const dayFormatter = new Intl.DateTimeFormat('en', {
		month: 'short',
		day: 'numeric',
		timeZone: 'UTC'
	});
	const longDayFormatter = new Intl.DateTimeFormat('en', {
		weekday: 'short',
		month: 'short',
		day: 'numeric',
		timeZone: 'UTC'
	});
	const numberFormatter = new Intl.NumberFormat('en');
	const compactFormatter = new Intl.NumberFormat('en', { notation: 'compact' });
	const day = (date: string) => dayFormatter.format(new Date(date));

	/** A theme token as rgba(): ECharts cannot parse the oklch() colours daisyUI defines. */
	function themeColor(element: Element, token: string, alpha = 1) {
		const context = document
			.createElement('canvas')
			.getContext('2d', { willReadFrequently: true })!;
		context.fillStyle = getComputedStyle(element).getPropertyValue(token).trim() || '#000';
		context.fillRect(0, 0, 1, 1);
		const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
		return `rgba(${r}, ${g}, ${b}, ${alpha})`;
	}

	/** The tooltip, built as nodes (no HTML strings): the value leads, the day follows. */
	function tooltip(index: number) {
		const point = dailyRequests[index];
		const box = document.createElement('div');
		const value = document.createElement('div');
		value.className = 'flex items-center gap-2 font-semibold';
		const key = document.createElement('span');
		key.className = 'inline-block h-0.5 w-3 rounded-full bg-primary';
		value.append(key, `${numberFormatter.format(point.requests)} requests`);
		const date = document.createElement('div');
		date.className = 'text-xs opacity-60';
		date.textContent = longDayFormatter.format(new Date(point.date));
		box.append(value, date);
		return box;
	}

	function option(element: Element) {
		const primary = themeColor(element, '--color-primary');
		const surface = themeColor(element, '--color-base-100');
		const text = themeColor(element, '--color-base-content');
		const muted = themeColor(element, '--color-base-content', 0.6);
		const hairline = themeColor(element, '--color-base-content', 0.1);
		const last = dailyRequests.length - 1;
		const peak = dailyRequests.reduce(
			(best, point) => (point.requests > best.requests ? point : best),
			dailyRequests[0] ?? { date: '', requests: 0 }
		);
		return {
			animation: !matchMedia('(prefers-reduced-motion: reduce)').matches,
			textStyle: { fontFamily: getComputedStyle(element).fontFamily },
			aria: {
				enabled: true,
				label: {
					description: dailyRequests.length
						? `Requests per day, ${day(dailyRequests[0].date)} to ${day(dailyRequests[last].date)}: ` +
							`${numberFormatter.format(totalRequests)} in all, most on ${day(peak.date)} ` +
							`(${numberFormatter.format(peak.requests)}). The table view lists every day.`
						: 'No requests in the last 30 days.'
				}
			},
			grid: {
				left: 0,
				right: 12,
				top: 12,
				bottom: 0,
				outerBoundsMode: 'same' as const,
				outerBoundsContain: 'axisLabel' as const
			},
			xAxis: {
				type: 'category' as const,
				boundaryGap: false,
				data: dailyRequests.map((point) => point.date),
				axisLine: { lineStyle: { color: hairline } },
				axisTick: { show: false },
				axisLabel: { color: muted, fontSize: 11, hideOverlap: true, formatter: day }
			},
			yAxis: {
				type: 'value' as const,
				minInterval: 1,
				splitNumber: 4,
				axisLabel: {
					color: muted,
					fontSize: 11,
					formatter: (value: number) => compactFormatter.format(value)
				},
				splitLine: { lineStyle: { color: hairline, width: 1, type: 'solid' as const } }
			},
			tooltip: {
				trigger: 'axis' as const,
				axisPointer: {
					type: 'line' as const,
					lineStyle: {
						color: themeColor(element, '--color-base-content', 0.3),
						width: 1,
						type: 'solid' as const
					}
				},
				backgroundColor: surface,
				borderColor: themeColor(element, '--color-base-300'),
				borderWidth: 1,
				padding: [6, 10],
				className: 'rounded-box shadow-lg',
				textStyle: { color: text, fontSize: 13 },
				formatter: (params: unknown) =>
					tooltip(((Array.isArray(params) ? params[0] : params) as { dataIndex: number }).dataIndex)
			},
			series: [
				{
					type: 'line' as const,
					name: 'Requests',
					data: dailyRequests.map((point) => point.requests),
					// one end dot, ringed in the surface colour; no dot on every day
					symbol: 'circle',
					showAllSymbol: true, // else ECharts may hide the end dot on a crowded line
					symbolSize: (_: unknown, params: { dataIndex: number }) =>
						params.dataIndex === last ? 8 : 0,
					itemStyle: { color: primary, borderColor: surface, borderWidth: 2 },
					lineStyle: { color: primary, width: 2, cap: 'round' as const, join: 'round' as const },
					areaStyle: { color: primary, opacity: 0.1 },
					emphasis: { disabled: true }
				}
			]
		};
	}

	function mountChart(element: HTMLDivElement) {
		let instance: EChartsType | undefined;
		let loading = false;
		let gone = false;
		// ECharts cannot start in a box without a size (a hidden table view, a tile still laying out): it starts
		// on the first size the box gets, and follows every later one
		const resize = new ResizeObserver(([entry]) => {
			if (!entry.contentRect.width || !entry.contentRect.height) return;
			if (instance) return instance.resize();
			if (loading) return;
			loading = true;
			import('./echarts').then(({ init }) => {
				if (gone) return;
				instance = init(element, null, { renderer: 'svg' });
				chart = instance;
			});
		});
		resize.observe(element);
		const dark = matchMedia('(prefers-color-scheme: dark)');
		const schemeChanged = () => scheme++;
		dark.addEventListener('change', schemeChanged);
		return () => {
			gone = true;
			resize.disconnect();
			dark.removeEventListener('change', schemeChanged);
			instance?.dispose();
			chart = undefined;
		};
	}

	$effect(() => {
		if (!chart) return;
		void scheme; // redraw in the new colours
		chart.setOption(option(chart.getDom()), { notMerge: true });
	});
</script>

<section class="flex h-full min-w-0 flex-col text-base-content" aria-label="Requests per day">
	<div class="mb-3 flex items-end gap-2 border-b border-base-content/10 pb-4">
		<strong class="text-3xl leading-none">{totalRequests.toLocaleString()}</strong>
		<span class="pb-0.5 text-xs text-base-content/60">requests in the last 30 days</span>
		<button
			type="button"
			class="btn ml-auto btn-square btn-ghost btn-sm"
			aria-label={showTable ? 'Show chart' : 'Show table'}
			title={showTable ? 'Show chart' : 'Show table'}
			onclick={() => (showTable = !showTable)}
		>
			{#if showTable}<IconChartAreaLine size={18} />{:else}<IconTable size={18} />{/if}
		</button>
	</div>

	<div class={['min-h-0 flex-1', showTable && 'hidden']} data-chart {@attach mountChart}></div>

	{#if showTable}
		<div class="min-h-0 flex-1 overflow-y-auto">
			<table class="table table-xs">
				<caption class="sr-only">Requests per day, last 30 days</caption>
				<thead>
					<tr><th scope="col">Day</th><th scope="col" class="text-right">Requests</th></tr>
				</thead>
				<tbody>
					{#each dailyRequests as point (point.date)}
						<tr>
							<td>{longDayFormatter.format(new Date(point.date))}</td>
							<td class="text-right tabular-nums">{numberFormatter.format(point.requests)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</section>
