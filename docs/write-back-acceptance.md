# Write-back: end-to-end run on production (W10)

What to do, in order, to check that a GridScore export comes back through `GET /observations` unchanged. Plan:
[write-back-plan.md](write-back-plan.md) W10; design: [ADR 0007](adr/0007-write-back-observations.md).

## 1. Deploy

- [ ] PR #22 (W9) merged and deployed. Migrations up to `0016` applied (the chart's migration job).
- [ ] A Secret with the key: `kubectl -n mira create secret generic mira-write-credential --from-literal=WRITE_CREDENTIAL_KEY="$(openssl rand -base64 48)"`.
- [ ] Chart values: `writeBack.enabled: true`, `secrets.writeCredentialKey.name: mira-write-credential`. The web pods and the
      worker both read it. Check that both start: no `Invalid server configuration` in
      `kubectl -n mira logs deploy/mira` and `deploy/mira-worker`.
- [ ] `security.cors.brapiOrigins` contains GridScore's origin (default `https://gridscore.hutton.ac.uk`).
- [ ] With network policies on: web and worker can reach `s3.bwsfs.uni-freiburg.de` (LFS files and the RO-Crate download
      redirect there; [network-policy.md](network-policy.md) section 6).

## 2. A scratch ARC

Use a copy, not an ARC anyone depends on: every export is a real commit on `main`.

- [ ] An ARC with a study, a datamap, and a data file that exists with at least its header row and a date column, linked from
      the assay table (`Sample Name` input). The GridScore test ARC (`miappe-topictable/gridscore-barley-trial`) has this shape.
- [ ] The ARC's CI runs `ARC RO-Crate` on a push (standard on PLANTdataHUB).
- [ ] A **project service account** (Settings → Service accounts), role **Maintainer** (or Developer with "Allowed to push"
      for Developers on `main`), and a token for it with scope `api` and an expiry date. Note which setup you used and what
      `main`'s push rule was before you changed anything (ADR open question 7).

## 3. MIRA setup

- [ ] Import the ARC once on its MIRA page (`/arcs/<id>`).
- [ ] As a Maintainer of the ARC, store the service account's token in the page's write-back panel. It must say **Ready**.
- [ ] Create an API token **with the `write` scope** under Account → Tokens.

## 4. The run

GridScore's BrAPI server URL is `https://<mira host>/<ARC path>/brapi/v2`, with the API token.

1. [ ] **Import the trial into GridScore** from MIRA, score a few plots, **export**.
       Expected: success in GridScore; in the ARC a commit by `MIRA[bot]` with `Uploaded-By:` and `Via: MIRA` trailers.
2. [ ] **Watch the re-import** (no button press): the ARC page's write-back panel goes "Waiting for PLANTdataHUB…" → done, and
       an import runs. `kubectl -n mira logs -f deploy/mira-worker` shows the `await_ci` job, then a `full` job.
3. [ ] **Compare:** `GET /<ARC path>/brapi/v2/observations` returns every posted observation with the same unit, variable,
       value, timestamp (to the second) and collector. Check that the LFS data file is still an LFS pointer in the repository.
4. [ ] **Export again, unchanged.** Expected: no new commit, no new pipeline; the response says "no commit".
5. [ ] **Correct a value** in GridScore and export. Expected: one commit with one new row and the old value's cell
       emptied (the commit message lists it); GET serves only the new value.
6. [ ] **Re-import the corrected trial into GridScore.** Note what GridScore does with two values for one trait
       (ADR open question 4).

## 5. Bring back

Commit shas, the time from commit to served data, which service-account setup worked, the answers to open questions 4 and
7, and anything that differed from "Expected". Don't commit raw GridScore captures (they contain people's names).
