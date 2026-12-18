# Write-back: a guide for ARC owners

This page is for the people who own an ARC on PLANTdataHUB: biologists and data stewards who want a field
app such as GridScore to send its scores into their ARC through MIRA. It explains what MIRA does with your
ARC, what you set up once, and what the ARC page in MIRA tells you afterwards.

For client developers: [write-back-api.md](write-back-api.md). For the design:
[ADR 0007](adr/0007-write-back-observations.md).

## 1. What write-back does

1. Someone scores plots in GridScore and exports to MIRA.
2. MIRA adds the new scores to your ARC as **one commit** on its default branch (usually `main`). The
   commit is made by your project's **service account** and shows up as `MIRA[bot]`. Its message names who
   sent the data (`Uploaded-By:`) and the MIRA version (`Via: MIRA`).
3. The commit starts your ARC's CI, which rebuilds the ARC's RO-Crate.
4. MIRA notices that, imports the ARC again, and from then on serves the new scores to every BrAPI client.

What MIRA changes in the ARC:

- **The data file:** new rows at the end. One row per plot and time, one column per trait; traits not scored
  at that time stay empty. The date column gets the time as the app sent it. MIRA never reorders or deletes
  a row that is already there; the only edit is emptying a corrected value's cell (below).
- **The assay table** (`isa.assay.xlsx`): one new row per new data row. It links the plot to that row of the
  file (`<file>#row=N`) and names the person who scored it in a `Performer` column. If the table has no
  `Performer` column, MIRA adds one; it stays empty for the old rows.
- **Formatting in the assay workbook is lost.** MIRA writes the workbook with ARCtrl, the same library ARC
  tools use. Everything that is part of the ARC is kept. Everything else is dropped: colours, column widths,
  extra sheets, cell comments, merged cells, frozen panes. This was decided on purpose (decision 5 of the
  [write-back plan](write-back-plan.md)): it is not part of the ARC.

What MIRA does not do:

- **It writes nothing twice.** GridScore sends every score again on every export. A score that is already
  in the ARC (same plot, trait and time, same value) is skipped. An export with nothing new makes no commit.
- **It does not keep a corrected value twice.** A corrected value comes from GridScore with a new time, so it
  is a new row, and for a trait that allows no repeats in GridScore MIRA empties the old value's cell in the
  same commit. The commit message lists what it replaced, and git keeps the old value in its history. A
  trait that allows repeats keeps every value. A value older than the one in the ARC is not written, so an
  out-of-date device cannot undo a correction.
- **It does not create plots, traits, columns or data files.** Everything a score goes into must already be
  in the ARC (section 2).

**Every commit is permanent.** Git keeps the history. Try write-back on a copy of your ARC first.

## 2. Prepare the ARC

MIRA writes only into an ARC that already describes what will be scored. Check each point:

- **The ARC is imported into MIRA** at least once (the import buttons on its page in MIRA).
- **Every plot has a row and a column.** GridScore identifies a plot by its position in the field grid, not
  by its name. MIRA reads the position from the sample's `Row` and `Column` in the ARC. A plot without them
  cannot receive scores.
- **A data file exists in the repository**, under the assay's `dataset/` folder, with at least its
  **header row**. It may hold nothing but the header. A file that is only described, not committed, does not
  count: MIRA then serves none of its traits and cannot write to it.
- **The file has a date column.** It holds the time of each score.
- **The datamap describes every trait as a column of that file**, with the same header. MIRA only writes
  traits the datamap describes; a trait GridScore knows but the datamap does not is refused.
- **The assay table links the plots to that file:** an assay table with an `Input [Sample Name]` column has
  the file as output. Link every plot that will be scored.
- **Text files are UTF-8.** If the file is in another encoding and a new row has a character outside plain
  ASCII (an umlaut in a name, for example), the whole export is refused. Save the file as UTF-8 first.
- **Git LFS is fine.** Data files stored in Git LFS stay in Git LFS (section 8).

**If several data files can take the same trait,** MIRA picks one by a fixed rule: files already linked to
plots of the same study first, then the last assay in the order the investigation lists them. Every such
choice is reported in the write report (section 7), with the candidates and the file chosen.

