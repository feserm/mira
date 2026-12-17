import { describe, expect, it } from 'vitest';
import { coordinate, postedStudyIds, resolveUnits, type StoredUnit } from './resolve-units';

const stored = (id: string, x: string | null, y: string | null, studyId = 's1'): StoredUnit => ({
	id,
	name: `name-${id}`,
	studyId,
	positionX: x,
	positionY: y
});
const posted = (x: unknown, y: unknown, studyDbId: unknown = 's1') => ({
	studyDbId,
	observationUnitPosition: { positionCoordinateX: x, positionCoordinateY: y }
});

describe('coordinate', () => {
	it('reads integers as numbers, so 7, "7" and " 07 " are the same column', () => {
		expect([coordinate(7), coordinate('7'), coordinate(' 07 ')]).toEqual(['7', '7', '7']);
	});
	it('compares anything else as trimmed text, and an empty one is no coordinate', () => {
		expect(coordinate(' A ')).toBe('A');
		expect([coordinate(''), coordinate('  '), coordinate(null), coordinate(NaN)]).toEqual([
			undefined,
			undefined,
			undefined,
			undefined
		]);
	});
});

describe('resolveUnits', () => {
	it('matches by study and both coordinates, and ignores stored units without a position', () => {
		const units = [stored('a', '1', '2'), stored('b', null, null), stored('c', '1', '2', 's2')];
		const { data, status } = resolveUnits([posted(1, '02'), posted('2', '1')], units);
		expect(data).toEqual([
			{
				additionalInfo: {},
				externalReferences: [],
				...posted(1, '02'),
				observationUnitDbId: 'a',
				observationUnitName: 'name-a',
				observations: null
			}
		]);
		expect(status).toHaveLength(1);
		expect(status[0].message).toMatch(/^Observation unit at index 1: no observation unit/);
	});

	it('keeps what the client sent for additionalInfo and externalReferences', () => {
		const unit = {
			...posted('1', '2'),
			additionalInfo: { k: 'v' },
			externalReferences: [{ x: 1 }]
		};
		const { data } = resolveUnits([unit], [stored('a', '1', '2')]);
		expect(data[0]).toMatchObject({ additionalInfo: { k: 'v' }, externalReferences: [{ x: 1 }] });
	});

	it('lists the posted string study ids once each', () => {
		expect(postedStudyIds([posted(1, 1, 'x'), posted(1, 1, 'x'), posted(1, 1, 5), null])).toEqual([
			'x'
		]);
	});
});
