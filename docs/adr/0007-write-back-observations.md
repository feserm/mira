# 0007: Writing observations back into the ARC (`POST /observations`)

Status: proposed. Date: 2026-12-17. Implementation plan: [write-back plan](../write-back-plan.md).

## Context

Until now MIRA only reads: it imports an ARC (an RO-Crate in a PLANTdataHUB GitLab project), and serves it through BrAPI GET endpoints ([ADR 0005](0005-faithful-arc-view.md): MIRA is a faithful, read-only view of what the ARC states). The next step is the other direction: a field-collection app, **GridScore**, writes the observations it recorded back through BrAPI, and MIRA stores them **in the ARC**. This ADR covers that push path for `POST /observations`. A pull path (MIRA harvests another BrAPI server) is planned later and has to produce the same on-disk shape.

The decision rests on spikes against the real PLANTdataHUB (GitLab 19.6, community edition), on ARCtrl 3.2.0, and on captured GridScore traffic (a mock BrAPI server in `spikes/gridscore-mock/`, scenarios A and B). The facts below are measured, not assumed.

**The ARC is a git repository, not a database.** A write is a commit. The commit has to leave data that **MIRA's own ETL reads back as the same observations**. If it does not, the write path is lossy. That is the test the whole design is measured against: write through `POST`, run the real Extract, Transform and Load on the result, and `GET /observations` returns what was posted.

### What GridScore sends (captured)

- Exports are manual and can repeat (per day, per week). One export is one request pair: `POST /observationunits`, then `POST /observations`. About 1,100 observations and 350 KB for a 224-plot trial.
- **Every export re-sends everything**, byte for byte, including observations it sent before. Unchanged re-exports are normal. There are no observation IDs in the request, so nothing but content identifies a repeat.
- **A correction is a new observation.** The edited value comes with a new timestamp; the old value is no longer sent. GridScore never sends the same unit, variable and timestamp with a different value.
- Fields: `observationUnitDbId`, `observationVariableDbId`, `studyDbId`, `value` (always a string), `observationTimeStamp` (`2026-12-17T11:36:12+0100`, local time, offset **without a colon**, to the second; historical imports are local midnight), `germplasmDbId`, `germplasmName`, optional `collector` and `uploadedBy`, `additionalInfo`. Traits entered together share one timestamp.
- **`POST /observationunits` comes first and is a client quirk.** GridScore posts the units that have data, with their observations nested inside and **without unit IDs**, even when the design was imported from the server. It then uses the IDs in the reply for `POST /observations`. A reply that is not GridScore's own unit with the server's identity swapped in makes it stop. Its unit label travels in `germplasmName`.
- GridScore is a browser app and sends credentials, so every response needs CORS. MIRA sends none today.

### What the ARC and GitLab allow (measured)

- Data files are tab-delimited under `assays/<name>/dataset/`, wide format: one row per sample and date, one column per variable, described by the datamap in the RO-Crate. In the benchmark ARC they are **LFS pointers** (the root `.gitattributes` has `**/dataset/** filter=lfs`).
- The commits API **converts a created file to an LFS pointer, but not an updated one**: appending through the API stores the whole file in git and the file silently stops being an LFS file. An append needs the manual path: download the content, append, upload the object through the LFS batch API, commit the pointer text with `last_commit_id`. Verified end to end.
- `last_commit_id` on an update gives optimistic concurrency (a stale one is rejected). A commit takes about one second, `[skip ci]` suppresses a pipeline, and a branch created through the API starts one (create it inside the commit with `start_branch`).
- **`main` is protected for pushes by Maintainers only**, by default. The instance runs the community edition: only role-based rules exist, no per-user exceptions.
- ARCtrl round-trips `isa.assay.xlsx` without loss of anything in its model (81 public workbooks) and can add rows, `Performer` columns and `file#row=N` selectors that it reads back correctly. Content outside the model (formatting, extra sheets, comments) is dropped, which is accepted (open question 6). An empty `Performer` column still gives every process a nameless agent (`#Person_`).
- The RO-Crate is built by the PLANTdataHUB CI job **ARC RO-Crate** (about 30 seconds). A commit is therefore visible to MIRA only after that job succeeds.
- A project service account's token is a normal personal access token. `GET /personal_access_tokens/self` returns its scopes, expiry and state; commits show up as `MIRA[bot]`.

