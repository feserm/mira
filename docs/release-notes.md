# Release notes

## 0.6.0 (2026-12-21)

### Upgrading

No migration, no new setting, nothing needs to stop. `GET /observationunits` now answers 400 for an `includeObservations` that is neither `true` nor `false` (it was ignored), and `programDbId` filters that found nothing now find the program's rows.

### Added

**BrAPI search for germplasm, observation units and observations.** `POST /search/germplasm`, `/search/observationunits` and `/search/observations` take the BrAPI 2.1 search request (every filter a list; values of one filter are alternatives, filters combine with AND, `page` and `pageSize` in the body) and answer synchronously: always 200 with the results, never 202, so `GET /search/{entity}/{searchResultsDbId}` is not offered. A search is a read: any caller who may read the ARC may search it, with any API token or the session. A body field MIRA does not know, or a value of the wrong type, is a 400 rather than ignored. Search also filters by names and PUIs (`studyNames`, `observationVariablePUIs`, ...), which the GETs do not. `/serverinfo` lists the three services. `includeObservations` nests each unit's observations, on the search and on `GET /observationunits`.

### Fixed

**`programDbId` filters found nothing.** On `GET /observationunits`, `/observations` and `/germplasm` they matched no row, because Load records the program on the trial only. They now go through the unit's trial.

## 0.5.0 (2026-12-18)

### Upgrading

No migration, no new setting, nothing needs to stop. The first GridScore export to an ARC after upgrading may empty cells: for traits that allow no repeats, it replaces older values of the same plot and trait, including corrections already stored twice.

### Changed

**A correction made in GridScore now replaces the old value in the ARC.** GridScore marks every exported observation with `additionalInfo.traitMType`: `single` for a trait that allows no repeats. For those, `POST /observations` empties the cell of every other value of that unit and variable in the same commit and appends the new one; the rows stay, so no `row=N` selector moves, and every other byte of the data file is kept. The commit message lists each replaced value, and git keeps it in its history. A value older than one the ARC already has is rejected (`outdated`), so a device with stale data cannot undo a correction. Without the flag (other clients, or traits with repeats) values are appended as before ([ADR 0007](adr/0007-write-back-observations.md) section 12, [write-back-api.md](write-back-api.md) section 3.2). An ARC that already holds a value and its correction loses the old one on the next export from GridScore.

## 0.4.1 (2026-12-18)

### Upgrading

No migration, nothing needs to stop. One new setting, `WRITE_RESOLVE_DELAY_MS` (chart `writeBack.resolveDelayMs`), defaults to 1000 ms; leave it unset unless exports of large trials still fail.

### Fixed

**GridScore exports no longer fail with "BrAPI endpoint is missing observation unit for plot in row … and column …".** GridScore reads the `GET /observationunits` it starts just before `POST /observationunits` without waiting for it, and needs that `GET` to have finished when the `POST` answers. Against MIRA the `POST` was the faster one, so every export of a trial in which not every plot was scored failed before sending any observation. `POST /observationunits` now holds its reply back by `WRITE_RESOLVE_DELAY_MS` (default 1000 ms, 0 to 10000; chart `writeBack.resolveDelayMs`) so the `GET` finishes first ([write-back-api.md](write-back-api.md) section 4). A workaround, not a guarantee: raise the delay if exports of large trials still fail. Refusals are not held back.

## 0.4.0 (2026-12-18)

### Upgrading

**Re-import each ARC with a full import** (so Extract runs) after upgrading. The program comes from the ARC's GitLab group, which Extract records (migration `0017_arc_group` adds `ro_crate_staging.group_path` and `group_name`); the study types come from Transform. Until its re-import an ARC has no program (`GET /programs` is empty, the trial's `programDbId` is null) and no study types. The migration only adds two nullable columns; nothing else needs to stop.

### New

**`GET /{repo}/brapi/v2/programs` and `GET /{repo}/brapi/v2/studytypes`**, both advertised in `/serverinfo`. GridScore's import asks for programs first and failed without them.

- An ARC's program is the GitLab group (namespace) that holds its project: `programName` is the group's name, and the ARC's trial carries its `programDbId` and `programName`. Like every BrAPI row it is per ARC, so two ARCs of the same group each have a program of that name, with different DbIds. The other program fields are null.
- **A study's `studyType` is the protocol type of the assay that takes its observation units** (the Protocol Type term's name, e.g. `plant phenotyping protocol`); `studytypes` lists the distinct ones. A study without observation units, or whose assay rows have no Protocol Type, has none. When a study's units are in assays of different protocol types, the type most units have is used and the import report says so.
- **`/serverinfo` advertises `POST` for `observations` and `observationunits`** when write-back is switched on. Without write-back it lists only `GET`, as every `POST` would be refused.

## 0.3.0 (2026-12-18)

### Breaking

**DbIds become deterministic and change once.** Every DbId MIRA serves (trials, studies, germplasm, observation units, observations, variables and the rest) is now a version 5 UUID derived from the ARC, the table and the row's identifier in the ARC. It stays the same across re-imports and in any MIRA instance that imports the same ARC, which is what lets `POST /observations` answer with the `observationDbId` a later `GET` serves.

- **Every DbId changes once.** Stored DbIds from an earlier version no longer resolve.
- **BrAPI data is empty until the rebuild finishes.** Migration `0012_deterministic_ids` empties the BrAPI tables and queues one transform job per ARC whose Extract succeeded, as `0010` did. The worker rebuilds every ARC from its staged RO-Crate without calling PLANTdataHUB. Until an ARC's job has run, its endpoints return empty lists.
- **Stop the worker before upgrading** (scale the worker Deployment to 0, then `helm upgrade`). A worker of the previous version that is still running after the migration may claim a queued job and load random ids, which every later import then keeps. The migration stops jobs that are running when it runs, but not ones claimed afterwards. If it happened anyway, run the migration's step again by hand (empty the BrAPI tables and queue a transform job per ARC).

