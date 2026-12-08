import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { defaultPrefetch, prefetchPlan } from './prefetch.ts';

describe('prefetchPlan', () => {
	it('should start at the cursor and look ahead before behind', () => {
		// Arrange
		const settings = { ahead: 4, behind: 1, rawAhead: 1, rawBehind: 0 };

		// Act
		const plan = prefetchPlan(10, 100, settings);

		// Assert
		expect(plan.map((entry) => entry.index)).toEqual([10, 11, 12, 13, 14, 9]);
	});

	it('should weigh one step back like several steps ahead', () => {
		// Act
		const plan = prefetchPlan(10, 100, defaultPrefetch);

		// Assert
		const order = plan.map((entry) => entry.index);
		expect(order.indexOf(9)).toBeGreaterThan(order.indexOf(13));
		expect(order.indexOf(9)).toBeLessThan(order.indexOf(15));
	});

	it('should cover the default window of 12 ahead and 3 behind', () => {
		// Act
		const plan = prefetchPlan(50, 100, defaultPrefetch);

		// Assert
		expect(plan.map((entry) => entry.index).toSorted((a, b) => a - b)).toEqual(
			Array.from({ length: 16 }, (_, index) => 47 + index)
		);
	});

	it('should flag RAW decoding only close to the cursor', () => {
		// Arrange
		const settings = { ahead: 5, behind: 2, rawAhead: 1, rawBehind: 1 };

		// Act
		const plan = prefetchPlan(5, 20, settings);

		// Assert
		expect(
			plan
				.filter((entry) => entry.raw)
				.map((entry) => entry.index)
				.toSorted()
		).toEqual([4, 5, 6]);
	});

	it('should stop at the ends of the folder', () => {
		// Act
		const plan = prefetchPlan(1, 3, defaultPrefetch);

		// Assert
		expect(plan.map((entry) => entry.index).toSorted()).toEqual([0, 1, 2]);
	});

	it('should plan nothing for an empty folder', () => {
		// Act
		const plan = prefetchPlan(0, 0, defaultPrefetch);

		// Assert
		expect(plan).toEqual([]);
	});

	it.prop([fc.nat(), fc.nat(), window()])(
		'should always list each index once, inside the folder and the window, cursor first',
		(cursor, length, settings) => {
			// Act
			const plan = prefetchPlan(cursor, length, settings);

			// Assert
			const indices = plan.map((entry) => entry.index);
			expect(new Set(indices).size).toBe(indices.length);
			for (const index of indices) {
				expect(index).toBeGreaterThanOrEqual(Math.max(0, cursor - settings.behind));
				expect(index).toBeLessThanOrEqual(Math.min(length - 1, cursor + settings.ahead));
			}
			if (cursor < length) expect(indices[0]).toBe(cursor);
		}
	);
});

// Helpers

function window() {
	return fc.record({
		ahead: fc.nat({ max: 50 }),
		behind: fc.nat({ max: 50 }),
		rawAhead: fc.nat(),
		rawBehind: fc.nat()
	});
}
