# Release notes

## Unreleased

### Changed

- **The dashboard has an edit mode** ([ADR 0006](adr/0006-dashboard-grid.md)). It opens in view mode; the pencil button switches to editing and "Done" back. In edit mode a tile is moved by its grip and resized from its bottom right corner on a 12-column grid, and the other tiles make room when it is dropped. The keyboard does the same on the grip (Space or Enter picks the tile up, the arrow keys move it, Shift and the arrow keys resize it, Space or Enter drops it, Escape cancels), and each tile's "⋯" menu has the same steps for touch screens. Widgets are added from the "+" button, and "Reset to default" restores the default layout after asking.
- **Saved layouts move to 12 columns.** A layout saved by an earlier version (4 columns) is converted each time it is loaded and stored in the new form on the next change; nothing is migrated in the database. A widget that does not exist (the old default's `RevenueChart`) is left out.
- A failed save now says so ("Your layout could not be saved", with "Try again") instead of failing silently. The layout stays on screen.
- Below 768 px the dashboard is a list, one widget per row, with no edit mode.
- The request chart is drawn with ECharts: crisp axis labels at any tile size, a hover readout per day, light and dark mode, and a table view (the icon next to the total) that lists every day. Days no longer shift by one west of UTC.
- The default layout is the request chart, server stats, response times and endpoint popularity, plus user stats for admins.

### Removed

- The `svelte-grid` dependency, and the dashboard's "Settings" and "Save layout" buttons, which did nothing.
