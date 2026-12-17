# Release notes

## Unreleased

### Breaking

**DbIds become deterministic and change once.** Every DbId MIRA serves (trials, studies, germplasm, observation units, observations, variables and the rest) is now a version 5 UUID derived from the ARC, the table and the row's identifier in the ARC. It stays the same across re-imports and in any MIRA instance that imports the same ARC, which is what lets `POST /observations` answer with the `observationDbId` a later `GET` serves.

- **Every DbId changes once.** Stored DbIds from an earlier version no longer resolve.
- **BrAPI data is empty until the rebuild finishes.** Migration `0012_deterministic_ids` empties the BrAPI tables and queues one transform job per ARC whose Extract succeeded, as `0010` did. The worker rebuilds every ARC from its staged RO-Crate without calling PLANTdataHUB. Until an ARC's job has run, its endpoints return empty lists.
- **Stop the worker before upgrading** (scale the worker Deployment to 0, then `helm upgrade`). A worker of the previous version that is still running after the migration may claim a queued job and load random ids, which every later import then keeps. The migration stops jobs that are running when it runs, but not ones claimed afterwards. If it happened anyway, run the migration's step again by hand (empty the BrAPI tables and queue a transform job per ARC).

## 0.2.0 (2026-12-16)

### Breaking

**Every BrAPI entity is per ARC** ([ADR 0005](adr/0005-faithful-arc-view.md)). MIRA serves each ARC exactly as it states its data. Germplasm, contacts and locations are no longer shared between ARCs, so re-importing one ARC can no longer change what another serves.

- **DbIds change.** Every `germplasmDbId`, `locationDbId` and `contactDbId` gets a new value, and the same PUI, ORCID or site now has one DbId per repo. A client that wants one record per accession merges on `germplasmPUI`. Stored DbIds from an earlier version no longer resolve.
- **`commonCropName` and `germplasmPUI` can be `null`.** MIRA no longer looks crop names up at NCBI and no longer makes up a PUI (`<arcId>:<source>`) when the ARC states none. The PUI is the material source DOI, else the material's external ID, else `null`.
- **BrAPI data is empty until the rebuild finishes.** Migration `0010_per_arc_entities` empties the BrAPI tables and queues one transform job per ARC whose Extract succeeded. The worker then rebuilds every ARC from its staged RO-Crate without calling PLANTdataHUB. Until an ARC's job has run, its endpoints return empty lists. The ARC pages and the ETL queue metrics show progress. If a worker of the previous version is running a job when the migration runs, that job is marked failed and the ARC is queued again.

### Changed

- `GET /germplasm` lists every germplasm the ARC declares, including germplasm no observation unit uses.
- Re-importing an ARC deletes the germplasm, contacts and locations it no longer contains (before, they stayed forever).
- The import report says when one ARC lists the same contact (same e-mail, or same name and institute) or the same site with different details. The last occurrence is imported.
- The dashboard counts germplasm, locations, programs and seasons per ARC: an accession used by two readable ARCs counts twice.
- Transform makes no outbound calls, so the worker no longer needs egress to NCBI. The chart's NCBI egress values are now unused.
- **The dashboard has an edit mode** ([ADR 0006](adr/0006-dashboard-grid.md)). It opens in view mode; the pencil button switches to editing and "Done" back. In edit mode a tile is moved by its grip and resized from its bottom right corner on a 12-column grid, and the other tiles make room when it is dropped. The keyboard does the same on the grip (Space or Enter picks the tile up, the arrow keys move it, Shift and the arrow keys resize it, Space or Enter drops it, Escape cancels), and each tile's "⋯" menu has the same steps for touch screens. Widgets are added from the "+" button, and "Reset to default" restores the default layout after asking.
- **Saved layouts move to 12 columns.** A layout saved by an earlier version (4 columns) is converted each time it is loaded and stored in the new form on the next change; nothing is migrated in the database. A widget that does not exist (the old default's `RevenueChart`) is left out.
- A failed save now says so ("Your layout could not be saved", with "Try again") instead of failing silently. The layout stays on screen.
- Below 768 px the dashboard is a list, one widget per row, with no edit mode.
- The request chart is drawn with ECharts: crisp axis labels at any tile size, a hover readout per day, light and dark mode, and a table view (the icon next to the total) that lists every day. Days no longer shift by one west of UTC.
- The default layout is the request chart, server stats, response times and endpoint popularity, plus user stats for admins.

### New

- **Page views with Matomo**, optional: set `MATOMO_URL` and `MATOMO_SITE_ID` together (`.env.example`). One request per page view, with the route pattern (`/arcs/[id]`, never the id) as page and title; no cookies, nothing about the user, no Matomo script. Do Not Track is respected. The Matomo origin is added to the CSP's `connect-src`. Unset, nothing is sent.

### Removed

- The `svelte-grid` dependency, and the dashboard's "Settings" and "Save layout" buttons, which did nothing.
