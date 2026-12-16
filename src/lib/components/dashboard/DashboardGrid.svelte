<script lang="ts">
	// The dashboard grid (ADR 0006): a CSS grid of 12 columns and 112 px rows. Tiles are placed through custom
	// properties set with `style:` (the CSSOM, which no CSP governs) and read by Tailwind's `md:` placement
	// classes, so below `md` the same markup is a plain list in reading order. Pointer drag from the grip,
	// resize from the corner, the keyboard path on the grip and the "⋯" menu all end in one pure function of
	// `$lib/dashboard/layout` and one `onchange`. The other tiles move on drop; a placeholder shows the target.
	import { tick, type Snippet } from 'svelte';
	import { IconDots, IconGripVertical } from '@tabler/icons-svelte-runes';
	import {
		clampSize,
		compactUp,
		place,
		resizeTo,
		step,
		type Direction,
		type Rect
	} from '$lib/dashboard/layout';
	import { GRID_COLUMNS, widget, type DashboardLayoutItem } from '$lib/dashboard/widgets';

	let {
		items,
		editing,
		onchange,
		tile
	}: {
		items: DashboardLayoutItem[];
		editing: boolean;
		onchange: (items: DashboardLayoutItem[]) => void;
		tile: Snippet<[DashboardLayoutItem]>;
	} = $props();

	const ROW_HEIGHT = 112;
	const DRAG_THRESHOLD = 4;
	const uid = $props.id();

	let grid = $state<HTMLElement>();
	let announcement = $state('');

	type PointerDrag = {
		id: string;
		mode: 'move' | 'resize';
		pointerId: number;
		handle: HTMLElement;
		startX: number;
		startY: number;
		origin: DashboardLayoutItem;
		active: boolean;
		dx: number;
		dy: number;
		target: Rect;
	};
	let drag = $state<PointerDrag | null>(null);
	/** The keyboard pick-up: the tile and where its placeholder is. */
	let lifted = $state<{ id: string; target: Rect } | null>(null);
	/** A tile that was just dropped: no transition for one frame, or it would slide in from the pointer. */
	let settling = $state<string | null>(null);

	const ordered = $derived(
		items
			.map((item, index) => ({ item, index }))
			.sort((a, b) => a.item.y - b.item.y || a.item.x - b.item.x || a.index - b.index)
			.map(({ item }) => item)
	);
	const placeholder = $derived(drag?.active ? drag.target : lifted?.target);

	const label = (item: Pick<DashboardLayoutItem, 'type'>) => widget(item.type).label;
	const describe = (item: DashboardLayoutItem, rect: Rect) =>
		`${label(item)}, row ${rect.y + 1}, column ${rect.x + 1}, ${rect.w} columns wide, ${rect.h} rows tall`;

	function commit(next: DashboardLayoutItem[]) {
		const changed = next.some((item, i) => {
			const before = items[i];
			return (
				before?.id !== item.id ||
				before.x !== item.x ||
				before.y !== item.y ||
				before.w !== item.w ||
				before.h !== item.h
			);
		});
		if (changed || next.length !== items.length) onchange(next);
	}

	/** Column and row pitch in px, from the grid as it is drawn. */
	function pitch() {
		const box = grid!.getBoundingClientRect();
		const gap = parseFloat(getComputedStyle(grid!).columnGap) || 0;
		return { x: (box.width + gap) / GRID_COLUMNS, y: ROW_HEIGHT + gap };
	}

	// ---- pointer: drag from the grip, resize from the corner ---------------------------------------------------

	function pointerDown(event: PointerEvent, item: DashboardLayoutItem, mode: PointerDrag['mode']) {
		if (!editing || !event.isPrimary || event.button !== 0) return;
		lifted = null;
		drag = {
			id: item.id,
			mode,
			pointerId: event.pointerId,
			handle: event.currentTarget as HTMLElement,
			startX: event.clientX,
			startY: event.clientY,
			origin: { ...item },
			active: false,
			dx: 0,
			dy: 0,
			target: { x: item.x, y: item.y, w: item.w, h: item.h }
		};
	}

	function pointerMove(event: PointerEvent) {
		if (!drag || event.pointerId !== drag.pointerId) return;
		const dx = event.clientX - drag.startX;
		const dy = event.clientY - drag.startY;
		if (!drag.active) {
			if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
			drag.active = true;
			try {
				drag.handle.setPointerCapture(event.pointerId);
			} catch {
				// a pointer the browser does not know (a synthetic event): the window still sees the events
			}
		}
		event.preventDefault();
		const { origin } = drag;
		const cell = pitch();
		drag.dx = dx;
		drag.dy = dy;
		if (drag.mode === 'move') {
			const bottom = Math.max(0, ...items.filter((i) => i.id !== origin.id).map((i) => i.y + i.h));
			drag.target = {
				...drag.target,
				x: Math.min(Math.max(Math.round(origin.x + dx / cell.x), 0), GRID_COLUMNS - origin.w),
				y: Math.min(Math.max(Math.round(origin.y + dy / cell.y), 0), bottom)
			};
		} else {
			const size = clampSize(
				origin,
				Math.min(Math.round(origin.w + dx / cell.x), GRID_COLUMNS - origin.x),
				Math.round(origin.h + dy / cell.y)
			);
			drag.target = { ...drag.target, ...size };
		}
	}

	function pointerUp(event: PointerEvent) {
		if (!drag || event.pointerId !== drag.pointerId) return;
		const { active, id, target } = drag;
		drag = null;
		if (!active) return; // a click shorter than the threshold is not a drag
		settle(id);
		commit(place(items, id, target));
	}

	function cancelPointer() {
		drag = null;
	}

	function settle(id: string) {
		settling = id;
		requestAnimationFrame(() => (settling = null));
	}

	// ---- keyboard: on the grip -----------------------------------------------------------------------------------

	const ARROWS: Record<string, Direction> = {
		ArrowUp: 'up',
		ArrowDown: 'down',
		ArrowLeft: 'left',
		ArrowRight: 'right'
	};

	async function focusGrip(id: string) {
		await tick();
		grid?.querySelector<HTMLElement>(`[data-grip="${CSS.escape(id)}"]`)?.focus();
	}

	function gripKeydown(event: KeyboardEvent, item: DashboardLayoutItem) {
		const pick = event.key === ' ' || event.key === 'Enter';
		if (!lifted || lifted.id !== item.id) {
			if (!pick) return;
			event.preventDefault();
			lifted = { id: item.id, target: { x: item.x, y: item.y, w: item.w, h: item.h } };
			announcement = `Picked up ${describe(item, item)}. Arrow keys move, Shift and arrow keys resize, Space or Enter drops, Escape cancels.`;
			return;
		}
		if (pick) {
			event.preventDefault();
			const { target } = lifted;
			lifted = null;
			const next = place(items, item.id, target);
			commit(next);
			const after = next.find((i) => i.id === item.id)!;
			announcement = `Dropped ${describe(after, after)}.`;
			focusGrip(item.id);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			cancelKeyboard(item);
		} else if (event.key in ARROWS) {
			event.preventDefault();
			const direction = ARROWS[event.key];
			const t = lifted.target;
			const along = direction === 'left' || direction === 'up' ? -1 : 1;
			const horizontal = direction === 'left' || direction === 'right';
			if (event.shiftKey) {
				const size = clampSize(
					item,
					Math.min(t.w + (horizontal ? along : 0), GRID_COLUMNS - t.x),
					t.h + (horizontal ? 0 : along)
				);
				lifted.target = { ...t, ...size };
			} else {
				const bottom = Math.max(0, ...items.filter((i) => i.id !== item.id).map((i) => i.y + i.h));
				lifted.target = {
					...t,
					x: Math.min(Math.max(t.x + (horizontal ? along : 0), 0), GRID_COLUMNS - t.w),
					y: Math.min(Math.max(t.y + (horizontal ? 0 : along), 0), bottom)
				};
			}
			announcement = describe(item, lifted.target);
		}
	}

	function cancelKeyboard(item: DashboardLayoutItem) {
		if (lifted?.id !== item.id) return;
		lifted = null;
		announcement = `Cancelled. ${describe(item, item)}.`;
	}

	function windowKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		if (drag) {
			drag = null;
			announcement = 'Drag cancelled.';
		}
		// Escape in an open "⋯" menu closes it and returns to its button
		const menu = (event.target as Element | null)?.closest?.('details[open]');
		if (menu instanceof HTMLDetailsElement && grid?.contains(menu)) {
			menu.open = false;
			menu.querySelector('summary')?.focus();
		}
	}

	// ---- the "⋯" menu ----------------------------------------------------------------------------------------------

	type MenuEntry = { label: string; next: DashboardLayoutItem[] | null };

	function menuEntries(item: DashboardLayoutItem): MenuEntry[] {
		const resized = (w: number, h: number) => {
			const next = resizeTo(items, item.id, w, h);
			const after = next.find((i) => i.id === item.id)!;
			return after.w !== item.w || after.h !== item.h ? next : null;
		};
		return [
			{ label: 'Move up', next: step(items, item.id, 'up') },
			{ label: 'Move down', next: step(items, item.id, 'down') },
			{ label: 'Move left', next: step(items, item.id, 'left') },
			{ label: 'Move right', next: step(items, item.id, 'right') },
			{ label: 'Wider', next: resized(item.w + 1, item.h) },
			{ label: 'Narrower', next: resized(item.w - 1, item.h) },
			{ label: 'Taller', next: resized(item.w, item.h + 1) },
			{ label: 'Shorter', next: resized(item.w, item.h - 1) }
		];
	}

	function closeMenu(element: Element) {
		element.closest('details')?.removeAttribute('open');
	}

	function apply(event: MouseEvent, item: DashboardLayoutItem, entry: MenuEntry) {
		if (!entry.next) return;
		closeMenu(event.currentTarget as Element);
		commit(entry.next);
		const after = entry.next.find((i) => i.id === item.id)!;
		announcement = `${describe(after, after)}.`;
		focusGrip(item.id);
	}

	function remove(event: MouseEvent, item: DashboardLayoutItem) {
		closeMenu(event.currentTarget as Element);
		commit(compactUp(items.filter((i) => i.id !== item.id)));
		announcement = `Removed ${label(item)}.`;
		grid?.focus();
	}

	function menuFocusOut(event: FocusEvent) {
		const details = event.currentTarget as HTMLDetailsElement;
		if (!details.contains(event.relatedTarget as Node | null)) details.open = false;
	}

	const area = (rect: Rect) => ({
		col: `${rect.x + 1} / span ${rect.w}`,
		row: `${rect.y + 1} / span ${rect.h}`,
		height: `${rect.h * ROW_HEIGHT + (rect.h - 1) * 8}px`
	});
