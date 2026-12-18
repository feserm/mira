# Write-back: notes for BrAPI client authors

For developers of BrAPI clients (GridScore and others) that send observations to MIRA. MIRA stores them in
the ARC they belong to, a git repository on PLANTdataHUB, and serves them back through the ordinary BrAPI
GETs. This page is the contract of the two write routes as built; the design is
[ADR 0007](adr/0007-write-back-observations.md). ARC owners set up their side with
[write-back-guide.md](write-back-guide.md).

## 1. Before the first write

**Base URL:** `https://<mira host>/<repo>/brapi/v2`. `<repo>` is the ARC's project path on PLANTdataHUB (the
last part of its URL), matched without regard to case. Every ARC is its own BrAPI server: DbIds of one ARC
mean nothing in another.

**Token:** `Authorization: Bearer <MIRA API token>`. The user creates it under Account → Tokens in MIRA and
ticks **"Can write observations into ARCs"** (the `write` scope; it implies `read`). A token is shown once.

| Caller                                           | Answer on a write route                                                                                                                              |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| no `Authorization` and no session                | 401 `Not signed in`, `WWW-Authenticate: Bearer`                                                                                                      |
| a bearer value that is not a valid, active token | 401 `Invalid token`, `WWW-Authenticate: Bearer`. A session cookie sent along is not used as a fallback.                                              |
| a valid token without `write`                    | 403 `This API token cannot write: create one that can write observations`, `WWW-Authenticate: Bearer error="insufficient_scope", scope="write"`      |
| the MIRA session cookie, without a token         | 403 `Writing needs an API token with the write scope, not a session`. Always, also for a signed-in user: writes come from clients that hold a token. |
| a write token whose user cannot read the ARC     | 404, the same answer as for an ARC that does not exist                                                                                               |
| more than 60 requests in a minute with one token | 429 `Too many requests`, with `Retry-After`. The limit is per token and per MIRA pod, for reads and writes together.                                 |

Whether the user can read the ARC is asked of PLANTdataHUB with their own login and cached for 5 minutes
([ADR 0002](adr/0002-arc-access-control.md)).

**CORS** (browser clients): MIRA answers the preflight for `/<repo>/brapi/v2/**` only for an origin on its
allowlist and only when the preflight asks for the `authorization` header. Then it allows `GET, POST, PUT,
OPTIONS`, the headers `authorization, content-type`, credentials, and caches the preflight for 600 s. Actual
responses get `Access-Control-Allow-Origin` (that origin) and `Access-Control-Allow-Credentials: true` only
when the request carried an `Authorization` header; they expose `retry-after`, `www-authenticate` and
`x-request-id`. A cookie-only cross-origin request gets no CORS headers, so the browser keeps the response
from the page. The default allowlist is `https://gridscore.hutton.ac.uk`; operators set it with
`BRAPI_CORS_ORIGINS` ([security-headers.md](security-headers.md) section 5). If your app runs on another
origin, the MIRA operators must add it.

**Bodies:** a JSON array, at most 5 MB (`413` above, counted as the body arrives). Not JSON: `400 The request
body is not valid JSON`. Not an array: `400`.

**Errors** come in the BrAPI envelope: `metadata.status` holds one entry with `messageType: "ERROR"` and the
message, which is also the body's `message`.

## 2. `POST /observationunits`: resolve, never create

MIRA does not create observation units. The plots live in the ARC, written by its authors. This route only
tells the client which of MIRA's units each posted unit is. It exists because GridScore posts its units before
its observations and continues only if the reply is its own unit with the server's identity in it.

**Request:** an array of units. Per unit, MIRA reads only:

- `studyDbId`, a study of this ARC;
- `observationUnitPosition.positionCoordinateX` and `positionCoordinateY`.

A unit is matched to the unit of the same study at the same grid position. Coordinates are compared as text
after trimming, and whole numbers as numbers (`"07"`, `7` and `" 7 "` match). Names, germplasm and nested
`observations` are not used for matching.

**Reply:** `200`. `result.data` holds the posted units that matched, in the posted order, each **as posted**,
with:

- `observationUnitDbId` and `observationUnitName` set to MIRA's;
- `observations` set to `null` (nested observations are ignored, never stored);
- `additionalInfo: {}` and `externalReferences: []` added when the client did not send them.

A unit that matches nothing or more than one unit is left out of `data`, and `metadata.status` gets one
`ERROR` for it, naming its index:

- `Observation unit at index N: not an object`
- `Observation unit at index N: no studyDbId`
- `Observation unit at index N: no observationUnitPosition.positionCoordinateX and positionCoordinateY; units are matched by grid position`
- `Observation unit at index N: no observation unit of this ARC at study <id>, positionCoordinateX <x>, positionCoordinateY <y>. MIRA does not create units: add the unit to the ARC`
- `Observation unit at index N: <k> observation units of this ARC are at study <id>, positionCoordinateX <x>, positionCoordinateY <y>, so it cannot tell which one is meant`

