import { describe, expect, it } from 'vitest';
import { brapiId, MIRA_NAMESPACE, uuidv5 } from './ids';

const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

describe('uuidv5', () => {
	// RFC 9562, appendix A.4, and the example in Python's uuid documentation.
	it('matches published vectors', () => {
		expect(uuidv5('www.example.com', DNS)).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
		expect(uuidv5('python.org', DNS)).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d');
	});

	it('hashes the name as UTF-8 and refuses a namespace that is not a UUID', () => {
		expect(uuidv5('Größe', DNS)).toMatch(V5);
		expect(uuidv5('Größe', DNS)).not.toBe(uuidv5('Gr??e', DNS));
		expect(() => uuidv5('x', 'not-a-uuid')).toThrow(/Not a UUID/);
	});
});

describe('brapiId', () => {
	it('is a valid version 5 UUID in the MIRA namespace', () => {
		const id = brapiId(1, 'observation', 'a|b|c|2026-12-17T10:36:12.000Z');
		expect(id).toMatch(V5);
		expect(id).toBe(uuidv5('1|observation|a|b|c|2026-12-17T10:36:12.000Z', MIRA_NAMESPACE));
	});

	it('is deterministic', () => {
		expect(brapiId(7, 'study', 'S1')).toBe(brapiId(7, 'study', 'S1'));
	});

	it('differs by ARC, by table and by source id', () => {
		const ids = [
			brapiId(1, 'study', 'S1'),
			brapiId(2, 'study', 'S1'),
			brapiId(1, 'trial', 'S1'),
			brapiId(1, 'study', 'S2')
		];
		expect(new Set(ids).size).toBe(ids.length);
	});

	// FROZEN. Ids MIRA has served (and that clients such as GridScore keep) are derived from the
	// namespace and the formula. If this fails, every DbId would change: revert, do not update.
	it('keeps the namespace and the formula', () => {
		expect(MIRA_NAMESPACE).toBe('d9d39fb9-453f-4cbf-948b-7c5a582553e2');
		expect(brapiId(1, 'observation_unit', 'Plot-1')).toBe('a459e505-a1c3-5aa0-a055-739a7f079bef');
	});
});