</script>

<svelte:window
	onpointermove={pointerMove}
	onpointerup={pointerUp}
	onpointercancel={cancelPointer}
	onkeydown={windowKeydown}
/>

<p id="{uid}-instructions" class="sr-only">
	Press Space or Enter to pick the tile up. The arrow keys move it, Shift and the arrow keys resize
	it. Space or Enter drops it, Escape cancels.
</p>
<div class="sr-only" aria-live="polite" aria-atomic="true" data-testid="announcer">
	{announcement}
</div>

<div
	{@attach (node) => {
		grid = node;
		return () => (grid = undefined);
	}}
	class="grid grid-cols-1 gap-2 p-2 outline-none md:auto-rows-[112px] md:grid-cols-12"
	tabindex="-1"
	aria-label="Dashboard"
	role="region"
	data-editing={editing}
>
	{#each ordered as item (item.id)}
		{@const cell = area(item)}
		{@const dragged = drag?.active && drag.id === item.id && drag.mode === 'move'}
		<div
			class={[
				'relative min-w-0 max-md:h-(--tile-height) md:col-(--tile-col) md:row-(--tile-row) md:h-auto',
				dragged
					? 'z-20 opacity-90 shadow-xl'
					: settling !== item.id && 'motion-safe:transition-transform'
			]}
			style:--tile-col={cell.col}
			style:--tile-row={cell.row}
			style:--tile-height={cell.height}
			style:transform={dragged ? `translate(${drag!.dx}px, ${drag!.dy}px)` : undefined}
			data-tile-id={item.id}
		>
			<section
				class="card flex h-full w-full flex-col border border-base-300 bg-base-100 shadow-sm"
				aria-labelledby="{uid}-{item.id}-title"
			>
				<header
					class="flex items-center gap-1 rounded-t-box border-b border-base-300 bg-base-200/75 px-2 py-1.5"
				>
					{#if editing}
						<button
							type="button"
							class={[
								'btn btn-square cursor-grab touch-none btn-ghost btn-xs max-md:hidden',
								lifted?.id === item.id && 'btn-active'
							]}
							aria-label="Move {label(item)}"
							aria-describedby="{uid}-instructions"
							aria-pressed={lifted?.id === item.id}
							data-grip={item.id}
							onpointerdown={(event) => pointerDown(event, item, 'move')}
							onkeydown={(event) => gripKeydown(event, item)}
							onblur={() => cancelKeyboard(item)}
						>
							<IconGripVertical size={16} />
						</button>
					{/if}
					<h2 id="{uid}-{item.id}-title" class="min-w-0 flex-1 truncate px-2 text-sm font-semibold">
						{label(item)}
					</h2>
					{#if editing}
						{@const entries = menuEntries(item)}
						<details class="dropdown dropdown-end max-md:hidden" onfocusout={menuFocusOut}>
							<summary
								class="btn btn-square btn-ghost btn-xs"
								aria-label="Actions for {label(item)}"
								data-menu={item.id}
							>
								<IconDots size={16} />
							</summary>
							<ul
								class="menu dropdown-content z-30 mt-1 w-48 rounded-box bg-base-100 p-2 shadow-lg"
							>
								{#each entries as entry (entry.label)}
									<li class={[!entry.next && 'menu-disabled']}>
										<button
											type="button"
											disabled={!entry.next}
											onclick={(event) => apply(event, item, entry)}>{entry.label}</button
										>
									</li>
								{/each}
								<li>
									<button type="button" class="text-error" onclick={(event) => remove(event, item)}
										>Remove</button
									>
								</li>
							</ul>
						</details>
					{/if}
				</header>
				<div class="card-body min-h-0 flex-1 overflow-hidden p-5">
					{@render tile(item)}
				</div>
			</section>
			{#if editing}
				<div
					class="absolute right-0 bottom-0 size-6 cursor-se-resize touch-none rounded-br-box border-r-4 border-b-4 border-base-content/30 hover:border-primary max-md:hidden"
					aria-hidden="true"
					tabindex="-1"
					data-resize={item.id}
					onpointerdown={(event) => pointerDown(event, item, 'resize')}
				></div>
			{/if}
		</div>
	{/each}

	{#if placeholder}
		{@const cell = area(placeholder)}
		<div
			class="pointer-events-none z-10 rounded-box border-2 border-dashed border-primary bg-primary/10 max-md:hidden md:col-(--tile-col) md:row-(--tile-row)"
			style:--tile-col={cell.col}
			style:--tile-row={cell.row}
			data-testid="placeholder"
		></div>
	{/if}
</div>
