import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getCrosswalk, transformRoCrate } from './transform';
import {
	arcSpec,
	GREENHOUSE_COMMENTS,
	POE,
	QUILL,
	ROE,
	roCrate,
	type ArcSpec,
	type StudySpec
} from '$lib/server/test-support/arc-fixtures';

describe('getCrosswalk', () => {
	it('loads a non-empty ISA <-> BrAPI crosswalk from the bundled sssom.tsv', () => {
		const entries = getCrosswalk();
		expect(entries.length).toBeGreaterThan(0);
		for (const e of entries) {
			expect(e.isaId).toMatch(/^isa_/);
			expect(e.brapiId).toMatch(/^brapi_/);
		}
	});
});

// Transform makes no outbound calls (docs/adr/0005-faithful-arc-view.md). Any fetch is recorded and
// refused, so a regression fails the dedicated test below instead of touching the network.
const fetchSpy = vi.fn(async () => {
	throw new Error('Transform must not fetch');
});

const ARC_ID = 7;
const transform = (spec: ArcSpec = arcSpec(), arcId = ARC_ID) =>
	transformRoCrate(roCrate(spec), arcId);

describe('transformRoCrate', () => {
	beforeAll(() => {
		vi.stubGlobal('fetch', fetchSpy);
	});
	afterAll(() => {
		vi.unstubAllGlobals();
	});

	describe('investigation -> trial', () => {
		it('maps the crosswalk fields (identifier, title, description) and tags the ARC', async () => {
			const { trials } = await transform();
			expect(trials).toHaveLength(1);
			expect(trials[0]).toMatchObject({
				arcId: ARC_ID,
				sourceId: 'INV1',
				name: 'Drought trial',
				description: 'Barley and maize under drought'
			});
		});

		it('reads license and MIAPPE version from ISA comments into the hand-shaped fields', async () => {
			const [trial] = (await transform()).trials;
			expect(trial.datasetAuthorships).toEqual([{ license: 'CC-BY-4.0' }]);
			expect(trial.additionalInfo).toEqual({ miappeVersion: '1.1' });
		});

		it('formats the publication: DOI from the crosswalk, citation by hand', async () => {
			const [trial] = (await transform()).trials;
			expect(trial.publications).toEqual([
				{
					publicationPUI: '10.1234/example',
					publicationReference: 'Roe R, Poe P. A drought paper.'
				}
			]);
		});

		it('cites at most six authors, then "et al"', async () => {
			const authors = 'A, B, C, D, E, F, G, H';
			const [trial] = (
				await transform(arcSpec({ publications: [{ doi: '10.1/x', authors, title: 'T.' }] }))
			).trials;
			expect(trial.publications?.[0].publicationReference).toBe('A, B, C, D, E, F, et al. T.');
		});

		it('still yields one dataset-authorship entry and no extra keys without license or version', async () => {
			const [trial] = (await transform(arcSpec({ comments: {}, publications: [] }))).trials;
			expect(trial.datasetAuthorships).toEqual([{}]);
			expect(trial.publications).toEqual([]);
			expect(trial.additionalInfo).toBeUndefined();
		});

		// BUG (found in S2.10): the investigation's submission and public-release dates never reach the
		// trial. ARCtrl 3.2.0 does not write them into the RO-Crate (and the reader does not restore
		// them), so `datasetAuthorships[0].submissionDate/publicReleaseDate` stay empty for every real
		// ARC although sssom.tsv and the registries in transform.ts map them. Remove `.fails` when fixed.
		it.fails('maps submission and public release date into datasetAuthorships', async () => {
			const [trial] = (await transform()).trials;
			expect(trial.datasetAuthorships?.[0]).toMatchObject({
				submissionDate: '2024-01-01',
				publicReleaseDate: '2024-06-01'
			});
		});
	});

	describe('studies and locations', () => {
		it('emits one study per ISA study with its identifier as source id and study code', async () => {
			const { studies } = await transform();
			expect(studies.map((s) => [s.sourceId, s.studyCode, s.name])).toEqual([
				['S1', 'S1', 'Greenhouse run'],
				['S2', 'S2', 'Field run']
			]);
			expect(studies.every((s) => s.arcId === ARC_ID)).toBe(true);
		});

		it('maps the comment-based study fields and reshapes the observation level hierarchy', async () => {
			const [s1] = (await transform()).studies;
			expect(s1).toMatchObject({
				description: 'First study',
				startDate: '2024-03-01',
				endDate: '2024-05-30',
				culturalPractices: 'Watered twice a week',
				observationLevels: [
					{ levelName: 'field', levelOrder: 0 },
					{ levelName: 'plot', levelOrder: 1 },
					{ levelName: 'plant', levelOrder: 2 }
				]
			});
		});

		it('leaves optional fields absent (not null, not empty) when the ISA study lacks them', async () => {
			const s2 = (await transform()).studies[1];
			for (const key of [
				'startDate',
				'endDate',
				'culturalPractices',
				'observationLevels',
				'description'
			]) {
				expect(s2, key).not.toHaveProperty(key);
			}
		});

		it('falls back to the identifier when a study has no title', async () => {
			const untitled: StudySpec = { identifier: 'S9', title: '' };
			const { studies } = await transform(arcSpec({ studies: [untitled] }));
			expect(studies[0].name).toBe('S9');
		});

		it('builds a location only for studies that carry site fields, and links it to that study', async () => {
			const { locations, studyLocations } = await transform();
			expect(locations).toHaveLength(1);
			expect(locations[0]).toMatchObject({
				arcId: ARC_ID,
				sourceId: 'Site X|Example Institute',
				name: 'Site X',
				instituteName: 'Example Institute',
				countryName: 'Germany'
			});
			expect(studyLocations).toEqual([
				{ studySourceId: 'S1', locationSourceId: 'Site X|Example Institute' }
			]);
		});

		it('makes two studies at the same site one location, linked to both', async () => {
			const spec = arcSpec();
			spec.studies[1] = { ...spec.studies[1], comments: GREENHOUSE_COMMENTS };
			const { locations, studyLocations, report } = await transform(spec);
			expect(locations.map((l) => l.sourceId)).toEqual(['Site X|Example Institute']);
			expect(studyLocations.map((l) => [l.studySourceId, l.locationSourceId])).toEqual([
				['S1', 'Site X|Example Institute'],
				['S2', 'Site X|Example Institute']
			]);
			expect(report.warnings).toEqual([]);
		});

		it('reports one site described two ways, and imports the last description', async () => {
			const spec = arcSpec();
			spec.studies[1] = {
				...spec.studies[1],
				comments: { ...GREENHOUSE_COMMENTS, 'Geographic location (country)': 'Austria' }
			};
			const { locations, report } = await transform(spec);
			expect(locations).toHaveLength(1);
			expect(locations[0].countryName).toBe('Austria');
			expect(report.warnings).toEqual([
				'Location "Site X|Example Institute" appears more than once with different countryName; ' +
					'the last occurrence was imported.'
			]);
		});

		it('writes coordinates as GeoJSON [longitude, latitude] (and altitude when given)', async () => {
			const { locations } = await transform();
			expect(locations[0].coordinates).toEqual({
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [11.3, 51.8] }
			});
			const withAltitude = arcSpec();
			withAltitude.studies[0] = {
				...withAltitude.studies[0],
				comments: { ...withAltitude.studies[0].comments, 'Geographic location (altitude)': '118' }
			};
			const { locations: located } = await transform(withAltitude);
			expect(located[0].coordinates?.geometry).toMatchObject({ coordinates: [11.3, 51.8, 118] });
		});
	});

	describe('contacts', () => {
		const RICH = 'orcid:0000-0001-2345-6789';
		const PAT = 'email:pat.poe@example.org';
		const QUINN = 'name:Quinn Quill|Sample Station';
		const ONA = 'orcid:0000-0002-0000-0001';

		it('maps each person once per ARC, identified by ORCID, else e-mail, else name + institute', async () => {
			const { contacts } = await transform();
			expect(contacts).toEqual([
				{
					arcId: ARC_ID,
					sourceId: RICH,
					name: 'Rich Roe',
					email: ROE.email,
					orcid: ROE.orcid,
					type: 'Principal investigator',
					instituteName: 'Example Institute'
				},
				{
					arcId: ARC_ID,
					sourceId: PAT,
					name: 'Pat Poe',
					email: POE.email,
					instituteName: 'Example Institute'
				},
				{ arcId: ARC_ID, sourceId: QUINN, name: 'Quinn Quill', instituteName: QUILL.affiliation },
				{
					arcId: ARC_ID,
					sourceId: ONA,
					name: 'Ona Orc',
					orcid: ONA.slice(6),
					instituteName: 'Example Institute'
				}
			]);
			// absent identifiers stay absent: nothing is filled in
			expect(contacts[2].email ?? null).toBeNull();
			expect(contacts[2].orcid ?? null).toBeNull();
		});

		it('links investigation contacts to the trial and study contacts to their study, by sourceId', async () => {
			const { trialContacts, studyContacts } = await transform();
			expect(trialContacts).toEqual([RICH, PAT, QUINN]);
			// Rich is on the investigation and on S1, Pat on the investigation and S2: one row each
			expect(studyContacts.map((c) => [c.studySourceId, c.contactSourceId])).toEqual([
				['S1', RICH],
				['S1', ONA],
				['S2', PAT]
			]);
		});

		// One ORCID is one Person node in the RO-Crate, so ORCID listings can't disagree once
		// serialised. The same e-mail under two spellings of a name can: two nodes, one sourceId.
		it('reports a person listed twice with different details, and imports the last listing', async () => {
			const spec = arcSpec();
			const patricia = { ...POE, firstName: 'Patricia', affiliation: 'Elsewhere' };
			spec.studies[1] = { ...spec.studies[1], contacts: [patricia] };
			const { contacts, report } = await transform(spec);
			expect(contacts.filter((c) => c.sourceId === PAT)).toEqual([
				expect.objectContaining({ name: 'Patricia Poe', instituteName: 'Elsewhere' })
			]);
			expect(report.warnings).toEqual([
				`Contact "${PAT}" appears more than once with different name, instituteName; ` +
					'the last occurrence was imported.'
			]);
		});

		it('reports nothing when the repeated listings agree', async () => {
			expect((await transform()).report.warnings).toEqual([]);
		});
	});

	describe('germplasm and observation units', () => {
		it('emits one germplasm row per source accession with genus and species', async () => {
			const { germplasm } = await transform();
			expect(germplasm.map((g) => [g.germplasmName, g.genus, g.species])).toEqual([
				['Seed-A', 'Zea', 'mays'],
				['Seed-B', 'Hordeum', 'vulgare']
			]);
		});

		it("identifies germplasm within the ARC by the material's source name", async () => {
			const { germplasm } = await transform();
			expect(germplasm.map((g) => [g.arcId, g.sourceId])).toEqual([
				[ARC_ID, 'Seed-A'],
				[ARC_ID, 'Seed-B']
			]);
		});

		it('makes no fetch calls', async () => {
			fetchSpy.mockClear();
			await transform();
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it('leaves germplasmPui null when the ARC states no identifier', async () => {
			const { germplasm } = await transform();
			expect(germplasm.map((g) => g.germplasmPui)).toEqual([null, null]);
		});

		it("takes germplasmPui from the material's external ID in the ARC", async () => {
			const spec = arcSpec();
			spec.studies[0] = {
				...spec.studies[0],
				materials: spec.studies[0].materials!.map((m, i) =>
					i === 0 ? { ...m, externalId: 'DOI:10.25642/IPK/GBIS/1' } : m
				)
			};
			const { germplasm } = await transform(spec);
			expect(germplasm.map((g) => g.germplasmPui)).toEqual(['DOI:10.25642/IPK/GBIS/1', null]);
		});

		it('leaves commonCropName unset: MIAPPE has no source for it', async () => {
			const { germplasm } = await transform();
			expect(germplasm.map((g) => g.commonCropName ?? null)).toEqual([null, null]);
		});

		it('emits one observation unit per sample, typed by its observation level', async () => {
			const { observationUnits } = await transform();
			expect(observationUnits.map((u) => [u.sourceId, u.observationUnitName])).toEqual([
				['Plot-1', 'Plot-1'],
				['Plot-2', 'Plot-2']
			]);
			expect(observationUnits[0].observationUnitPosition?.observationLevel).toEqual({
				levelName: 'plot'
			});
			expect(observationUnits.every((u) => u.arcId === ARC_ID)).toBe(true);
		});

		it('links each observation unit to the germplasm it grew from, and to its study', async () => {
			const r = await transform();
			const byUnit = new Map(
				r.observationUnitGermplasm.map((l) => [l.observationUnit, l.germplasmSourceId])
			);
			expect(byUnit.get(r.observationUnits[0])).toBe('Seed-A');
			expect(byUnit.get(r.observationUnits[1])).toBe('Seed-B');
			expect(r.studyObservationUnits.map((l) => l.studySourceId)).toEqual(['S1', 'S1']);
		});

		it('emits one germplasm row when two studies use the same accession', async () => {
			const spec = arcSpec();
			spec.studies[1] = {
				...spec.studies[1],
				materials: [{ source: 'Seed-A', genus: 'Zea', species: 'mays', sample: 'Plot-9' }]
			};
			const r = await transform(spec);
			expect(r.germplasm.map((g) => g.germplasmName)).toEqual(['Seed-A', 'Seed-B']);
			expect(r.observationUnits.map((u) => u.sourceId)).toEqual(['Plot-1', 'Plot-2', 'Plot-9']);
		});
	});

	describe('shape and determinism', () => {
		it('is deterministic: the same crate gives the same entities', async () => {
			const crate = roCrate();
			const a = await transformRoCrate(crate, ARC_ID);
			const b = await transformRoCrate(crate, ARC_ID);
			expect(b).toEqual(a);
		});

		it('does not mutate the staged crate it is given', async () => {
			const crate = roCrate();
			const before = JSON.stringify(crate);
			await transformRoCrate(crate, ARC_ID);
			expect(JSON.stringify(crate)).toBe(before);
		});

		it('handles an investigation with no studies and no contacts: one trial, nothing else', async () => {
			const r = await transform(arcSpec({ studies: [], contacts: [] }));
			expect(r.trials).toHaveLength(1);
			for (const key of [
				'studies',
				'contacts',
				'studyContacts',
				'locations',
				'germplasm',
				'observationUnits'
			] as const) {
				expect(r[key], key).toEqual([]);
			}
		});

		// Observations come from the datamap's data files (observations.test.ts); this ARC has none.
		it('produces no observations or variables without a datamap', async () => {
			const r = await transform();
			expect([r.observations, r.observationVariables, r.report.dataFiles]).toEqual([[], [], []]);
		});

		// Known gap (docs/testing.md section 6): these are not mapped yet. This pins the current
		// behaviour so that implementing one of them has to update this test deliberately.
		it('does not yet produce images or events', async () => {
			const r = await transform();
			expect([r.images, r.events]).toEqual([[], []]);
		});
	});

	describe('malformed input', () => {
		const crate = roCrate() as { '@graph': { '@id': string }[] };
		const malformed: [string, unknown][] = [
			['null', null],
			['a string', 'not a crate'],
			['a number', 5],
			['an array', []],
			['an empty object', {}],
			['a crate with an empty graph', { ...crate, '@graph': [] }],
			[
				'a crate without the root dataset',
				{ ...crate, '@graph': crate['@graph'].filter((n) => n['@id'] !== './') }
			]
		];

		it.each(malformed)(
			'rejects %s with a readable parse error and returns no partial result',
			async (_name, input) => {
				await expect(transformRoCrate(input, ARC_ID)).rejects.toThrow(
					/Could not parse ARC-RO-Crate metadata/
				);
			}
		);
	});
});