**Extract reads the data files at the RO-Crate's commit.** Extract now finds the commit the downloaded RO-Crate was built from (by its sha256, in the ARC's crate package) and downloads the data files at that commit, so the crate and the files always agree. Before, it read them from the head of the default branch, which could be newer than the crate. When the commit cannot be found, Extract reads the default branch as before. The commit is stored in `ro_crate_staging.crate_commit`.

### New

**Write-back: BrAPI clients write observations into the ARC** ([ADR 0007](adr/0007-write-back-observations.md), [plan](write-back-plan.md) W3 to W9). GridScore, or another client, posts observations to MIRA; MIRA appends them to a data file of the ARC and its assay table in one commit on the default branch, made by the ARC's project service account (`MIRA[bot]`). After the ARC's CI has rebuilt the RO-Crate, MIRA imports the ARC by itself and serves the observations through `GET /observations`. Guides: [for ARC owners](write-back-guide.md), [for client authors](write-back-api.md). Off unless an operator switches it on. Not yet run end to end against PLANTdataHUB with a real GridScore export ([acceptance checklist](write-back-acceptance.md)).

- `POST /{repo}/brapi/v2/observationunits` resolves the posted units to the ARC's units by study and grid position and echoes them with MIRA's ids. It never creates or changes a unit.
- `POST /{repo}/brapi/v2/observations` writes one commit per batch, append only. An observation already in the ARC (same unit, variable and time) is not written again, so a repeated export makes no commit. The answer carries every observation's `observationDbId`, which a later `GET` serves. Row-level problems are listed in `metadata.status`; problems with the whole batch are a 403, 409, 422 or 503 with nothing written.
- **API tokens get a `write` scope** ("Can write observations into ARCs" under Account → Tokens), off by default. Existing tokens stay read-only. Write routes accept only a token with `write`; a session cookie is a 403 there.
- **CORS for the BrAPI routes**, for browser clients on allowlisted origins that send an API token (`BRAPI_CORS_ORIGINS`, chart `security.cors.brapiOrigins`, default `https://gridscore.hutton.ac.uk`). Cookie-only cross-origin requests get no CORS headers ([security-headers.md](security-headers.md) section 5).
- **The ARC page has a Write-back panel**: a Maintainer of the ARC stores the service account's token there (encrypted, never shown again). The panel says "Ready" or gives the exact fix, shows the progress of the newest write's re-import, lists Git LFS files MIRA stopped writing to, and keeps a write report of what was not written.
- After a commit the worker waits for the ARC's CI (a job of the new kind `await_ci`, up to 10 minutes) and queues an import once the job ARC RO-Crate has succeeded. The wait and that import use the ARC's write credential; the writer's own login is the fallback.
- Metrics `mira_write_batches_total{outcome}` and `mira_write_observations_total{outcome}`; the request log line of a write carries its outcome and counts, never values or tokens.

**To switch write-back on** (operators):

- Create a Secret with `WRITE_CREDENTIAL_KEY` (at least 32 characters, not `BETTER_AUTH_SECRET`), for example `openssl rand -base64 48`, and set `writeBack.enabled: true` and `secrets.writeCredentialKey.name` in the chart values. The web pods and the worker both read it; with write-back on and no key, both refuse to start. Losing or changing the key means every ARC owner stores the token again ([secret-rotation.md](secret-rotation.md)).
- With network policies on, the web pods and the worker need egress to `s3.bwsfs.uni-freiburg.de` (TCP 443) through `extraEgress`: PLANTdataHUB redirects reads of Git LFS files there ([network-policy.md](network-policy.md) section 6).
- `security.cors.brapiOrigins` must contain the client's origin.

### Changed

- **Request bodies up to 5 MB** on every route: the Dockerfile and the chart (`config.bodySizeLimit`) set adapter-node's `BODY_SIZE_LIMIT` to `5M` (its default is 512 KB), for GridScore's larger exports.
- **Observation times are full datetimes.** A date column may hold an ISO datetime (`2026-12-17T11:36:12+0100`); it is stored as the UTC instant, so two sessions on one day are two observations. A datetime without an offset is read as UTC. Date-only values are unchanged.
- **`collector` is served**, from the assay table's `Performer` column (the agent of the row's process). A data row can be placed by a `#row=N` selector in the assay table.
- **Every variable the datamap describes in a readable data file is served**, also one without any observation, so an ARC prepared for scoring serves its traits.
- A datamap column typed NCIT Date becomes a variable with a Date scale (it was Text); values that are not dates are skipped and reported.
- The unknown-ARC 404 of every BrAPI route is in the BrAPI envelope (`metadata.status`); its message is unchanged.

### Migrations

They run with the chart's migration job. `0012` is the rebuild described under Breaking; the others add a table, columns, a job kind and a narrower index, and change no data.

- `0011_api_token_scopes`: `api_token.scopes` (`{read}` for every existing token).
- `0013_arc_write_credential`: the table `arc_write_credential`.
- `0014_write_blocked_files`: `ro_crate_staging.write_blocked_files`.
- `0015_write_report`: `ro_crate_staging.write_report`.
- `0016_w9_await_ci`: the job kind `await_ci`, `etl_job.commit_sha`, `pipeline_id`, `crate_built_at`, `ro_crate_staging.crate_commit`; the index `etl_job_one_active_per_arc` now covers import jobs only.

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
