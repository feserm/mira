# 0006: The dashboard grid on MIRA's own code

Status: accepted. Date: 2026-12-16. Plan: [dashboard-grid-plan.md](../dashboard-grid-plan.md).

## Context

The start page drew its widgets with `svelte-grid`, a Svelte 3 library without types, on 4 columns. Every tile could be dragged by its
header at all times, there was no keyboard path and no layout for narrow screens, the "Edit dashboard" and "Settings" buttons did nothing,
autosave swallowed errors, and the stored layout (`user_dashboards.layout`, a bare `jsonb` array) was trusted on read. The default layout
named a `RevenueChart` widget that does not exist.

The target is the behaviour of Scorpion's dashboard (scorpion-monitoring/scorpion, its ADR-0042): a view mode by default, an edit mode in
which tiles are dragged by a grip and resized from a corner, a 12-column grid whose rules never move a tile sideways, and a stored layout the
server repairs on every read. Facts that shaped the decisions:

- MIRA's Content-Security-Policy ([csp-directives.ts](../../src/lib/server/csp-directives.ts), [security-headers.md](../security-headers.md))
  allows style _attributes_ (`style-src-attr 'unsafe-inline'`) but no `<style>` element without SvelteKit's nonce. A library that writes a
  `<style>` element at run time breaks under `CSP_MODE=enforce`.
- BITV 2.0 / WCAG 2.1.1 require that everything a pointer can do, a keyboard can do.

## Decisions

1. **No grid library.** The grid is a CSS grid (`grid-cols-12`, 112 px rows); each tile is placed with Svelte `style:grid-column` and
   `style:grid-row` directives, which set the CSSOM and are not governed by any CSP directive. Dragging uses native Pointer Events. No
   dependency and no policy change.
2. **Pointer drag is the main control.** A tile in edit mode has a grip and a resize corner and nothing else; direction buttons are the
   fallback.
3. **Keyboard on the grip**, as dnd-kit does it: Space or Enter picks the tile up, the arrow keys move it, Shift + arrow keys resize it,
   Space or Enter drops it, Escape (or Tab away) cancels. A polite live region announces each step.
4. **A per-tile "⋯" menu** holds Move up/down/left/right, Wider/Narrower, Taller/Shorter and Remove, for touch and for anyone who cannot
   drag. An entry that cannot apply is disabled.
5. **12 columns, a versioned document, repaired on read.** `user_dashboards.layout` holds `{ version: 1, items }`. A stored bare array is
   version 0 and is converted from 4 to 12 columns while it is read (`x` and `w` times 3); there is no SQL migration, and a read never
   writes. Unknown widgets, bad or repeated ids and admin-only widgets for a non-admin are dropped, sizes are clamped, overlaps are pushed
   down. The save side refuses instead of repairing (422, naming the field).
6. **The other tiles move on drop, not during the drag.** A placeholder shows the target cell while dragging. The layout functions
   (`src/lib/dashboard/layout.ts`) are pure, so a live reflow preview can be added later without touching anything else.

Sharing a dashboard (export, import, links, an admin-set default) is not part of this decision.

## Alternatives considered

- **Snapgrid on dnd-kit (what Scorpion uses).** dnd-kit inserts a `<style>` element while dragging, which MIRA's policy blocks; Scorpion
  shipped exactly that bug. Both are pre-1.0, so their APIs still move. Allowing it would mean `'unsafe-inline'` in `style-src` for every
  page, or a nonce passed into a third-party library that does not take one.
- **`react-grid-layout`.** Needs React as a peer dependency, in a Svelte app.
- **Keeping `svelte-grid`.** A Svelte 3 library without types, no keyboard support, no maintenance, and the cause of the dead buttons.
- **Live reflow while dragging.** More motion, harder to follow with a screen reader and with reduced motion; the pure functions keep it
  possible later.
- **A SQL migration to 12 columns.** A one-time conversion would still need the read-side repair for anything stored badly; converting on
  read handles both and keeps old rows readable if this release is rolled back.

## Consequences

- No new runtime or dev dependency, and `svelte-grid` is gone.
- What is stored is untrusted input (`jsonb.$type<unknown>()`); every read goes through `parseDashboard`.
- A layout converted on read is stored in the new form only on the user's next save. A demoted admin's `UserStats` tile stays stored, and
  hidden, until then.
- Below the `md` breakpoint the tiles are a plain list in reading order with no edit mode.
- Two tabs editing the same dashboard: the last save wins.
- The browser project of the test suite now has tests (`DashboardGrid.svelte.test.ts`) and runs in CI. `scripts/dashboard-browser-check.mjs`
  drives the built app under `CSP_MODE=enforce` and is the check to repeat after a change to the grid.

## Where the code differs from the plan

The plan ([dashboard-grid-plan.md](../dashboard-grid-plan.md)) was the spec; where the code had to differ, the code wins and the difference
is recorded here.

- **Minimum and starting sizes** (checked in the built app at 1280 and 768 px, `scripts/dashboard-browser-check.mjs`): `RequestChart`'s
  minimum is 4×3, not 4×2: at 2 rows its plot and date axis are cut off. The plan gave no other minimum; the chosen ones are `ServerStats`
  3×2, `ResponseTimes` 4×2, `EndpointPopularity` 3×2, `ActiveServers` 7×2 and `UserStats` 6×2. The two tables need 7 and 6 of 12
  columns to show every column at 768 px, so `ActiveServers` starts 7×3 and `UserStats` 6×3 instead of 4×3. Tiles are at most 12 rows tall.
- **Placement through custom properties.** A tile sets `style:--tile-col` and `style:--tile-row`, read by `md:col-(--tile-col)` and
  `md:row-(--tile-row)`, instead of setting `style:grid-column` directly. The same markup is then the plain list below `md` with no script,
  and the grid renders on the server (the old page rendered nothing until hydration). Still the CSSOM, still no `<style>` element.
  Tiles are in reading order in the DOM at every width, so the tab order follows the screen.
- **"At their own height" below `md`** is read as the tile's own `h` rows (`h × 112 px` plus the gaps), so charts keep a sensible height.
- **`place(items, id, rect)`** is exported next to `moveTo` and `resizeTo`: the keyboard path can move and resize in one pick-up, and
  dropping that as two calls would compact in between. `moveTo` and `resizeTo` are `place` with half of `rect` unchanged.
- **`resizeTo` keeps the tile's column**: the width stops at the grid's edge, and only a minimum wider than the columns left of the tile
  moves it left.
- **`step('down')`** moves the tile in the way up into this tile's row, which pushes this tile under it; moving this tile down instead
  would let `compactUp` lift it straight back.
- **More reasons to drop a tile** on read than the plan lists: not an object, a position or size that is not a finite number
  (`bad-position`; there is no sensible repair), and anything past the 20th tile (`too-many`). A tile's `y` is clamped to 240 rows.
- **The save request asks for JSON** (`accept: application/json`): SvelteKit answers `fail(422)` to such a request with HTTP 200 and
  `{ type: 'failure' }`, so the page checks the result's type, not only the status. Without the header, each save would also render the
  whole page on the server, analytics queries included. "Done" saves at once instead of waiting for the debounce.
- **The "⋯" menu is a `<details>` dropdown**: closed by Escape, by focus leaving it, and after an entry. Remove moves focus to the grid.
- **Steps 2 and 3 cannot ship before 4 and 5**, as the plan's "Order" suggests: from step 3 on, the server sends 12-column layouts,
  which the old 4-column `svelte-grid` page cannot draw.