Nothing stored changes. The route needs a `write` token, but not a ready write credential: it writes
nothing. A client that already holds MIRA's unit DbIds (from `GET /observationunits`) may skip it.

**The reply is held back** by `WRITE_RESOLVE_DELAY_MS` (default 1 s, chart `writeBack.resolveDelayMs`), only when
the request gets past authentication and the body checks. This is for GridScore (section 4); a client that waits
for its own requests gets the same reply, one second later.

## 3. `POST /observations`

**Request:** an array of observations. MIRA reads these fields; strings, or numbers where noted:

| Field                       | Use                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `observationUnitDbId`       | required: a unit of this ARC, as `POST` or `GET /observationunits` gave it                                                                   |
| `observationVariableDbId`   | required: a variable of this ARC that is a column of one of its data files (`GET /variables`)                                                |
| `observationTimeStamp`      | required: ISO 8601, a date or a datetime. An offset with or without a colon (`+0100`, `+01:00`); a datetime without an offset is read as UTC |
| `value`                     | required, a string or a number. Checked against the variable's scale (section 3.3)                                                           |
| `studyDbId`                 | optional; when sent, it must be the unit's study                                                                                             |
| `collector`                 | optional; written to the ARC as the `Performer` of the row, and served back as `collector`                                                   |
| `uploadedBy`                | optional; goes into the commit message (`Uploaded-By: <value> (client)`), not into the data                                                  |
| `additionalInfo.traitMType` | optional, GridScore's: `single` means the variable holds one value per unit, and this value replaces the others (section 3.2)                |

Everything else (`germplasmDbId`, `germplasmName`, the rest of `additionalInfo`, ...) is echoed in the reply
but not stored.

### 3.1 One commit

Everything new in the batch goes into the ARC as **one git commit** on its default branch, made by the ARC's
service account (`MIRA[bot]`). Observations are appended as new rows of a data file. The one edit to what is
already there: the cell of a value that a `single` observation replaces is emptied (section 3.2); no row is
ever deleted or moved. MIRA does not touch its database on a write (section 3.4).

### 3.2 Idempotency

An observation is identified by **(unit, variable, timestamp)**, the timestamp as an instant (so
`2026-12-17T11:36:12+0100` and `2026-12-17T10:36:12Z` are the same key). Each posted observation is checked
against the ARC's data files as they are in git at that moment, not against MIRA's database:

- **Same key, same value already in the ARC:** not written again. It is echoed with the `observationDbId` it
  already has.
- **Same key, other value:** rejected for that observation (`conflict`), nothing is overwritten. The same
  applies to two different values for one key within one batch; the same value twice in one batch is written
  once.
- **A batch with nothing new** makes no commit and no CI run. Re-sending a whole trial on every export, as
  GridScore does, is cheap and safe.
- **A correction** is a new observation with a new timestamp. With `additionalInfo.traitMType: "single"`
  (GridScore, for a trait that allows no repeats) it **replaces** every other value of that unit and variable:
  their cells are emptied in the same commit, the rows stay. A value older than one the ARC or the batch
  already has for that unit and variable is rejected (`outdated`): the later time wins. Without the flag, or
  with `"multi"`, both values stay in the ARC and are served. The commit message lists every replaced value,
  and git keeps them in its history.

Values are compared after normalization (the same normalization the import applies).

### 3.3 The reply

`200` for a batch that was processed, whatever happened to single observations. `result.data` holds every
observation that was written or was already in the ARC, in the posted order, each **as posted**, with:

- `observationDbId`: MIRA's deterministic DbId. A later `GET /observations` serves the observation under this
  id, so the client can store it now. It does not change on re-imports.
- `observationUnitName`, `observationVariableName` and `studyDbId` (the unit's) set to MIRA's;
- `additionalInfo: {}` and `externalReferences: []` added when not sent.

The value stays as posted in the echo; the ARC gets the normalized value.

`metadata.status`, in this order:

1. One `INFO`: `<n> observations written, <m> already in the ARC, <k> rejected.`, then the commit (`Written to
the ARC in commit <sha>.` or `Nothing new to write: no commit was made.`), and when the data will be served
   (section 3.4).
2. One `ERROR` per rejected observation: `Observation at index N (<reason>): <message>. Not written.`

   | `<reason>`          | `<message>`                                                                                                                                                                          |
   | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `unknown-unit`      | observationUnitDbId is not a unit of this ARC                                                                                                                                        |
   | `study-mismatch`    | the unit does not belong to studyDbId                                                                                                                                                |
   | `unknown-variable`  | observationVariableDbId is not a column of any datamap of this ARC                                                                                                                   |
   | `invalid-timestamp` | observationTimeStamp is missing or not an ISO 8601 date or datetime                                                                                                                  |
   | `invalid-value`     | the value is empty / not a number / not a date / not one of the scale categories                                                                                                     |
   | `conflict`          | the ARC already has the value "…" for this unit, variable and time (…) / the batch has another value ("…") for this unit, variable and time                                          |
   | `outdated`          | the ARC already has a later value ("…", file, row) for this unit and variable, which holds one value / the batch has a later value for this unit and variable, which holds one value |

   A rejected observation is not in `data`. The rest of the batch is written.

3. `WARN` entries: several data files could take a variable and MIRA chose one (the last in investigation
   order); a data file is the output of several assay tables; a Git LFS file was stored in git by this commit
   and MIRA stopped writing to it; PLANTdataHUB did not answer the LFS check after the commit; the ARC's write
   credential expires within 30 days.

An empty array is a `200` with no commit.

### 3.4 Eventual consistency

The `200` comes when the commit is made, **before** MIRA serves the data. The observations appear in `GET
/observations` after the ARC's CI has rebuilt its RO-Crate and MIRA has imported the ARC again, which MIRA
starts by itself. The INFO entry then says so:

> Written to the ARC in commit `<sha>`. The observations appear in GET /observations after MIRA has imported
> the ARC again, which it does by itself once PLANTdataHUB has rebuilt the ARC's RO-Crate (usually within a
> few minutes); the ARC's page in MIRA shows the progress.