## Decision

**MIRA writes the observations into the ARC with one git commit per accepted batch, as a service account, and reads them back through the ordinary ETL.**

### 1. The write is a commit to a data file plus assay rows

For a batch, MIRA

1. **resolves each observation to its unit and variable** (section 3),
2. **picks the target data file** by a fixed rule (section 4),
3. **appends the new rows** to that data file (one row per unit and timestamp, one cell per variable, other cells empty),
4. **appends one assay-table row per appended data row** to the owning `isa.assay.xlsx`, with a `file#row=N` selector and the **collector in a `Performer` column** (empty for existing rows and for observations without one). Every new row gets its own selector, also for a unit that is already linked to the whole file: only a selector places a row whose file has no sample-name column, and only a per-row process can carry that row's collector,
5. commits all changed files in **one GitLab commit** with `last_commit_id` on every update, and
6. **does not touch the database directly.** The new rows reach the BrAPI tables only through the next ETL run.

The commit message names the writer (the MIRA token owner and the `uploadedBy` value) in a trailer; the author is the service account. MIRA never deletes a row and never rewrites a file: it appends, and the one edit it makes to existing content is emptying the cell of a value that a posted one replaces (section 12, added 2026-12-18; this was **append-only** before). Corrections are new observations with their own timestamp, which is what GridScore sends anyway.

The **observation file format is a shared contract** with the later pull path and with MIRA's reader. It is the wide format the reader already parses, with a datetime column that now carries a full ISO timestamp.

### 2. Idempotency: the key is the content

An observation is identified by `(unit, variable, timestamp)`. Because GridScore re-sends everything on every export:

- A key that already exists in the ARC (any data file of any assay) is a **no-op**, even when it came from an earlier export. The request still gets a 200 with the observations.
- A batch in which every observation exists **writes no commit** and starts no pipeline.
- The check runs against the data files in git inside the per-ARC lock (section 7), not against the database, because the database lags the ARC by one ETL run. Existing observations are looked up by key from the parsed data files, and the request body is never trusted to be "new".
- The same key with a **different value** cannot come from GridScore. If it comes from another client it is a **409** for that observation (not silently overwritten). Row-level handling is in section 5.

### 3. Resolving units and variables

