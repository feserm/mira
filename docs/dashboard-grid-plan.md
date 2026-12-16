# Plan: a widget grid you can drag, on MIRA's own code

## Goal

The start page dashboard behaves the way Scorpion's does
([scorpion-monitoring/scorpion](https://github.com/scorpion-monitoring/scorpion), ADR-0042): a view mode
by default, an edit mode where tiles are dragged by a grip and resized from a corner, a 12-column grid
whose layout rules never move a tile sideways, and a stored layout that the server repairs on every
read. The widgets stay the six that exist. Sharing a dashboard is not part of this plan.

## Current state

[+page.svelte](../src/routes/+page.svelte) draws the dashboard with `svelte-grid` (a Svelte 3 library,
untyped, see [svelte-grid.d.ts](../src/types/svelte-grid.d.ts)) on 4 columns, 112 px rows:

- There is no edit mode. Every tile can be dragged by its header at all times, and the FAB's "Edit
  dashboard" and "Settings" buttons have no handler.
- There is no keyboard path for moving or resizing, and no layout for narrow screens.
- Autosave posts to `?/saveLayout` one second after a change and swallows any error.
- [+page.server.ts](../src/routes/+page.server.ts) stores a bare array in `user_dashboards.layout`
  (`jsonb`), trusts it on read apart from the admin filter, and its default layout names a
  `RevenueChart` widget that does not exist.
- The widget list is a `mappings` object plus an `{#if}` chain in the page. `UserStats` is admin-only
  through `ADMIN_WIDGETS` on the server and a filter in the add menu.

## Decisions (agreed 2026-12-16)

1. **No grid library.** Scorpion uses Snapgrid on dnd-kit. dnd-kit writes a `<style>` element while
   dragging, and MIRA's policy ([csp-directives.ts](../src/lib/server/csp-directives.ts)) allows
   style _attributes_ but not unnonced `<style>` elements. Scorpion shipped that bug to production.
   A CSS grid positioned through style attributes, plus native Pointer Events, needs no dependency
   and no policy change.
2. **Pointer drag is the main control.** The grip and the resize corner are the only chrome a tile
   needs. Clicking direction buttons repeatedly is the fallback, not the main path.
3. **Keyboard on the grip**, as dnd-kit does it: Space or Enter picks the tile up, the arrow keys
   move it, Shift + arrow keys resize it, Space or Enter drops it, Escape cancels. A live region
   announces each step. This is what BITV 2.0 / WCAG 2.1.1 requires.
4. **A per-tile "⋯" menu** holds Move up/down/left/right, Wider/Narrower, Taller/Shorter and Remove,
   for touch and for anyone who cannot drag. It is out of sight until opened.
5. **12 columns, versioned document, repair on read.** Existing layouts are converted from 4 to 12
   columns while being read; no SQL migration.
6. **The other tiles move on drop, not during the drag.** While dragging, a placeholder shows the
   target cell. The layout functions are pure, so a live reflow preview can be added later without
   touching anything else.
7. **No sharing** (export, import, links, admin-set defaults). See "Out of scope".

## Design

### The document

```ts
type DashboardDocument = { version: 1; items: DashboardLayoutItem[] }; // at most 20 items
type DashboardLayoutItem = {
	id: string;
	type: WidgetType;
	x: number;
	y: number;
	w: number;
	h: number;
};
```

- `user_dashboards.layout` keeps its column and becomes `jsonb.$type<unknown>()`: what is stored is
  untrusted input.
- `parseDashboard(raw, { admin })` never throws. It returns `{ items, dropped, reset }`:
  - a bare array is version 0: `x` and `w` are multiplied by 3, `h` and `y` stay;
  - something that is not a document, or a version newer than this build, gives the default layout
    (`reset: true`);
  - a tile with an unknown `type` (the stored `RevenueChart`), a bad or repeated `id`, or an
    admin-only widget for a non-admin is dropped, with a reason in `dropped`;
  - sizes are clamped to the widget's limits, tiles are moved inside the 12 columns, and overlaps are
    resolved by `pack` (below).
- **A read never writes.** A demoted admin's `UserStats` tile stays stored until their next save.
- `serialiseDashboard(items, { admin })` is the save side. It refuses with a reason instead of
  repairing: the action answers `fail(422)`, naming the field.

### The widget registry

`src/lib/dashboard/widgets.ts` holds plain data with no component imports, so the server and the
browser can both use it:

```ts
{ type: 'RequestChart', label: 'Request chart', w: 8, h: 3, minW: 4, minH: 2, adminOnly?: true,
  default?: { x, y } }
```

Starting sizes on 12 columns: RequestChart 8×3, ServerStats 4×3, ResponseTimes 6×3,
EndpointPopularity 6×3, ActiveServers 4×3, UserStats 4×3 (admin only). The default layout is built
from the entries that have `default`, filtered by `adminOnly`. That replaces `defaultLayout`,
`ADMIN_WIDGETS` and `beautifyComponentType`. The page keeps one `type → component` map. The props
are not uniform, so a small `{#if}` chain or a snippet per type stays; that's acceptable for six
widgets.

### The layout rules

`src/lib/dashboard/layout.ts` is pure, with no Svelte imports, and is shared by `parseDashboard` and
the grid:

| Function                     | Rule                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `collides(a, b)`             | rectangle overlap                                                                                                                       |
| `pack(items)`                | ordered by `y`, then `x`, then index; a tile that overlaps an earlier one moves down until free. No overlap means no change (gaps stay) |
| `compactUp(items)`           | each tile rises while the cell above is free; never sideways                                                                            |
| `moveTo(items, id, x, y)`    | place, push colliders down (`pack` with the moved tile first), `compactUp`                                                              |
| `resizeTo(items, id, w, h)`  | clamp to limits and to the 12 columns, then as `moveTo`                                                                                 |
| `step(items, id, direction)` | the menu and keyboard step: up/down swap with the tile in the way; left/right jump to the next free place in the row, `null` if none    |
| `findSpace(items, w, h)`     | the first free place, row by row, for a new tile                                                                                        |

Invariant, tested: no sequence of operations leaves an overlap or a tile outside the grid.

### The grid component

`src/lib/components/dashboard/DashboardGrid.svelte` takes `items`, `editing`, an `onchange(items)`
callback and a `tile` snippet for the body.

- **Placement**: `grid grid-cols-12 auto-rows-[112px] gap-2`; each tile has
  `style:grid-column="{x + 1} / span {w}"` and `style:grid-row="{y + 1} / span {h}"`. Svelte's
  `style:` sets the CSSOM, which no CSP governs.
- **Tile chrome in edit mode**: a header with the grip (a `<button aria-label="Move Request chart">`
  with `touch-action: none`), the title and the "⋯" menu (daisyUI dropdown), plus a 24×24 resize
  corner (`aria-hidden`, `tabindex="-1"`, pointer only). In view mode the header shows only the title,
  and the tile is not draggable.
- **Drag**: on `pointerdown` on the grip, record the start. After 4 px of movement, call
  `setPointerCapture` and start the drag: the tile follows the pointer with `transform: translate(…)`,
  and the target cell is computed from the grid's `getBoundingClientRect()`, column width and gap,
  rounded and clamped. A placeholder is drawn at the target. `pointerup` calls `moveTo` and
  `onchange`. `pointercancel` and Escape put the tile back.
- **Resize**: the same mechanics from the corner, snapping `w` and `h` to whole cells within the
  widget's limits, and calling `resizeTo` on `pointerup`.
- **Keyboard** (decision 3): the grip has `aria-describedby` pointing at short instructions. While a
  tile is picked up, the arrow keys move the placeholder, Shift + arrow keys resize it, and Tab away
  cancels. Announcements go to a visually hidden polite live region, e.g. "Request chart, row 2,
  column 5". Focus stays on the grip after the drop.
- **Menu** (decision 4): entries call `step` or `resizeTo`. An entry that cannot apply is disabled.
- **Narrow screens**: below `md`, the tiles render as a plain list in reading order (`y`, then `x`),
  full width, at their own height, with no edit chrome and no edit mode.
- **Reduced motion**: the tile transition is `motion-safe:transition-transform` only, with no
  JavaScript animation.
- **Charts**: `RequestChart` is an SVG with `viewBox` and `preserveAspectRatio="none"`, so it scales
  with its tile without a `ResizeObserver`. Check the other five widgets after resizing; none draws to
  a canvas today.

### The page

- The FAB's main button toggles edit mode ("Edit dashboard" / "Done"). The add menu and "Reset to
  default" appear only in edit mode. The dead "Settings" and "Save layout" buttons are removed.
- Adding a widget uses `findSpace`. "Reset to default" asks for confirmation, then saves the default.
- Saving: debounced one second after the last change, flushed on `visibilitychange` to `hidden` with
  `fetch(…, { keepalive: true })`. A failed save shows an `alert` ("Your layout could not be saved")
  with "Try again", keeps the layout on screen, and does not retry by itself.

## Steps

### 1. ADR

`docs/adr/0006-dashboard-grid.md`: decisions 1–6, and why not Snapgrid or dnd-kit (the CSP, its
pre-1.0 versions, `react-grid-layout`'s React peer dependency). Add it to the ADR index.

### 2. Layout rules and registry

`src/lib/dashboard/layout.ts`, `src/lib/dashboard/widgets.ts`, and `layout.test.ts`: table-driven
cases for each function, plus a seeded random sequence of `moveTo`, `resizeTo` and `step` calls
(a few thousand steps, fixed seed, no new dependency) that checks the invariant after every step.

### 3. Document and server

`src/lib/dashboard/document.ts` (`parseDashboard`, `serialiseDashboard`) and `document.test.ts`: the
version 0 conversion, every `dropped` reason, `reset`, clamping, and `parse(serialise(x))` equals `x`.
In [+page.server.ts](../src/routes/+page.server.ts), `load` returns `parseDashboard(...)` and
`saveLayout` stores `serialiseDashboard(...)` or answers 422. In the schema,
`layout: jsonb().$type<unknown>()`; the type change needs no migration, so check that
`pnpm db:generate` produces none. Update [page.server.test.ts](../src/routes/page.server.test.ts):
non-admins still never receive or store `UserStats`, a legacy array is converted, and a bad body is
a 422.

### 4. Grid component

`DashboardGrid.svelte` as designed, with `DashboardGrid.svelte.test.ts` in the browser project:

- a pointer drag from the grip moves a tile; a drag from the body does nothing; a click on the grip
  shorter than 4 px is not a drag;
- a resize from the corner respects `minW` and `minH`;
- the keyboard sequence picks up, moves, resizes, drops and cancels, with the live region's text;
- the menu entries, and a disabled entry when `step` returns `null`;
- view mode has no grip, no corner and no menu; below `md` the list is in reading order.

Run `svelte-autofixer` on every component.

### 5. Page

Replace `svelte-grid` in [+page.svelte](../src/routes/+page.svelte): edit mode, the FAB, saving, and
the error alert. Remove `svelte-grid` from `package.json` and delete `src/types/svelte-grid.d.ts`.

### 6. Verification

`pnpm check`, `pnpm lint`, `pnpm test`. Then run the built app (`pnpm build && node build`) with
`CSP_MODE=enforce`, and in a real browser drag, resize, add, remove and reload. Expect no CSP report at
`/csp-report` and no console error. Repeat on a narrow viewport and with reduced motion turned on.
Log in with an existing account whose stored layout is a 4-column array and check that it comes back
converted.

### 7. Docs and release

Release notes: the edit mode, the 12-column conversion, and `svelte-grid` removed. Update the
Frontend section of `CLAUDE.md` with one line naming `src/lib/dashboard/` and `DashboardGrid`.

### Order

Steps 2 and 3 have no UI and can merge first: they change storage and fix the default layout without
changing the page. Steps 4 and 5 go together. Step 6 gates the merge.

## Out of scope

- Sharing in any form: file export and import, links, team dashboards, an admin-set default.
- Per-widget settings (e.g. moving `ServerStats`' `?server=` choice into the tile's configuration).
- A live reflow preview during a drag (decision 6; `moveTo` already makes it possible).
- Editing on narrow screens.
- Detecting edits from two tabs: the last save wins.