MIRA waits up to 10 minutes for the CI. A client that posts and reads at once will not see its data. Do not
post again because a GET does not show the data yet: a repeat is a no-op, but it costs a full check. How long
the whole path takes after a real write has not been measured yet; a CI run measured on 2026-12-18 without a
write took under a minute.

### 3.5 Status codes

Nothing is written in any answer but `200`.

| Status | When                                                                                                                                                                                                                                                                                           |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | The batch was processed: committed, or nothing new. Row-level rejections are in `metadata.status`.                                                                                                                                                                                             |
| 400    | The body is not JSON, or not an array.                                                                                                                                                                                                                                                         |
| 401    | No token, or not a valid one (section 1).                                                                                                                                                                                                                                                      |
| 403    | The token cannot write, or a session cookie was used (section 1). Or the ARC is not ready for write-back, or PLANTdataHUB refused the service account: the message ends with `Fix: …` for the ARC's owner (the messages are in [write-back-guide.md](write-back-guide.md) section 5).          |
| 404    | Unknown ARC, or one the caller cannot read.                                                                                                                                                                                                                                                    |
| 409    | MIRA has not imported the ARC, or it has no observation units (`Import the ARC on its page in MIRA first`). Or the ARC changed twice on PLANTdataHUB while the batch was being written (`The ARC changed twice while this batch was being written. Nothing was committed; try again.`).        |
| 413    | The body is larger than 5 MB.                                                                                                                                                                                                                                                                  |
| 422    | The ARC cannot take the batch: no data file can take one of the variables, a data file or an assay workbook cannot be read, a file is blocked (Git LFS), or new rows with non-ASCII characters would go into a file that is not UTF-8. The message says which: `The batch was not written: …`. |
| 429    | Too many requests with this token (section 1).                                                                                                                                                                                                                                                 |
| 500    | Something unexpected. `Retrying is safe: observations already in the ARC are not written again.`                                                                                                                                                                                               |
| 503    | PLANTdataHUB did not answer, or another write to the same ARC did not finish within 60 s. With `Retry-After: 30`.                                                                                                                                                                              |

**Retrying is always safe**: a batch that was committed is a no-op the second time. On a 503 wait for
`Retry-After`; on a 409 for a changed ARC, retry once more; on a 403, 409 (not imported) or 422 a retry fails
the same way until the ARC's owner acts.

## 4. GridScore, as captured

What MIRA's choices rest on (captures against a mock server, 2026-12-17, ADR 0007 Context):

- One export is `POST /observationunits` (units with nested observations, without unit ids), then `POST
/observations` with the unit ids from the reply.
- GridScore starts `GET /observationunits?studyDbId=…&includeObservations=false` just before that `POST`, without
  waiting for it, and after the `POST` checks that **every** plot of the trial has a unit id: from the `GET`, or
  from the `POST` reply, which holds only the plots that have data. If the `GET` has not finished by then, it
  fails with `BrAPI endpoint is missing observation unit for plot in row R and column C` and sends nothing
  (`src/plugins/brapi.ts` in cropgeeks/gridscore-next-client). Against MIRA (224 plots, 2026-12-18) the `POST`
  took 20 ms and the `GET` 50 to 95 ms, so every export failed. MIRA therefore holds the `POST` reply back
  (section 2). It is a race all the same: a much larger trial may need a longer delay. Its "force plot
  creation" choice, which posts every plot and would avoid the `GET`, is hidden again by the same error
  handler that shows it.
- Every export re-sends every observation. A correction comes as a new observation with a new timestamp, and
  the old value is no longer sent. Every observation carries `additionalInfo.traitMType`: `single` for a
  trait that allows no repeats, `multi` for one that does (section 3.2).
- Timestamps are local time with an offset without a colon, to the second (`2026-12-17T11:36:12+0100`).
- A 224-plot trial is about 1,100 observations and 350 KB per request.

GridScore never reads observations back: a trial it imports from MIRA arrives without values
(`spikes/gridscore-mock/gridscore-capture-P4.md`).
