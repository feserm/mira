# Plan: writing observations back into the ARC

The design is [ADR 0007](adr/0007-write-back-observations.md). This plan cuts it into stories that
can each be reviewed, merged and tested on their own, in dependency order. Every story ends with
`pnpm check`, `pnpm lint` and the server test suite **with** `TEST_DATABASE_URL` set (the database
suites are skipped without it, see [testing.md](testing.md)).

## Goal

GridScore exports its scores to MIRA (`POST /observationunits`, then `POST /observations`), MIRA
commits them into the ARC on PLANTdataHUB as `MIRA[bot]`, and after the ARC's CI has rebuilt the
RO-Crate, MIRA's own import serves them through `GET /observations`, unchanged.

**Done when** a real GridScore export against staging, written into a scratch ARC, comes back
through `GET /observations` with the same unit, variable, value, timestamp (to the second) and
collector, and a second, unchanged export writes no commit.

## What is settled

From the spikes and captures (details in the ADR's Context):

- GridScore re-sends every observation on every export, without IDs. A correction is a new
  observation with a new timestamp. The key is `(unit, variable, timestamp)`.
- `POST /observationunits` must echo GridScore's own unit with the server's `observationUnitDbId`
  and `observationUnitName`, matched by study and grid position. Verified in captures A4, A6, A11
  and A12.
- Appending to an LFS file needs the manual LFS upload. The commits API stores the content in git
  otherwise. Creating a file is converted automatically.
- `main` is protected for Maintainers by default (community edition: role rules only).
- ARCtrl round-trips the assay workbooks from and to bytes, keeping everything in its model, and
  writes `Performer` and `row=` cells that read back correctly. What is outside the model (formatting,
  extra sheets, comments) is dropped, and that is accepted (decision 5).

## Stories

| #   | Story                                          | Depends on | Size   | State |
| --- | ---------------------------------------------- | ---------- | ------ | ----- |
| W1  | Reader: datetimes, collector, `row=` selectors | none       | small  | done  |
| W2  | Deterministic IDs                              | none       | small  | done  |
| W3  | CORS for BrAPI, and a `write` scope on tokens  | none       | medium | done  |
| W4  | Write credential per ARC, and readiness check  | W3         | large  | done  |
| W5  | `POST /observationunits` (resolve only)        | W3         | small  | done  |
| W6  | Batch planner (pure: what to append where)     | W1         | large  | done  |
| W7  | GitLab writer (commit, LFS, lock)              | W4, W6     | large  | done  |
| W8  | `POST /observations` endpoint                  | W2, W5, W7 | medium | done  |
| W9  | Re-import after the ARC's CI                   | W7         | medium | done  |
| W10 | End-to-end acceptance, docs, release           | all        | medium | open  |

W2, W3 and W6 can run in parallel. W6 is the riskiest piece of logic and has no external
dependency, so it is worth starting early.

### W1. Reader (done)

`parseObservationDate` reads full ISO datetimes, with or without a colon in the offset, as UTC.
A datetime without an offset is read as UTC, not as the server's local time. The collector comes
from the process agent (the assay's `Performer`), and a nameless `#Person_` gives null. Rows are
placed by `row=` selector, counting records, not lines. Files: `etl/datamap.ts`,
`etl/observations.ts`, tests in `observations.test.ts` and `load.test.ts`, and the fixture
builder `test-support/datamap-fixtures.ts`.

### W2. Deterministic IDs

**Why:** the `POST /observations` response must carry the `observationDbId` that a later `GET`
serves, but the row only reaches the database with the next import. IDs were random
(`defaultRandom()`) and only kept stable by the upsert.

- In `load.ts` `upsertArcScoped`: set `id = uuidv5(`${arcId}|${table}|${sourceId}`, MIRA_NAMESPACE)`
  for every arc-scoped table, not only observations. That gives one rule, and observation units
  need it too (their IDs go into GridScore).
- Existing rows: **re-import every ARC** (decided 2026-12-17). No data migration rewrites IDs:
  a documented step clears the arc-scoped data and re-runs the ETL. MIRA is not in production
  ([ADR 0005](adr/0005-faithful-arc-view.md)), so nothing outside depends on the old IDs. The
  release note says so.
- Export the ID function from one module, `brapi/ids.ts`, so W8 computes the same ID without the
  database.
- **Freeze the observation `sourceId` format** (`path|sample|variable|instant`) with a test that
  fails when it changes.
- Tests: the same ARC imported into two empty databases gets the same IDs. Two ARCs with the same
  source IDs get different IDs.

Done: `brapi/ids.ts` (`brapiId`, v5 on `node:crypto` SHA-1, checked against RFC 9562
vectors), `upsertArcScoped` sets the id for every arc-scoped table and refuses a row without a
`sourceId`, `observationSourceId` in `etl/observations.ts` with a freeze test. The documented step is
migration `0012_deterministic_ids` (empties the BrAPI tables and queues a rebuild, as 0010 did), not an
operator step: the upsert never rewrites an id, so a skipped step would leave random ids that W8's
answers never match. Link tables (`trial_contact`, `study_contact`, `study_observation_variable`) keep
random ids: they have no `arc_id` or `source_id` and their ids are never served.

### W3. CORS and the token `write` scope (done)

**CORS** ([ADR 0007](adr/0007-write-back-observations.md) section 10). GridScore is a browser app
and sends credentials, and MIRA sends no CORS headers today, so GridScore cannot even read from
MIRA.

- In `hooks.server.ts`, for paths matching `BRAPI_PATH`, answer `OPTIONS` preflights **before**
  `handleBetterAuth`. Only an allowlisted `Origin` that asks for `authorization` in
  `Access-Control-Request-Headers` gets a 204 with `Access-Control-Allow-Origin: <origin>`,
  `Access-Control-Allow-Credentials: true`, explicit methods (`GET, POST, PUT, OPTIONS`) and
  headers (`authorization, content-type`), `Access-Control-Max-Age` and `Vary: Origin`.
- Actual responses: add the same origin headers **only when the request carried an
  `Authorization` header** and the origin is allowlisted. A cookie-only cross-origin request gets
  none, so the browser blocks it and the session cookie cannot be used from another site.
- Configuration `BRAPI_CORS_ORIGINS` in `env-schema.ts` (comma-separated exact origins, default
  `https://gridscore.hutton.ac.uk`, no wildcards, validated as origins). Document it in
  `.env.example` and in the Helm values.
- Keep the security headers on every response. Preflights skip the request log and metrics,
  like the probe paths do.
- `docs/security-headers.md` gets a CORS section.

**`write` scope** ([ADR 0001](adr/0001-api-tokens.md) gets an amendment line):

- Migration: `api_token.scopes text[] not null default '{read}'`. Allowed values are `read` and
  `write`, and `write` implies `read`.
- `/account/tokens`: a checkbox "Can write observations into ARCs", off by default. The list shows
  the scope. Use the Svelte MCP tools (CLAUDE.md).
- `authenticateBrapi(event, { write: true })`, or a separate `requireWrite(event)`, which W5 and W8
  call: a token without `write` is a **403** in the BrAPI envelope. A session cookie never writes
  (writes come from clients with tokens), so it is a 403 too.
- Tests: preflight from an allowed origin, from an unknown origin and without
  `authorization`; a cookie-only cross-origin GET gets no CORS headers; a token GET from an allowed
  origin gets them. A read token on a write route is a 403, a write token passes, a cookie is a 403. The token form creates both kinds.

This story also lets GridScore **import** a trial from MIRA (GETs only), which is worth trying on
staging before any write exists. It shows whether MIRA's units, variables and positions satisfy
GridScore.

### W4. Write credential per ARC, and readiness

- Table `arc_write_credential`: `arc_id` (FK `ro_crate_staging`, cascade), `kind`
  (`project_service_account`), `secret_encrypted`, `bot_user_id`, `bot_username`, `expires_at`,
  `scopes`, `created_by`, `created_at`, `validated_at`, `last_error`. One active row per ARC.
- **Encryption:** better-auth's `symmetricEncrypt`, as for the stored OIDC tokens, but with a
  **dedicated key `WRITE_CREDENTIAL_KEY`** (decided 2026-12-17), so rotating `BETTER_AUTH_SECRET`
  (which signs everyone out) does not wipe write access. Required in `env-schema.ts` only when
  write-back is used; its own rotation section in `docs/secret-rotation.md` (rotating it means
  every ARC owner re-enters the token, unless a re-encrypt step is added).
- Storing it happens on the `/arcs/[id]` page, as a form action. Only a user who is a **Maintainer of
  that ARC** (`GET /projects/:id` with their own OIDC login, `permissions`, or the members API) may
  store, replace or remove it. The token is never shown again, only the bot name and the expiry.
- Validation on save: `GET /personal_access_tokens/self` (scope `api`, active, not revoked,
  expiry), then `GET /user` for the bot, then a membership with access level 30 or higher in
  **this** project.
- **Readiness**, shown on the ARC page and used by W8 before any commit:
  - the credential exists, is valid and is not about to expire;
  - the protected-branch rules of the default branch allow the bot's role to push;
  - otherwise, the exact fix ("make MIRA[bot] a Maintainer" or "allow Developers to push").
- A credential resolver interface, `resolveWriteCredential(arcId)`, project first, so group and
  instance service accounts can be added later without touching the routes.
- Tests with `test-support/gitlab-stub`: valid, wrong scope, expired, not a member, Developer with
  `main` protected, non-maintainer tries to store. The secret never appears in a response, a log
  or the page data.

Spike (2026-12-17, PLANTdataHUB 19.6.1-ee, free plan, GETs only on the bot's project): the service
account's token reads `/personal_access_tokens/self`, `/user`, its own `members/all/:id` and
`repository/branches/:default`; a Maintainer's OIDC token reads `/user` and `members/all/:id` (also the bot's) and the
protected-branch rules. Whether a **Developer** may read `protected_branches` was not settled (no Developer token, and
GitLab's source does not say), so readiness does not read the rules at all (decided 2026-12-17): it asks GitLab
`GET /repository/branches/:default` **with the bot's token** and uses `can_push`, GitLab's own answer for that account.
`permissions.project_access` is null for an Owner through a group, so roles come from `members/all/:id`.

Done: table `arc_write_credential` (migration `0013`), `write/secret.ts` (`Secret`, redacted in JSON, strings and
`inspect`; `symmetricEncrypt` under `WRITE_CREDENTIAL_KEY`), `write/gitlab-checks.ts` (the GitLab questions, each with its
fix), `write/credential.ts` (`storeWriteCredential`, `removeWriteCredential`, `checkWriteReadiness`,
`resolveWriteCredential` over a list of `WriteCredentialSource`s, the project one first), the panel on `/arcs/[id]`
(`WriteCredential.svelte`, actions `storeWriteCredential` and `removeWriteCredential`). Choices beyond the bullets:

- **"Used" is an explicit switch**, `WRITE_BACK_ENABLED=true`, which makes `WRITE_CREDENTIAL_KEY` required (32+
  characters, not `BETTER_AUTH_SECRET`). The key alone does not switch it on, so a key lost from a Secret stops the app
  with a message instead of turning write-back off unnoticed. Chart: `writeBack.enabled`, `secrets.writeCredentialKey`
  (web pods only; W9 adds the worker).
- **Validation on save** also requires the token to belong to a bot (`/user` `bot: true`): a person's PAT is refused
  (confirmed 2026-12-17, as ADR 0007 decides).
  The Maintainer check is fresh (no cache), with the user's own login, `members/all/:id` level 40 or more.
- **Readiness** runs live on every call (page load and, in W8, each write): token valid with `api`, same bot as stored,
  Developer or more, not within a day of its expiry (`EXPIRY_BLOCK_MS`; a warning from 30 days), then `can_push`. The
  outcome is written to `validated_at` / `last_error`. Up to five GitLab calls; not cached (decided
  2026-12-17), so a revoked token or a changed branch rule shows at once. Revisit if W8 needs it.
- **History:** replacing or removing sets `removed_at` and clears the secret (a check constraint), so who stored which
  bot stays visible. One active row per ARC by a partial unique index; saves are serialized per ARC. A credential needs
  the ARC's staging row (it is imported at least once).
- Rotation: `docs/secret-rotation.md`, second part. No re-encrypt step: owners store the token again.

### W5. `POST /observationunits` (resolve only)

- New handler next to the GET in `src/routes/[repo]/brapi/v2/observationunits/+server.ts`: `authenticateBrapi`, the
  write check from W3, then `resolveReadableArc`.
- For each posted unit: find the unit of that `studyDbId` with the same `positionCoordinateX` and
  `positionCoordinateY`. Reply with **the posted object**, its nested `observations` set to `null`,
  and the server's `observationUnitDbId` and `observationUnitName` swapped in. Reply only with the
  posted units, in their order.
- No match, or more than one match: a per-unit error in `metadata.status`, and the unit is left
  out. Never create a unit, and never change a stored one.
- The body is limited in size (1,100 units with nested observations is about 380 KB; allow 5 MB).
- Fixture tests from the anonymized captures (A12 body in, expected reply out).

Done: the `POST` in `observationunits/+server.ts`, the matching in `write/resolve-units.ts` (pure), and
`brapi/body.ts` (`readJsonBody`, counts bytes as they arrive, 413 over 5 MB, 400 for bad JSON). Choices
beyond the bullets:

- Coordinates are compared as text after trimming, with integers read as numbers (`"07"` is `7`).
  Only units of this ARC are searched, so a `studyDbId` of another ARC's study matches nothing.
- A field GridScore does not send gets BrAPI's empty default (`additionalInfo: {}`,
  `externalReferences: []`), as in the mock replies GridScore accepted. Everything it sent is echoed.
- Per-unit errors name the index, study and position, and say that MIRA does not create units.
- adapter-node's `BODY_SIZE_LIMIT` (512 KB by default) applies before the handler sees the body, and
  the B2 units body is 376 KB. Decided 2026-12-17: the Dockerfile and the chart
  (`config.bodySizeLimit`) set it to `5M`, for every route.
- Fixtures: `fixtures/gridscore/a12-units.json` (five exports) and `b2-units.json` (the same 24 plots
  as `b2-export.json`), from `make-fixtures.py` with the same name mapping as the observation bodies.
  `arc-access.test.ts` now also lists the `POST` handlers from the file system.

### W6. Batch planner (pure)

A pure module, `src/lib/server/write/plan.ts`, with no database and no GitLab. From (the posted
observations, the ARC's units and variables, the parsed data files with their datamaps, the
current assay tables) it produces either a **plan** (for each data file, the rows to append, and
for each assay, the assay rows to append, plus the per-observation outcome) or "nothing to do".

- Resolve the unit by ID, then the variable by ID, which must be a datamap column. Normalize the
  value with the reader's `normalizeValue`: categories are rejected, a number out of range is kept
  and reported.
- **Idempotency:** the key `(unit, variable, instant)` against every observation already in the
  ARC's data files, read with the reader's own functions. Known with the same value: no-op. Known
  with a different value: a 409 for that observation.
- **Routing** ([ADR 0007](adr/0007-write-back-observations.md) section 4): a data file whose
  datamap has the column, preferring files already linked to samples of the unit's study, then the
  last assay in investigation order. Whether that order means time or stage in real ARCs is not
  known yet (decided 2026-12-17: keep the rule, **report every tie-break** in `import_report` with
  the candidates and the one chosen, and revisit after the staging run).
- **Rows:** group by `(unit, instant, collector)`, one wide row each, with empty cells for other
  variables. The date column gets the ISO instant with its offset as sent. The sample-name
  column gets the unit's sample name if the file has one. The new row numbers are computed with
  the **reader's** parser on the current content (records, not lines), and the content is
  serialized with the file's own delimiter and line ending, with no trailing blank line.
- **Assay rows** through ARCtrl: one row per new data row, with `file#row=N`, the sample as input,
  and `Performer` (the column is added if missing, empty for old rows). Work on bytes in memory
  (the bytes-based workbook API, or a temp file inside the worker's own directory).
- **The central test:** apply the plan to the in-memory files, rebuild the crate parts the reader
  needs (process nodes with `row=` and the agent), run `buildObservations` on the result, and
  assert that exactly the posted observations come out, with collector and instant. Then post
  again and expect nothing to do. Run it on the A12 and B2 fixtures.
- Spike first (one hour): ARCtrl assay workbook from and to **bytes** in Node, and whether a
  `Performer` column added to a workbook edited by hand in Excel survives. This is ADR open
  question 6. **Done** (`spikes/arctrl-xlsx-bytes/README.md`): the bytes API is FsSpreadsheet's
  `Xlsx.fromXlsxBytes`/`toXlsxBytes`, bundled in ARCtrl but not exported from its index
  (`src/lib/server/write/assay-workbook.ts`); content outside ARCtrl's model is dropped (decision 5).

Built as `src/lib/server/write/plan.ts` (`planBatch`), with these choices beyond the bullets above:

- The sample-to-file links come from the **assay workbooks as they are in git**, rebuilt with
  ARCtrl over the stored crate, not from the stored crate alone: the crate lags git until the ARC's
  CI has run, and a second export in that window would otherwise append the first one again.
- A data file can take rows only if the reader reads it, it has a date column, and an assay table
  with an `Input [Sample Name]` column has it as output. A variable no such file can take, a data
  file that could not be downloaded (repeats could not be ruled out), an unreadable workbook, and a
  non-ASCII row for a file that is not UTF-8 reject the batch (`BatchRejected`).
- A new assay row copies the protocol, parameter and component cells of the table's last row for
  that file; characteristics, factors and comments describe one sample and stay empty.
- Every outcome carries its deterministic `observationDbId` (also for no-ops), which W8 returns.
- Fixtures: `src/lib/server/test-support/fixtures/gridscore/` (A12, B2 trimmed to 24 plots),
  generated by `spikes/gridscore-mock/make-fixtures.py`: names replaced, values kept.

### W7. GitLab writer

`src/lib/server/write/gitlab.ts`, which turns a plan into one commit.

- **Under a per-ARC advisory lock** (the same lock family as `etl/queue.ts`): fetch the default
  branch head, the current data files and the assay workbooks at that commit, re-run the planner
  on them (so the idempotency check is against git, not against the database), and stop if there
  is nothing to do.
- Is a data file LFS? Read it without `lfs=true` and check for the pointer header. If so, the
  content comes through the redirect (never send the token to the storage host, as `extract.ts`
  does).
- LFS upload: `sha256` and size, a batch API `upload` request (Basic auth, bot username and token),
  `PUT` to the given URL without `Transfer-Encoding`, then the `verify` step if offered. Then commit
  the **pointer text**.
- One `POST /projects/:id/repository/commits` with an `update` action for every file and
  `last_commit_id` for each, branch = default, author MIRA[bot], and a message with trailers
  `Uploaded-By:` (token owner and GridScore `uploadedBy`) and `Via: MIRA <version>`. No `[skip ci]`:
  the crate must be rebuilt.
- A stale `last_commit_id` gets one retry from a fresh read, then a 409 or 503 to the client.
- After the commit: read every LFS file raw and confirm it is still a pointer. If not, flag the
  ARC (the ARC page shows it) and refuse further writes to that file.
- The egress for the LFS upload host: check `docs/network-policy.md` (ADR open question 2). The
  first staging write shows the host.
- Tests against the GitLab stub: plain file, LFS file, object already present (no upload offered),
  stale head, protected branch 403, upload succeeds but commit fails (harmless orphan, retry
  reuses it).

Spike (2026-12-17, PLANTdataHUB 19.6.1-ee, scratch ARC `feser/gridscore`, project 3657, with its own project service
account; **one commit**, `b5c9f0db`, which appends one empty line to `assays/field_trial/dataset/df.csv`: the reader drops
blank lines, so it adds no data; settings unchanged):

- **LFS batch API:** `POST <project web url>.git/info/lfs/objects/batch`, Basic auth with the bot's username and token. The
  token's scope `api` is enough (no `write_repository`). The `upload` action's `href` is
  `<project web url>.git/gitlab-lfs/objects/<oid>/<size>` and its headers are `Authorization: Basic ...`,
  `Content-Type: application/octet-stream` and `Transfer-Encoding: chunked`; Node's fetch refuses the last one outright, so it is
  dropped. The `PUT` answers 200 with an empty body. **`verify` is not offered.** Asked again, a stored object gets no actions.
- **Upload host:** PLANTdataHUB itself, so no egress beyond it for the upload (ADR open question 2).
- **The pointer stays a pointer:** after an `update` action with the pointer text, the file read without `lfs=true` is exactly that
  pointer; with `lfs=true` it is the new content (sha256 and size as in the pointer).
- **Stale `last_commit_id`:** `400 {"message":"The file has changed since you started editing it: <path>"}`, not a 403. The check is per
  file (the file's last commit), not on the branch head. A protected-branch refusal was not provoked (that needs a settings change);
  GitLab's text for it is `403 You are not allowed to push into this branch`.
- **`lfs=true` redirects** with `302` to `s3.bwsfs.uni-freiburg.de` (pre-signed, `X-Amz-Expires=600`). On Node 24, fetch drops
  `Authorization` on that cross-origin redirect (so Extract, which sends `Authorization: Bearer` and follows redirects, never sends the
  token there: confirmed) but **forwards `PRIVATE-TOKEN`**: no code may use that header. The web and worker pods need egress to that host
  (`docs/network-policy.md` section 6).
- The raw file endpoint returns `X-Gitlab-Last-Commit-Id` (and `X-Gitlab-Size`, `X-Gitlab-Content-Sha256`), so one read gives a file and its
  `last_commit_id`. The commit's author defaults to the bot (`MIRA[bot]`, `<bot username>@noreply.git.nfdi4plants.org`). The commit
  started a pipeline; `GET /repository/commits/:sha` showed its `last_pipeline` (`source: push`, `success` after 23 s). Whether the
  `POST` answer carries it was not recorded (ADR open question 1, W9).

Done: `src/lib/server/write/gitlab.ts` (`commitBatch`), the stub's repository (`test-support/gitlab-repo-stub.ts`, behind
`stubGitlab(...).repo(...)`), column `ro_crate_staging.write_blocked_files` (migration `0014`) and its list on the ARC page. Choices
beyond the bullets:

- **The lock:** `lockArcWrite` in `etl/queue.ts`, a transaction-scoped advisory lock like `lockArc` but in its own namespace
  (`0x4d57`), so a write and a Load of the same ARC do not wait for each other (a commit touches no BrAPI table); two writes do, across
  pods, for at most 60 s (`WRITE_LOCK_WAIT_MS`, then `WriteConflict('busy')`). In one process, writes to one ARC queue in memory first,
  so a queue holds one pool connection, not one each.
- **What is read:** the assay workbooks the stored crate's investigation lists (`hasPart` of the root dataset, in that order: the
  investigation order the planner needs), and the data files of the datamap linked by the workbooks as they are now; all at the head
  commit, not the branch name, so every file comes from the same commit. A workbook missing at the head is skipped; a missing data file
  goes to the planner as unreadable and rejects the batch.
- **LFS read:** the writer follows the `lfs=true` redirect itself (`redirect: 'manual'`), sends the token only to the PLANTdataHUB origin,
  refuses a plain-HTTP storage URL, and checks the object against the pointer (sha256, size). An object missing from storage, or GitLab
  answering with the pointer, makes the file unreadable for the planner.
- **LFS upload:** the action's headers as given, without `Transfer-Encoding`, and without `Authorization` should an action ever point
  off PLANTdataHUB. The batch endpoint is built from the project's `web_url`, which must be on the PLANTdataHUB origin.
- **The commit:** non-LFS files go as base64 (workbooks are binary, and a data file need not be UTF-8), LFS files as the pointer text.
  Author `MIRA[bot]`, e-mail `<bot username>@noreply.<PLANTdataHUB host>` (what GitLab sets by default, made explicit). Message: a
  summary line, one line per changed file with its row numbers, then `Uploaded-By: <owner> (MIRA token)`, one
  `Uploaded-By: <value> (client)` per distinct `uploadedBy`, and `Via: MIRA <package.json version>`. No `[skip ci]`.
- **Errors:** `BatchRejected` (planner, a blocked file, an unimported ARC), `WriteRefused` (401/403/404 from GitLab with the service
  account, with the fix; W8 answers 403), `WriteConflict` (`stale` twice or `busy`; W8 answers 409 or 503), `GitlabUnavailable`
  (timeouts, 429, 5xx). A 5xx on the commit itself is ambiguous (the commit may exist); a retry is safe because the planner finds the rows.
- **After the commit,** every LFS file is read back as stored at the new commit. One that is not the pointer sent goes into
  `write_blocked_files` (path, commit, reason, time); the ARC page's write-back panel lists it with the fix (store it in LFS again), and
  a later batch that would write to it is rejected. The writer lifts the block itself when it next reads the file as a pointer. A check
  that could not be made is returned as `unchecked` and logged, not blocked.

### W8. `POST /observations`

- Handler order: `authenticateBrapi`, the write check, `resolveReadableArc`, then readiness (W4) to
  answer early with the fix, then the planner and the writer (W6, W7).
- Structural failures are a 4xx or 5xx for the whole batch with nothing written ([ADR 0007](adr/0007-write-back-observations.md)
  section 5). Row-level failures: write the rest, list them in `metadata.status`, and add them to
  `import_report` so the ARC page shows them.
- **Response:** 200 with every posted observation (new and already present), each with its
  deterministic `observationDbId` (W2) and the resolved names. A `metadata.status` INFO entry says
  the data appears in GETs after the ARC's next import.
- Request logging and metrics: count batches, observations written, no-ops and rejections. Never
  log values or the token.
- A replay test with the anonymized A12 export sequence (first export, an unchanged re-export with
  no commit, new observations, a correction) against the stub.

Done: the `POST` in `observations/+server.ts`, the reply in `write/observations-reply.ts` (pure), the write report in
`write/report.ts` (column `ro_crate_staging.write_report`, migration `0015`), and the batch's outcome on `locals.write` for the
request log and two metrics. Choices beyond the bullets:

- **Status codes** (ADR section 5, nothing written in any of them, every one in the BrAPI envelope): readiness `not-ready` and
  `WriteRefused` are **403** with the fix in the message (`... Fix: ...`); `BatchRejected` is **422** (the body is well formed, the
  ARC cannot take it: a variable no file can take, an unreadable data file or workbook, a blocked LFS file); an ARC with no
  `raw_ro_crate` or no observation units is **409** (the ARC's state, not the request, is wrong; the writer's own "not imported"
  cannot be reached, as `resolveReadableArc` already needs the staging row); `WriteConflict` `stale` is **409**, `busy` **503**;
  `GitlabUnavailable` and readiness `unavailable` are **503**. Every 503 carries `Retry-After: 30`. Anything else is a 500 in the
  envelope saying a retry is safe (the planner finds rows already written). Messages that passed through a GitLab call have the
  credential's value replaced before they reach the client or the log, though GitLab is not expected to echo it.
- The unknown-ARC 404 of `resolveReadableArc` is now in the BrAPI envelope too (`brapiError`), for every BrAPI handler; its
  `message` is unchanged, so an unknown and an unreadable ARC still answer byte for byte the same.
- **The reply** echoes every observation written or already present, in the posted order, as the posted object (W5 style:
  `additionalInfo: {}` and `externalReferences: []` when not sent) with `observationDbId`, `observationUnitName`,
  `observationVariableName` and `studyDbId` (the unit's) swapped in. BrAPI's `Observation` has no study name. The value and
  GridScore's `germplasmDbId`/`germplasmName` stay as sent, although the file gets the reader's normalized value. `metadata.status`
  starts with one INFO entry (counts, the commit or "no commit", and that the observations appear in GETs after the next import,
  to be started on the ARC page until W9), then an ERROR per rejected observation (`Observation at index N (reason): ...`), and
  WARN entries for tie-breaks, planner warnings, files blocked by this commit, LFS files that could not be checked after it, and
  a credential that expires within 30 days. An empty array is a 200 with no commit.
- **`uploadedBy`:** the token's user's name (its id if the name is empty) and the distinct `uploadedBy` strings of the body. Items
  that are not objects and fields that are not text read as missing, so the planner rejects them row by row.
- **`import_report` is not touched** (decided here, ADR section 5 and decision 3 named it): Transform rewrites it on every import,
  and these entries are about writes. They go into their own column, `write_report`, which imports leave alone: row-level
  rejections, structural rejections (`batch-rejected`), tie-breaks and planner warnings. Each entry names the unit and variable by
  name and the posted timestamp, never a posted value or the uploader. GridScore re-sends everything, so an entry is keyed by kind
  and message, and a repeat moves `lastAt` and `count`; the newest 50 are kept. The ARC page's write-back panel lists them in a
  collapsed "Write report". There is no way to clear it yet; entries age out.
- **Logging and metrics** go through the existing request path: the handler leaves `locals.write` (outcome `committed`, `nothing`,
  `rejected`, `refused`, `conflict`, `unavailable` or `error`, and the counts posted/created/exists/rejected, the commit), and
  `observeRequest` adds it to the request line (`writeOutcome`, `writeCreated`, ...) and counts `mira_write_batches_total{outcome}`
  and `mira_write_observations_total{outcome}` (the existing `outcome` label name, so the label vocabulary does not grow). The
  `request_logs` row stays the ordinary one (route pattern, method, status, time): no column was added. A batch counts from a
  valid array on; auth failures and a body that is too large or no array are only request lines.
- Tests: `observations/post.test.ts` (the A12 replay with every returned `observationDbId` checked against a Transform of the
  repository, the auth cases, every structural failure with no commit, the body limits, the credential in no answer and no log
  line); the "busy" case shortens the lock wait by mocking `lockArcWrite`. `arc-access.test.ts` lists the new `POST` and accepts the
  readiness 403 (with its fix) as getting past the access check. `report.test.ts` and `observability.test.ts` cover the merge and
  the request line.

### W9. Re-import after the ARC's CI (done)

- After a commit, the worker gets a job (`etl/queue.ts`) with the commit SHA. It reads the pipeline
  from the commit response (`last_pipeline`, ADR open question 1) or `GET /pipelines?sha=`, and polls
  its jobs with backoff, up to a few minutes. When the job **ARC RO-Crate** is `success`, it queues
  Extract for the ARC. On `failed` or a timeout, it records the error on the ARC page.
- The queue keeps one active job per ARC (`enqueue` returns the queued or running one, index
  `etl_job_one_active_per_arc`). So two writes in a row queue one Extract, but there is a catch:
  if the active job is **already running**, it may have fetched the crate from before this
  commit, and returning it would lose the write until the next import. The job must therefore
  record which commit it extracted, and W9 enqueues again once that job ends if its commit is older
  than the write. A rerun of the CI job changes nothing.
- The polling uses the service account's token (it can read pipelines), not a user's login.

Spike (2026-12-18, PLANTdataHUB GitLab 19.6, read-only, test ARC `miappe-topictable/gridscore-barley-trial`, project 4800):
`GET /repository/commits/:sha` carries `last_pipeline` and `GET /pipelines?sha=` finds the same pipeline. A push runs
`quality_report_generator` and `ARC RO-Crate` (stage `arc_json`, about 12 s; the pipeline under a minute). **The crate is not
built "per commit" as a package of its own:** it is the generic package `isa_arc_json`, a single version `0.0.1`, that collects a
new `arc-ro-crate-metadata.json` from every pipeline (24 files after 7 pipelines); the download by name answers `302` to object
storage and serves the newest. Each package file lists the pipeline (with its `sha`) that built it and its `file_sha256`, and
the sha256 of the download matched the newest file's. A listing before or after the download cannot tell which file was served
(a new one may land in between); the download's own hash can. Order is not a commit relation either (a re-run of an old
commit's pipeline makes a newer file from an older commit): `GET /repository/merge_base?refs[]=&refs[]=` answers whether one
commit is in another.

Done: `etl/ci-wait.ts` (the wait), `etl/ci.ts` (the GitLab calls), `etl/write-token.ts` and `etl/worker-execute.ts` (the worker's
token and dispatch), the job kind `await_ci` and the columns `etl_job.commit_sha`, `pipeline_id`, `crate_built_at` and
`ro_crate_staging.crate_commit` (migration `0016`), the line in the ARC page's write-back panel, and the worker's
`WRITE_CREDENTIAL_KEY` in the chart. Choices beyond the bullets (decided with the owner 2026-12-18):

- **The token is the ARC's write credential, for the wait and for the import it queues** (decision 1): a write arrives with an API
  token whose owner's login may be stale, and the service account (Developer or more) may read the pipelines, the repository and
  the package. If the credential is gone, unreadable or expired, the token owner's login is the fallback; if that fails too, the
  job fails with a message saying both. So the worker now reads `WRITE_CREDENTIAL_KEY` (chart: `worker-deployment.yaml`, when
  `writeBack.enabled`). That was needed anyway: the worker gets `WRITE_BACK_ENABLED=true` from the shared ConfigMap, and the
  environment check refuses that without the key, so with write-back on, the worker would not have started. An import someone
  starts on the ARC page still runs as them.
- **The wait is an `etl_job` of kind `await_ci`, one per commit** (decision 2), queued by `POST /observations` right after the
  commit (a failure to queue it only changes the reply's note). It is durable, leased and retried like any job, but **each claim is
  one check**: the job asks PLANTdataHUB once, then ends or goes back to the queue due again later (`queue.snooze`, the runner's
  `again` outcome; the attempt is not counted, so attempts count failures only). Waiting holds no worker slot, and a restart, a
  rollout or a lost lease means the next claim checks again. Backoff: a quarter of the time waited, 5 to 30 s; the time allowed is
  10 minutes from the commit (`CI_TIMEOUT_SECONDS`; the measured pipeline takes under one, shared runners can queue). The unique
  index `etl_job_one_active_per_arc` now covers the import kinds only, so waits never block or deduplicate an import; the ARC page's
  "latest job", the queue metrics and `enqueue` look at imports only.
- **A check**, until the crate is built: the commit's pipeline (`last_pipeline`, else `/pipelines?sha=`; none yet means wait), then
  the newest run of its `ARC RO-Crate` job. `success` records `crate_built_at`; `failed`, `canceled`, `skipped`, or a pipeline that
  ended without that job, fails the wait (`ci-failed`); still running at the deadline fails it (`ci-timeout`). A delayed claim
  never times out a CI that succeeded meanwhile: the deadline is applied only to what the check sees. Once the crate is built: if
  `ro_crate_staging.crate_commit` contains the write (`merge_base`), nothing is queued; else `enqueue` a `full` import with
  `commit_sha`. A newly created or a **queued** `full` import ends the wait (it has not extracted yet and reads the new crate); a
  **running** import, or a queued `transform`/`load`, makes the wait check again every 10 s and, once it has ended, decide again
  from the commit that import recorded.
- **Extract records the crate's commit:** it hashes the downloaded crate and takes the newest package file with that sha256 and
  the newest pipeline that built it (`crate_commit`). Not knowing it (no match, the package cannot be listed) fails nothing: a wait
  then queues one more import. **The data files are now read at that commit**, not at the head of the default branch, so the
  files and the crate agree; without a known commit, still the default branch.
- **The ARC page** (decision 3): the write-back panel shows the newest write's re-import: waiting for the CI, crate built and waiting
  for the running import, done, or why not (with the pipeline or job link and "start the import on this page"), and the page polls
  while a wait is active, without disabling the import buttons. A failure or timeout also goes into the write report (kinds
  `ci-failed`, `ci-timeout`; commit and link, no value). `POST /observations`' INFO note now says MIRA re-imports by itself.
- **No token** in a log line, an error, a job row or page data: the token is a `Secret` up to the `Authorization` header, and the
  errors of `ci.ts` name only the call and the status. The tests check the log lines and every `etl_job` row.
- Tests: `etl/ci-wait.test.ts` (real Postgres, the stub's repository with a CI model: pipelines, jobs with re-runs, `merge_base`,
  the crate package with sha256 and pipelines). Pipeline success leads to a real import that reads the commit with the bot token,
  and reads the data files at the crate's commit although a later push exists; failure and timeout (and no pipeline, no crate
  job); a re-run of the job; two writes while an import is queued give one import; a write while an import from an older commit
  runs gives a second import once it has ended; an import at or past the write gives none; a stopped worker and then a dead one in
  the middle of polling. `post.test.ts` checks that a commit queues one wait and a no-op none.
- **Not verified:** a real pipeline after a real write (W10's staging run); a GitLab answer to `merge_base` for a commit it does not
  have (taken as "not contained", which at worst queues one import too many).

### W10. Acceptance, docs, release

- **Fixtures:** anonymized, trimmed copies of the A12 and B2 request bodies in
  `src/lib/server/test-support/fixtures/gridscore/` (names replaced, values kept). The raw captures
  in `spikes/` are never committed (colleagues' names).
- **End to end on staging:** a scratch ARC with its own project service account, GridScore against
  staging MIRA, the full A12 sequence, then `GET /observations` compared with what was posted. This
  settles ADR open questions 1, 2, 4 and 7.
- **Docs:** a guide for ARC owners (create the project service account, its role and the push rule,
  store the token in MIRA, what "ready" means, eventual consistency); an API note for client
  authors (the units-POST contract, idempotency, the token scope, CORS); a release note.
- Remove `spikes/` or move the mock to `scripts/` once the acceptance run is done.

Done so far (2026-12-18), everything but the run:

- **Docs:** [write-back-guide.md](write-back-guide.md) for ARC owners (what a write changes in the ARC, how to prepare
  it, the service account and its two setups, storing the token, every "not ready" message with its fix as the code
  has it, the re-import and its failures, the write report, blocked LFS files); [write-back-api.md](write-back-api.md)
  for client authors (both POST contracts, idempotency, every status code, `metadata.status`, eventual consistency,
  the `write` scope, CORS); the "Unreleased" release note (write-back, what operators set, migrations `0011` and
  `0013` to `0016`, Extract reading data files at the crate's commit, and the reader changes since 0.2.0). The run's
  checklist is [write-back-acceptance.md](write-back-acceptance.md).
- **Fixtures:** the four files in `fixtures/gridscore/` hold no names or e-mails (germplasm `G01`..., people "Ada
  Field", "Ben Plot"), regenerate byte for byte from the raw captures with `make-fixtures.py` (so the values are the
  captured ones), and are used by `plan.test.ts`, `observations/post.test.ts` and `observationunits/post.test.ts`.
  Two collectors' names from the captures were in W1's tests (`load.test.ts`, `observations.test.ts`); they are
  replaced by the same placeholders. They stay in the history of `main` (commit `b101139`).
- **`spikes/`** is git-ignored and stays where it is. The mock was not moved: `make-fixtures.py` needs the raw
  captures, `make-arc.mjs` (which builds the test ARC for the run) needs GridScore's barley export in `data/`, and the
  move is planned for after the run anyway. `mock-brapi.mjs` alone would work without the captures and names no one.
- Found while writing the docs, not changed: a number outside a range is written but not reported (the datamap has no
  ranges; ADR section 5 says "stored and reported"), and a different value for a known key is a row-level `conflict`
  in a 200, not a 409 (ADR section 2).

**Run results** (to be filled in after the run on production, [write-back-acceptance.md](write-back-acceptance.md)
section 5):

- Commits, and the time from commit to served data: _open_.
- Which service-account setup worked, and the default branch's push rule before any change (ADR open question 7):
  _open_.
- What GridScore does with two values for a trait without repeats on re-import (ADR open question 4): _open_.
- The routing tie-break (decision 3): whether "last assay in investigation order" matched what the ARC meant, and
  the order to keep: _open_.
- Anything that differed from "Expected": _open_.

## Decisions (agreed 2026-12-17)

1. **Write credentials are encrypted with a dedicated key**, `WRITE_CREDENTIAL_KEY`, not
   `BETTER_AUTH_SECRET` (W4).
2. **Existing rows are re-imported**, not migrated, when IDs become deterministic (W2).
3. **The routing tie-break stays "last assay in investigation order"**, and every tie-break is
   reported in `import_report`. Whether that order means time or stage is not known yet; revisit
   after the staging run (W6, W10).
4. **Only API tokens with the `write` scope write.** A session cookie on a write route is a 403,
   which also keeps writes out of reach of cross-site request forgery (W3).
5. **Workbooks are written through ARCtrl, and what is outside the ARC model is lost.** Formatting,
   extra sheets, comments and the like are not part of an ARC; MIRA neither checks for them nor
   refuses to write (W6, ADR open question 6).
6. **Every variable the datamap describes in a readable data file is served, measured or not**
   (agreed 2026-12-18). Before, only variables with at least one observation were, so an ARC set up
   for scoring (design and traits, no data yet) served no variables, and GridScore could neither
   import nor post any. An unmeasured variable belongs to the studies whose samples its file is
   linked to. A file that cannot be read (missing, unreadable) still serves nothing
   (`etl/observations.ts`).

## Backlog

- **Writing to a data file that does not exist yet.** Today MIRA writes only to a data file that
  already exists in the repository with at least its header row (the datamap's column headers are
  checked against it), has a date column, and is the output of an assay table with a
  `Sample Name` input; a missing file serves no variables and takes no rows. So to prepare an ARC
  for scoring, its owner has to commit a data file holding nothing but a header, and link every plot
  to it in the assay. That is awkward to explain to biologists, who think of the datamap (which
  traits, which units) as the plan and of the file as the data. Possible direction: when the datamap
  describes a file that is not in the repository, serve its variables, and create the file on the
  first write from the datamap (headers in `col=` order, delimiter from the file name or the
  datamap's format); still open is which assay table and protocol the new rows go to when nothing
  links the file yet. Found preparing the GridScore test ARC for W10 (2026-12-18).

## Out of scope

Creating units or variables (GridScore workflow 2), the merge-request mode, webhooks for
pushes MIRA did not make, the pull path (harvesting a BrAPI server), `PUT /observations`, and a
"latest value only" read view.