- **`POST /observationunits` is resolve-only.** For each posted unit MIRA finds the existing unit **in that study by grid position** (`positionCoordinateX`/`Y`, which Transform derives from the sample's Column and Row, `transform.ts:1484`) and answers with **the unit GridScore sent, with the server's `observationUnitDbId` and `observationUnitName`** swapped in. The nested observations are ignored. MIRA never creates units here (units live in the study table, written by the ARC's authors), never modifies stored ones, and replies with only the posted units. A unit that matches nothing gets a clear error for that unit. ARCs whose units have no row and column cannot be written through GridScore until they have them.
- **`POST /observations` uses MIRA's own unit IDs** from that reply. Unit IDs, like all MIRA IDs, are derived deterministically from `(arc_id, source_id)` (a version 5 UUID) so they survive a re-import; existing rows are recreated once (MIRA is not in production, [ADR 0005](0005-faithful-arc-view.md)).
- **Variables** are matched by `observationVariableDbId` to a variable the ARC's datamap already describes. An unknown variable is a row-level error. MIRA never creates a variable or a column.
- GridScore's `germplasmDbId` (`Source_<name>`, built by the client) is **not used for resolving**. Only the unit and its study are.

### 4. Which data file

A fixed, documented rule, so the ARC stays readable by humans:

1. Candidate files are the data files whose datamap has the variable's column. None is a **4xx for the batch**.
2. Prefer files already linked to samples of the unit's study.
3. Otherwise the last assay in investigation order.

One assay per collector is **not supported in v1**. There is no picker in the user interface: a predictable rule beats a setting biologists would have to understand. Whether investigation order follows time or stage in real ARCs is not known, so every tie-break (step 3) is reported in `import_report` with the candidates and the file chosen, and the rule is revisited after the first real use.

### 5. Partial failure

- **Structural errors reject the batch:** no or unusable credentials, unknown or unreadable ARC, no write access, unknown study, protected branch the account cannot push to, an LFS file that would stop being LFS (section 6). A 4xx or 5xx, nothing written.
- **Row-level errors accept the rest.** An unknown variable, a value that does not fit its scale, an unresolved unit, a different value for an existing key: the valid observations are written and the response reports the others per observation. They are also recorded in `import_report` so the ARC page shows what was skipped. GridScore's own limits are not enforced by it (a height of 4654 was accepted although the maximum is 150), so values outside a numeric range are **stored and reported**, not rejected, because the original must survive; a value outside a category list is rejected, as the reader would skip it anyway.
- A batch is all or nothing at the commit: the data and assay changes go in together, or none do.

### 6. LFS is part of v1

- Whether a data file is an LFS pointer is decided by reading the file **as stored** (without `lfs=true`) and checking for the pointer header, not from `.gitattributes`. The root `.gitattributes` is assumed correct (user decision for ARCs created through ARCitect).
- LFS write: take the current content (Extract already resolves the redirect without sending the token to the storage host), append, compute `sha256` and size, call the LFS batch API with the service account (Basic auth, token as password), upload the object if it is not already there, and commit the **pointer text** in the same commit as the assay rows. A pointer is never sent through the content path that would convert it again.
- After the first write to a file that was an LFS pointer, **read the blob and confirm it is still a pointer.** If it is not, the ARC page shows an error and later writes to that file are refused. Appending raw content to an LFS file would otherwise leave the data in git without any message.
- A failed commit after a successful upload leaves an unreferenced object. It is harmless and a retry reuses it. The upload goes to whatever host the batch response names, so the web pod needs that egress (see `docs/network-policy.md`). Measured 2026-12-17: the upload goes to PLANTdataHUB itself; reading the current content (`lfs=true`) redirects to the object storage host, which both pod kinds need egress to.
- Creating a **new** data file is not in v1, but it works through the commits API without extra steps (created files are converted to LFS automatically).

### 7. After the commit

- **Not a full ETL re-run on every sync.** Extract downloads every data file of the ARC.
- MIRA writes, then **waits for the ARC's CI**: it takes the pipeline the commit started (the `last_pipeline` field of the commit response, or `GET /pipelines?sha=`) and polls that pipeline's jobs, with backoff, for about a minute. _(As built in W9: the commit is looked up with `GET /repository/commits/:sha`, and the wait allows 10 minutes; see the plan.)_ When **ARC RO-Crate** succeeds, an Extract is queued for the ARC. The poll runs in the worker, not in the request. The request is answered when the commit is made, not when the data has been imported: the response is a 200 with the observations, and a GET reflects them after the next import (**eventual consistency**, documented in the response and on the ARC page).
- Only the default branch counts. Re-runs of the job are harmless because Extract is idempotent.
- Webhooks are **not** part of v1. They would be a Maintainer-only setup and would only help for pushes MIRA did not make (ARCitect and others), which is a separate story.
- **Concurrency:** a Postgres advisory lock per ARC serializes writes. Inside it MIRA re-reads the data file and the assay table, repeats the idempotency check, and commits with `last_commit_id`, so two simultaneous exports cannot both append the same rows. A stale commit is retried once from a fresh read, then fails.

### 8. Credentials

- **A MIRA API token stays the only credential against the BrAPI server.** Tokens are read-only today ([ADR 0001](0001-api-tokens.md)). A token gets an optional **`write` scope**, chosen at creation, off by default. A leaked read token remains read-only.
- **The write credential is a GitLab project service account** (role Developer or Maintainer, scope `api`), **stored per ARC, encrypted at rest, and never returned.** It is not a user's personal token: commits read as `MIRA[bot]`, and a person leaving the lab does not break the ARC. Storing it is only allowed to a user who is a Maintainer of that ARC on PLANTdataHUB (checked through their own login, [ADR 0002](0002-arc-access-control.md)).
- **Validate when it is stored:** `GET /personal_access_tokens/self` must show scope `api`, active, not revoked, and an expiry; `GET /user` gives the account; the account must be a member of that project with a sufficient role. Store the expiry and the bot's username with the token, show "expires in N days" on the ARC page and warn well before it. An expired token produces a 403 that says so.
- **The resolver is "project credential first", then room for group and instance service accounts.** Moving to an instance-wide service account later adds a fallback and changes no route. The commit author is set explicitly, so history reads the same later.
- **Who may write:** the caller's MIRA token has `write` **and** the caller can read the ARC (ADR 0002) **and** the ARC has a valid write credential. A caller with a write token but no access gets the same 404 as for an unknown ARC. The write also records the token owner as the uploader in the commit trailer; the service account's rights are never exposed to anyone who could not reach the ARC.
- **Encryption** uses a dedicated key, `WRITE_CREDENTIAL_KEY`, not `BETTER_AUTH_SECRET`: rotating the session secret signs everyone out and must not also wipe every ARC's write access. Its rotation gets its own section in `docs/secret-rotation.md`. Hashing is not possible because the token must be reused.
- **Only tokens write.** A session cookie on a write route is a 403, even for a signed-in user: writes come from clients such as GridScore, and refusing cookies keeps the write routes out of reach of cross-site request forgery.

### 9. Protected `main`

The default is that only Maintainers may push to `main`. The service account must be able to push there, which gives two supported setups and one later option:

1. **The service account is a Maintainer** (works with the default rules, but the account can then change project settings; one ARC, expiry within a year).
2. **The service account is a Developer and the ARC owner sets "Allowed to push" for Developers.** Least privilege for MIRA, but it also opens `main` to every human Developer of that ARC.
3. _(Later, opt-in)_ commit to an ingest branch and open a merge request for curated ARCs. Data is not readable before the merge, which breaks write-then-read, so it is not v1.

MIRA asks GitLab whether the account may push (`can_push` of `GET /projects/:id/repository/branches/:default`, called with the account's own token) and reads its role, and shows **"write-back ready" or the exact fix on the ARC page**. A write that would be rejected returns a 403 with the same explanation, and **no commit is attempted**. Where push is "No one" or "Administrators", write-back is impossible and MIRA says so.

_Amended 2026-12-17 (W4 spike): that a Developer may read the protected-branch rules could not be confirmed (no Developer token; GitLab's source does not say). Readiness therefore never reads them: `can_push` already accounts for the role and the rules. The instance reports `19.6.1-ee` on the free plan, not the community edition; push rules are still role-only there._

### 10. CORS

GridScore runs in the browser, so BrAPI responses need CORS. MIRA's routes also accept the session cookie, so a blanket "echo the origin and allow credentials" would let any web page read data as a signed-in user.

- Headers are emitted **only for requests that carry an `Authorization` header**, or whose preflight asks for it. A cookie-only cross-origin request gets none, and the browser blocks it.
- The origin must be on an **allowlist** (configuration, default `https://gridscore.hutton.ac.uk`). The response echoes that one origin, with `Access-Control-Allow-Credentials: true` (GridScore requires it), explicit methods and headers, and `Vary: Origin`.
- The `OPTIONS` preflight for `/[repo]/brapi/v2/**` is answered in `hooks.server.ts` before the auth handler. `docs/security-headers.md` and the edge hardening of [ADR 0004](0004-edge-hardening.md) apply unchanged.

### 11. The reader grows to match

The ETL must read what the writer writes (the contract in section 1):

- **Full ISO datetimes** (`2026-12-17T11:36:12+0100`, with and without a colon in the offset) instead of dates, normalized to UTC. The offset must be readable from the string; one without an offset is date-only as today. Two sessions on one day no longer collapse.
- **The collector** is read from the assay table's `Performer` column (the `agent` of the row's process: `givenName` plus `familyName`), stored on the observation. A nameless `#Person_` and an empty cell are null.
- **`row=N` selectors** join a row to its unit exactly. N counts **records, not lines**: the header is record 1, blank lines are not records, a quoted newline does not start one, and CRLF and LF count the same (this is how `readTable` reads today). The writer computes N with the same parser and never writes a blank line, so writer and reader cannot disagree.
- **The observation `sourceId`** (`path|sample|variable|instant`, the instant as a UTC ISO string) carries the full timestamp now that the reader reads times, so two sessions on the same day are two observations. The format is frozen before production (it feeds the deterministic IDs).
- **IDs become deterministic** (`uuid v5` over arc id, SQL table name and source id, `brapiId` in `src/lib/server/brapi/ids.ts`; they were random and only kept stable by the upsert until migration `0012_deterministic_ids` rebuilt every ARC once). This is what lets the `POST /observations` response return the `observationDbId` that a later `GET` serves, although the row only reaches the database with the next import. Strictly a Load change, listed here because it shares the frozen `sourceId`.

### 12. A variable that holds one value per unit: the posted value replaces (added 2026-12-18)

The production test (`spikes/gridscore-mock/gridscore-capture-P3.md`) showed the cost of append-only: a correction in GridScore left the old and the new value in the ARC, and every client served both. GridScore says which traits hold one value: every posted observation carries `additionalInfo.traitMType`, `'single'` for a trait without repeats and `'multi'` for one with (`src/plugins/brapi.ts` in cropgeeks/gridscore-next-client). In all 3506 captured observations it was `'single'`.

- An observation with `traitMType: 'single'` **replaces every other value of its unit and variable** in the ARC: their cells are emptied in the same commit, in whichever data file they are. Without the flag (another client, or `'multi'`), nothing changes: the value is appended and the others stay.
- **The later time wins.** A posted value older than one the ARC or the same batch has for that unit and variable is rejected (`outdated`), so a device with stale data cannot undo a correction made on another one.
- A cell is emptied **in place**: its bytes go, every other byte of the file stays (delimiter, quoting, line endings, encoding), and the row stays even when it is left without values, so that no `row=N` selector moves and its assay-table row stays. A row with no value is read as no observation. If emptying would leave a record blank (a one-column file), the reader would drop it and renumber the rows after it, so the batch is refused instead.
- An unchanged export also removes what its values replace. An ARC holding both values from before this section loses the old one on the next export from GridScore, in one commit; after that the export writes nothing again.
- The old value stays in git history. The commit message lists each replaced value (unit, variable, value, time, file and row), and the reply counts them.
- Section 2 is unchanged: the same key with another value is still a conflict. A GridScore correction never has the old key, because it carries a new timestamp.

## Alternatives considered

- **Commit to an ingest branch and open a merge request by default.** Gives owners a review gate, but data is invisible until merged, which breaks the read-after-write BrAPI expectation, and ARC users are git newcomers who would not know to merge. Kept as an opt-in for curated ARCs.
- **A personal access token of the user instead of a service account.** Commits would carry the person and break when they leave; the token's power is the person's whole account. Rejected. (A pass-through of a GitLab token as the BrAPI bearer, as brapi2arc does, was also rejected: MIRA API tokens stay the only credential on the BrAPI side.)
- **Writing to the assay table only, as brapi2arc did (ISA-Tab).** Outdated, and cannot carry timestamps or units. The datamap and fragment selectors are the current ARC concepts.
- **A new file per sync, never editing.** Simpler to write and conflict-free, but a season of exports produces thousands of files per study and the datamap has to describe each one. Not chosen for v1; compaction would reintroduce edits.
- **A long-format observation file** (one row per observation). It would not need empty cells, but it is a different reader and a format ARC users do not expect. The wide file with a datetime column is what exists in real ARCs. Revisit if the number of empty cells hurts.
- **Updating the database directly after the commit** to make the write visible immediately. It would make MIRA hold data the ARC does not (breaks [ADR 0005](0005-faithful-arc-view.md)) and make the ETL the second source of truth. Rejected; eventual consistency is the price of one source.
- **Writing LFS files through the plain commits API.** Does not work: an update stores the content in git and the file leaves LFS silently.
- **A webhook-driven re-import** instead of polling the pipeline MIRA started. Needs a Maintainer to set it up per ARC and a path from GitLab to MIRA; useful later for changes MIRA did not make.

## Consequences

- MIRA gains a **second GitLab permission**: write. The service-account token is the most sensitive secret in the system after the OIDC login, and it needs rotation, expiry handling and an audit trail (the commit history is the audit trail).
- **A commit is permanent.** GitLab keeps history, and deleting an ARC leaves a tombstone on this instance, so test writes belong on scratch branches or scratch ARCs and every write is deliberate.
- **Eventual consistency of about a minute** between the 200 and the GET. A client that posts and immediately reads will not see its data. This is documented in the response and on the ARC page.
- **A repeated export is cheap but not free:** it re-checks every observation against the files. The check is local (data files already in memory), not a GitLab round trip per observation.
- ~~Corrections leave **both values** in the ARC and in MIRA's GET.~~ Since section 12, a correction from GridScore replaces the old value in the ARC. A client that does not send `traitMType` still appends, and both values are served.
- ARCs without a row and column per sample cannot receive GridScore writes. MIRA says so instead of guessing.
- The reader changes (datetimes, collector, selectors) apply to **all** ARCs on the next import, not only written ones.
- `import_report` carries more kinds of entries; the ARC page already shows it.

## Open questions

1. ~~**Does `last_pipeline` come back on a normal commit response?**~~ Answered 2026-12-18 (W9): **nothing depends on it.** The wait for the CI runs in the worker, after the request, and asks `GET /repository/commits/:sha`, whose `last_pipeline` was measured (W7 spike, and again on project 4800), then `GET /pipelines?sha=`; while neither shows a pipeline it waits and asks again. What the `POST` answer itself carries stays unchecked and unused.
2. ~~**Which host does the LFS upload go to**, and is it in the web pod's egress?~~ Answered 2026-12-17 (W7 spike): PLANTdataHUB itself (`<project>.git/gitlab-lfs/objects/<oid>/<size>`), already in the egress. The **read** of an LFS file is the one that leaves PLANTdataHUB: `lfs=true` redirects to `s3.bwsfs.uni-freiburg.de`, for Extract (worker) and for the writer (web); `docs/network-policy.md` section 6.
3. **How does investigation order relate to time or stage** in real ARCs? It decides the routing tie-break in section 4. Until it is known, every tie-break is reported (section 4).
4. ~~**What does GridScore do with two values for a trait that allows no repeats** when it re-imports a corrected trial from MIRA?~~ Answered 2026-12-18 (`gridscore-capture-P4.md`): nothing, because GridScore never reads observations; a trial it imports from MIRA has no values. Since section 12, the ARC no longer holds two values for such a trait anyway.
5. **Why did the A7 to A9 captures fail?** The same reply shape worked in A4, A6 and A12. A damaged served design (an early mock bug) and leftover client state are both plausible and were not separated. It does not change the contract, but it is not explained.
6. ~~**Are ARCtrl-edited workbooks safe for hand-edited ones?**~~ Answered 2026-12-17 (W6 spike, `spikes/arctrl-xlsx-bytes/`): ARCtrl reads and writes workbooks from bytes and keeps everything in its model (81 of 81 public workbooks, including Excel-, LibreOffice- and openpyxl-saved ones). It drops everything else: formatting and column widths (found in 8 of the 81), and in a hand-made test also extra sheets, comments, merged cells, validations and frozen panes. **Decision: that is accepted.** Content outside the ARC model is not part of the ARC, so MIRA writes workbooks through ARCtrl without checking for it or refusing.
7. **Does the default for freshly created ARCs allow Developers to push to `main`?** The benchmark ARC does not, and the owner says rules were never changed.
8. **Where does `uploadedBy` belong?** The commit trailer is proposed; the ARC itself has no field for it.
9. **Workflow 2** (GridScore creates the design: `POST /observationunits` as a real create, writing the study table) is a separate decision.

## Test plan

- **Round trip:** post a batch, run the real ETL on the resulting ARC, and assert that `GET /observations` returns the same observations (unit, variable, value, timestamp to the second, collector). This is the central test.
- **Idempotency:** repeat the same batch (no commit, 200), post an overlapping batch (only the new rows are written), and post a correction (new row, both values served).
- **Fixtures:** an anonymized, trimmed copy of the captured POST bodies (scenarios A and B), replayed against the handler. The raw captures hold colleagues' names and are not committed. The units-POST contract gets its own test (echo, server ID, no create, no change to stored units).
- **LFS:** an append to an LFS-tracked file stays an LFS pointer afterwards; a refused write when it would not.
- **Failure modes:** protected `main` (403, no commit), expired service account token, unknown unit, unknown variable, stale `last_commit_id` (retry once), two concurrent exports.
- **Authorization:** a read-only token is refused, a write token without ARC access gets the unknown-ARC 404, and the service account's token never appears in a response or a log. A test lists the write handlers from the file system, like the existing access-control test.
- **CORS:** cookie-only cross-origin requests get no headers, an unlisted origin gets none, and the preflight is answered before authentication.
- **Spikes still to run as tests:** none. `last_pipeline` on the `POST` answer is no longer needed (open question 1); the LFS upload host was measured in the W7 spike.