**Values:** an empty value, a value that is not one of a trait's categories, and a value that is not a number
(or not a date) for a numeric (or date) trait are refused. A number is written as it is: the datamap holds no
ranges for MIRA to check against.

Creating a data file on the first write is not supported yet (see the plan's Backlog).

## 3. Create the service account and its token

You need the role **Maintainer** (or Owner) in the ARC's project on PLANTdataHUB for this, and to store the
token in MIRA.

1. **Create a service account for the project** on PLANTdataHUB. The acceptance checklist
   ([write-back-acceptance.md](write-back-acceptance.md)) finds it under Settings → Service accounts; the menu
   can differ between GitLab versions.
2. **Give it a role that can push to the default branch.** There are two setups. Pick one:

   | Setup                                                                      | What you do                                                                                                                                         | What it costs                                                                                                                     |
   | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
   | **Maintainer**                                                             | Make the service account a Maintainer (Manage → Members).                                                                                           | Works with GitLab's default rules. The account can also change the project's settings, so its token is worth more to an attacker. |
   | **Developer**, with "Allowed to push" for Developers on the default branch | Make it a Developer. Then Settings → Repository → Protected branches → your default branch → "Allowed to push and merge": Developers + Maintainers. | The account gets only what it needs. But **every human Developer** of the ARC can then push to the default branch too.            |

   By default the default branch is protected so that only Maintainers may push. Whether newly created ARCs on
   PLANTdataHUB differ has not been checked yet (ADR 0007, open question 7).

3. **Create an access token for the service account** with:
   - scope **`api`** (MIRA needs it to commit; other scopes are not enough),
   - an **expiry date** (MIRA refuses a token without one).

   Copy the token. GitLab shows it once.

## 4. Store the token in MIRA

1. Open the ARC's page in MIRA (`/arcs/<id>`) and find the **Write-back** panel.
2. Paste the token into "Access token of the project service account (scope api)" and press **Store**.

MIRA checks the token at once with PLANTdataHUB: it is accepted, active, not revoked, has the scope `api`
and an expiry date, belongs to a service account (not a person), and that account is a Developer or
Maintainer of this ARC. If a check fails, the page shows why and what to do (the messages are in section 5).

MIRA asks PLANTdataHUB, with your own login, whether you are a Maintainer of the ARC, every time you store
or remove a token. If you are not, the page says "Only a Maintainer of this ARC on PLANTdataHUB can change
its write credential."

The token is stored encrypted and is **never shown again**, to anyone. The panel then shows the account
("Commits as …"), the expiry date and the branch it pushes to. "Replace" stores a new token; "Remove the
write credential" stops write-back for this ARC.

## 5. "Ready", and what to do when it is not

The panel's badge says whether MIRA can write into the ARC **now**. MIRA asks PLANTdataHUB every time the
page loads and again before every export, so a revoked token or a changed branch rule shows at once.

- **Ready:** the token works, its account is a Developer or more, and GitLab says the account may push to the
  default branch.
- **Not ready:** a message and a "Fix:" line. An export gets the same message and fix, and nothing is
  written.
- **Not checked:** PLANTdataHUB did not answer ("PLANTdataHUB did not answer (…). Try again shortly.").
  Reload the page later.

From 30 days before the token expires, the panel warns: "The token expires in N days: store a new one before
then." Within a day of its expiry, MIRA stops using it.

Every "not ready" message, with its fix, as MIRA shows them (`<account>` is the service account's name,
`<branch>` the default branch):

| Message                                                                                                                        | Fix                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writing into ARCs is not switched on for this MIRA server.                                                                     | Ask the MIRA operators to set WRITE_BACK_ENABLED and WRITE_CREDENTIAL_KEY.                                                                                                                                                                                        |
| No write credential is stored for this ARC.                                                                                    | A Maintainer of this ARC creates a token for the project's service account on PLANTdataHUB (role Developer or Maintainer, scope api) and stores it on this page.                                                                                                  |
| The stored token can no longer be read: the server key that protects it was changed.                                           | A Maintainer of this ARC stores the token again (or a new one).                                                                                                                                                                                                   |
| PLANTdataHUB does not accept this token: it was revoked, has expired, or is not a personal access token.                       | Create a new access token for the project's service account on PLANTdataHUB (role Developer or Maintainer, scope api, with an expiry date) and store it here.                                                                                                     |
| PLANTdataHUB does not accept this token.                                                                                       | the same                                                                                                                                                                                                                                                          |
| This token was revoked.                                                                                                        | the same                                                                                                                                                                                                                                                          |
| This token is not active.                                                                                                      | the same                                                                                                                                                                                                                                                          |
| This token has the scope `<scopes>`, but committing needs the scope api.                                                       | the same                                                                                                                                                                                                                                                          |
| This token has no expiry date.                                                                                                 | the same                                                                                                                                                                                                                                                          |
| This token expired on `<date>`.                                                                                                | the same                                                                                                                                                                                                                                                          |
| This token belongs to `<user>`, a person, not a service account. Commits would carry their name and stop when they leave.      | Create a service account for this project on PLANTdataHUB (Settings, Access tokens, or the project's service accounts), give it the role Developer or Maintainer, and store a token of that account.                                                              |
| `<account>` is not a member of this ARC.                                                                                       | Add `<account>` to this project on PLANTdataHUB with the role Developer or Maintainer (Manage, Members).                                                                                                                                                          |
| `<account>` is a member of this ARC with a role that cannot push (access level `<level>`).                                     | Give `<account>` the role Developer or Maintainer in this project on PLANTdataHUB (Manage, Members).                                                                                                                                                              |
| The stored token now belongs to `<other account>`, not to `<account>`.                                                         | A Maintainer of this ARC stores the token again.                                                                                                                                                                                                                  |
| The token expires within a day (`<date>`).                                                                                     | Create a new token for the project's service account and store it on this page.                                                                                                                                                                                   |
| This ARC has no default branch to write to.                                                                                    | Push a first commit to the ARC on PLANTdataHUB.                                                                                                                                                                                                                   |
| `<account>` may not push to `<branch>`: the branch is protected for a higher role than `<account>`'s. (account is a Developer) | Either make `<account>` a Maintainer of this ARC (Manage, Members), or allow Developers + Maintainers to push to `<branch>` (Settings, Repository, Protected branches, "`<branch>`", Allowed to push and merge); the second also lets every human Developer push. |
| the same (account is a Maintainer)                                                                                             | Allow Maintainers to push to `<branch>` (Settings, Repository, Protected branches, "`<branch>`", Allowed to push and merge). If pushing must stay "No one", MIRA cannot write into this ARC.                                                                      |

More messages can appear when you press Store: "Import this ARC once before storing a write credential.",
"Paste the access token of the service account." and "Your PLANTdataHUB login can no longer be used. Sign in
again."

## 6. When the scores appear

GridScore gets its answer as soon as the commit is made. The scores are then **in your ARC**, but MIRA serves
them only after two more steps, which run by themselves:

1. Your ARC's CI rebuilds the RO-Crate (the CI job **ARC RO-Crate**).
2. MIRA imports the ARC again.

**Expect a few minutes.** Measured on 2026-12-18 on a test ARC, without a write: the job ARC RO-Crate took
about 12 seconds and the whole pipeline under a minute. The time from a real export to served scores has not
been measured yet. Shared CI runners can queue, so MIRA waits up to **10 minutes** for the CI.

The Write-back panel shows the newest export's progress, starting with "Last write: commit `<sha>` (time)":

| The panel says                                                                                                                  | Meaning                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Waiting for PLANTdataHUB to rebuild the ARC's RO-Crate; MIRA then imports it.                                                   | The CI is running (or has not started yet).                                   |
| The RO-Crate is rebuilt; MIRA imports it once the running import has ended.                                                     | Another import was already running; MIRA imports again after it.              |
| The RO-Crate was rebuilt and MIRA imports it (see the import status above); the observations appear in GET requests after that. | Done, or nearly: the import status above the panel shows the import.          |
| Not imported automatically.                                                                                                     | Something went wrong. The reason follows, and it is also in the write report. |

The reasons, each followed by "Once the ARC's CI has built the RO-Crate (after a fix, a new push), start the
import on the ARC's page in MIRA.":

- **The CI job failed** (or was canceled or skipped): "The ARC's CI job "ARC RO-Crate" failed for commit
  `<sha>` (`<link>`), so the RO-Crate was not rebuilt and MIRA did not import the write. The job's log says
  why." Open the link and read the job's log; the scores are in the ARC, only the RO-Crate is missing.
- **The pipeline has no such job:** "The ARC's CI pipeline for commit `<sha>` (`<link>`) has no job "ARC
  RO-Crate", …". Check the ARC's CI configuration.
- **No pipeline started within 10 minutes:** "No CI pipeline started for commit `<sha>` within 10 minutes, …".
- **The CI took longer than 10 minutes:** "The ARC's CI did not rebuild the RO-Crate for commit `<sha>` within
  10 minutes (`<link>`); job "ARC RO-Crate" is `<status>`. MIRA did not import the write." If the job finishes
  later, start the import on the ARC's page.
- **No token MIRA could use:** "Neither the ARC's write credential nor the PLANTdataHUB login of the user who
  wrote could be used. Store a valid write credential on this page (or sign in again), then start the import
  here."

The import buttons on the page stay usable while MIRA waits.

## 7. The write report

The collapsed **"Write report: N entries"** in the Write-back panel lists what MIRA did not write, where it had
to choose, and exports whose RO-Crate the CI did not rebuild. An entry names the plot, the trait and the time,
never the value or who sent it. When a later export causes the same entry, MIRA counts it ("3 times since …")
instead of repeating it. The newest 50 entries are kept; there is no button to clear them, older ones drop off.

What a "Not written (…)" entry means:

| Reason              | What happened                                                               | What to do                                                               |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `unknown-unit`      | The plot is not one of this ARC's plots.                                    | Check that the app imported the trial from this ARC.                     |
| `study-mismatch`    | The plot belongs to another study than the app said.                        | The same.                                                                |
| `unknown-variable`  | The trait is not a column of any datamap of this ARC.                       | Add the trait to the datamap and the data file's header, or drop it.     |
| `invalid-timestamp` | The time is missing or not a date.                                          | A problem of the app; report it to its developers.                       |
| `invalid-value`     | The value is empty, not a number, not a date, or not one of the categories. | Correct it in the app and export again.                                  |
| `conflict`          | The ARC already has another value for this plot, trait and time.            | Nothing is overwritten. GridScore never does this; another client might. |

Other kinds of entries: **batch rejected** (the whole export was refused, for example because no data file can
take a trait, a file could not be read, or a file is blocked; nothing was written), **tie-break** (several data
files could take a trait, section 2), **warning** (for example a data file that is the output of several assay tables, with the one that got the new rows),
and the CI failures of section 6.

## 8. Data files in Git LFS

Data files of an ARC are usually stored in Git LFS. MIRA keeps them there: it uploads the new content to LFS
and commits only the pointer. After each commit it checks that the file is still an LFS pointer.

If it is not (the file now sits in Git as plain content), MIRA **stops writing to that file** and the panel
lists it: "MIRA stopped writing to one data file: a write-back commit left it stored in git instead of Git
LFS." Exports that would write to it are refused until it is fixed. The fix shown is:

> Store `<path>` in Git LFS again (for example with ARCitect, or `git lfs migrate import --include="<path>"`)
> and push; MIRA writes to it again once it is an LFS file.

MIRA lifts the block by itself the next time it reads the file as an LFS pointer.

## 9. Checklist

- [ ] The ARC is imported into MIRA; its plots have a row and a column.
- [ ] A data file with its header row and a date column is committed, described by the datamap, and linked
      from the assay table.
- [ ] A project service account with role Maintainer (or Developer, with Developers allowed to push).
- [ ] A token for it with scope `api` and an expiry date, stored on the ARC's page in MIRA.
- [ ] The Write-back panel says **Ready**.
- [ ] A reminder in your calendar before the token expires.
- [ ] Whoever exports needs a MIRA API token that can write (Account → Tokens, "Can write observations into
      ARCs"), and must be able to read the ARC on PLANTdataHUB.
