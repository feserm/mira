# 0005: MIRA is a faithful view of the ARC

Status: accepted. Date: 2026-12-16.

## Context

MIRA imports ARCs from PLANTdataHUB and serves them through BrAPI. The ARC is the source of truth: MIRA has no data entry of its own, and the ARC's maintainer is the only person who can change what it says. Until now three things broke that:

- **Shared rows.** Germplasm was upserted globally on `germplasm_pui`, contacts on ORCID, then e-mail, then name and institute, and locations on name and institute, all last write wins (`upsertGermplasm`, `upsertContact`, `upsertLocation` in `load.ts`). Re-importing ARC B overwrote the passport data, the contact details or the site that ARC A served, although nobody changed ARC A.
- **A live lookup.** `commonCropName` came from NCBI Taxonomy at Transform time. A re-transform of an unchanged ARC could serve different data when NCBI changed, and Transform depended on a third-party host.
- **An invented identifier.** A germplasm with no identifier in the ARC got the PUI `${arcId}:${sourceId}`, a value nobody stated.

The last two existed only because `germplasm_pui` and `common_crop_name` were `NOT NULL`. BrAPI requires `commonCropName` and `germplasmPUI` only on `GermplasmNewRequest` (the write side); the read schema requires only `germplasmDbId`.

Passport data and pedigree also change upstream at the genebank. The ARC's copy is the only record of the material the experiment was actually run against, so an update must be a deliberate change to that ARC, not a side effect of another ARC's import.

## Decision

**Principle.** MIRA never improves, corrects or completes ARC data. No row it serves for one ARC carries a value that ARC did not state. If the ARC is wrong or incomplete, the fix belongs in the ARC, and its maintainer makes it.

**Rule.** Every BrAPI table has `arc_id` (FK to `ro_crate_staging.arc_id`, `on delete cascade`) and `source_id`, unique together. There are no global unique constraints on business keys. PUI, ORCID and e-mail stay ordinary columns. Linking the same accession, person or site across ARCs is the client's job, as it already is for observation variable PUIs.

- **What the ARC does not state is `null`.** `germplasm_pui` and `common_crop_name` are nullable. A germplasm's PUI is the material source DOI, else the material's first external ID (both ARC fields), else `null`. `commonCropName` has no MIAPPE source and is `null`.
- **Transform makes no outbound calls.** Its result depends on the staged RO-Crate and data files alone, so re-running it on an unchanged ARC gives the same rows.
- **Identity within one ARC.** Germplasm keeps the material's source name as `source_id`. A contact's `source_id` is `orcid:<id>`, else `email:<address>`, else `name:<name>|<institute>`; the same person on the investigation and on several studies is one row per ARC. When one ARC lists the same key with different details, that is an inconsistency in the ARC: the last occurrence wins and a line goes into `import_report`. A location's `source_id` is `<name>|<institute>`.
- **Tables Transform does not populate yet** (season, program, person, list, ontology, breeding method, germplasm attribute) follow the same rule now, so there is no exception to remember when they are filled.

**Out of scope: drift detection.** Comparing an ARC's passport data with the genebank's current record is useful, but it is a property of the ARC, not of MIRA's view of it. It belongs with ARC validation tooling, where the maintainer can act on it.

## Alternatives considered

- **Keep shared rows, but first write wins** (or merge field by field). Still lets one ARC decide what another serves, and the outcome depends on import order.
- **A shared passport row with per-ARC overrides.** Keeps one DbId per PUI, but every read has to merge two sources, and "what this ARC said" is no longer one row.
- **Store the NCBI answer at import instead of looking it up per Transform.** Stable across re-transforms, but still a value the ARC did not state.
- **Keep a synthetic PUI, namespaced more clearly.** Clients would still read it as an identifier someone assigned. `null` says what is true.
- **Drift detection in MIRA.** MIRA would need genebank clients and a place to show the result, and could not fix anything; the ARC is where the fix happens.

## Consequences

- Every `germplasmDbId`, `locationDbId` and `contactDbId` changes once, when the migration that applies this ADR rebuilds the BrAPI tables from `ro_crate_staging`. BrAPI lists are empty until the worker has re-run Transform and Load for every ARC.
- The same PUI, ORCID or site now has one DbId per repo. A client that wants one record per accession merges on `germplasmPUI`.
- `germplasmPUI` and `commonCropName` can be `null` in responses.
- Re-importing one ARC can no longer change another ARC's rows. Rows an ARC no longer contains are pruned, including germplasm, contacts and locations, which were never deleted before.
- A `contactDbId` no longer tells a caller that a person on one ARC is the same row as on another. This supersedes the contacts paragraph of [ADR 0002](0002-arc-access-control.md).
- The same accession used by ten ARCs is stored ten times. That is cheap at MIRA's size, and it is the point.
- The worker no longer needs egress to NCBI.
