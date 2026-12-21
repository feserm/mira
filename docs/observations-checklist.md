# `GET /observations` and `GET /variables`: decisions and open points

Implemented: `GET /{repo}/brapi/v2/observations`, `/observations/{observationDbId}`, `/variables` and
`/variables/{observationVariableDbId}`, from the data files an ARC's datamaps describe. Code:
`etl/datamap.ts` (reads the datamap from the RO-Crate), `etl/tabular.ts` (parses the files),
`etl/observations.ts` (variables, observations, the row join, the report), `etl/extract.ts` (downloads),
`etl/load.ts`, and the routes under `src/routes/[repo]/brapi/v2/`.

## Decisions

| Question                        | Decision                                                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the values come from      | The files the datamaps describe (`File` with `#col=N` fragments). Extract downloads them from the repository files API, **default branch**, `lfs=true`, into `ro_crate_data_file`. Max 50 MB per file.                                                                     |
| Which commit                    | Default branch. The RO-Crate package does not say which commit it was built from. When a file's SHA-256 differs from the one in the crate, Transform warns and still imports.                                                                                              |
| File formats                    | Delimited text: tab, `;` or `,`, detected from the header line. RFC 4180 quoting, any line ending, UTF-8 or Windows-1252. `.xlsx`/`.xls` are recognised and reported as unsupported.                                                                                       |
| Which columns are variables     | Every column that is not a context column. Context columns are date, genotype, sample name, replicate, position, row and column, recognised by term or, without a term, by label/header. Columns without a term are normal.                                                |
| Column check                    | The `col=N` selector decides the column. The header found there must equal the datamap's `alternateName`, or the column is skipped and reported.                                                                                                                           |
| Variable, trait, method, scale  | Variable name = the file's header (`Plant_Height`); trait = the datamap label plus its term (`plant height`, TO:0000207); scale = unit + data type. A unit containing `;` is a list of categories (`;tassel` = nothing, or `tassel`). Method: one generic "Not described". |
| Same column in several datamaps | One variable per ARC per (label, unit, kind of scale). If only some datamaps give a term, that term is used and the gap is reported. Two different terms make two variables.                                                                                               |
| Sharing                         | Trait, method, scale and variable are **per ARC** (migration `0008`). A variable PUI is served so clients can merge across ARCs; MIRA never merges.                                                                                                                        |
| Row → observation unit          | 1. the process result's `row=N` selector; 2. sample-name column equal to one of the file's linked samples; 3. the same with one `-`-separated segment of the ISA name left out, if that is unambiguous and the same segment throughout the file.                           |
| Rows that match nothing         | Skipped. Counts, reasons and examples go in `ro_crate_staging.import_report`, shown on the ARC page.                                                                                                                                                                       |
| Values                          | `NA`, `N/A`, `NaN`, `null` and empty: no observation. Decimal comma becomes a point. Non-numbers on numeric scales and values outside a category list are skipped and reported.                                                                                            |
| Timestamps                      | ISO 8601 or day-first dotted (`27.04.16`, two-digit years as 20xx), stored as UTC midnight.                                                                                                                                                                                |
| Observation identity            | (file, sample, variable, date). It stays stable on re-import; a repeated key is reported and only the first is kept.                                                                                                                                                       |
| Derived assays (Sim/Avg)        | Real observations like the others (separate experiments).                                                                                                                                                                                                                  |

## What the phenosphere-benchmark ARC shows (for its curators)

- **Sample names in the data files leave out the study token.** The ISA has `ZEA 851-2016-2-1`, the
  file has `ZEA 851-2-1`. The crate's checksum matches the file, so both are current. All 3410 rows
  of phenotyping2016 match only through rule 3. Adding `row=` selectors to the processes, or using
  the ISA names in the files, would make the join exact.
- **leaf number** (`Growth.Stage`) has TO:0000241 in the two phenosphere datamaps only.
- **tassel**: the first date has `0` in every row, which is neither empty nor `tassel` (110 values
  skipped). `NA` is used for "no tassel yet", so it is indistinguishable from a missing measurement.
- Three columns (tassel, adult leaf, and leaf number in five assays) have no term.
- phenosphereAvg: samples `B73-phenosphereAvg-2-1` … `2-5` have two Row and two Column
  characteristics; `B73-phenosphereAvg-3-x` have Row_4 and Row_5. The phenosphereAvg study dates
  duplicate the glasshouse study's (2018-10-15 to 2019-02-07).

## Open

- [ ] Run a full import of phenosphere-benchmark on the deployment and read the report. Locally all
      seven files import once the ARC fixes (MRs !2 and !3 on PLANTdataHUB) are in.
- [ ] Network policy: PLANTdataHUB answers the RO-Crate package download with a redirect to its
      object storage, `s3.bwsfs.uni-freiburg.de` (seen 2026-12-16; `lfs=true` file downloads may do
      the same). With egress policies on, that host has to be in the worker's egress list or Extract
      fails. `fetch` follows the redirect and drops the `Authorization` header across hosts.
- [x] The `read_api` scope reads repository files and LFS objects (local import of ARC 3997,
      2026-12-16).
- [ ] The dropped-segment name rule can put rows on the wrong plant when an ARC's data files order
      replicate and position differently from the ISA (it did, in phenosphere-benchmark before the
      fixes). Check name matches against the replicate/position/row/column columns.
- [ ] `.xlsx` data files (would need a workbook parser as a direct dependency).
- [x] `search/observations` (synchronous, with `search/germplasm` and `search/observationunits`).
- [ ] `observations/table`, `search/variables`; seasons on observations.
- [ ] Re-run bravax against the new endpoints.
