import { describe, expect, it } from 'vitest';
import { elementAt } from './element-at.ts';

describe('elementAt', () => {
	it('should return the element at an index in range', () => {
		expect(elementAt(['a', 'b'], 1)).toBe('b');
		expect(elementAt(new Float64Array([0, 2.5]), 0)).toBe(0);
	});

	it('should throw for an index out of range', () => {
		expect(() => elementAt(['a'], 1)).toThrow(new RangeError('index 1 is out of range (length 1)'));
		expect(() => elementAt(new Uint8Array(2), -1)).toThrow(RangeError);
	});
});
