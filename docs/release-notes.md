# Release notes

## Unreleased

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
