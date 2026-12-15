import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { budgets, checkBudgets, failures, percentile } from '../harness/budgets.ts';

describe('percentile', () => {
	it('should be undefined with nothing measured', () => {
		expect(percentile([], 0.95)).toBeUndefined();
	});

	it('should take the nearest rank', () => {
		// Arrange
		const times = Array.from({ length: 200 }, (_, index) => 200 - index);

		// Act
		const p95 = percentile(times, 0.95);

		// Assert
		expect(p95).toBe(190);
		expect(percentile(times, 0.5)).toBe(100);
		expect(percentile(times, 1)).toBe(200);
	});

	it.prop([
		fc.array(fc.double({ noNaN: true }), { minLength: 1 }),
		fc.double({ min: 0, max: 1, noNaN: true })
	])('should return one of the values, with at least that share at or under it', (values, q) => {
		// Act
		const value = percentile(values, q)!;

		// Assert
		expect(values).toContain(value);
		const atOrUnder = values.filter((other) => other <= value).length;
		expect(atOrUnder / values.length).toBeGreaterThanOrEqual(q);
	});
});

describe('checkBudgets', () => {
	it('should list each layout over a limit and fail only enforced ones', () => {
		// Arrange
		const limit = budgets.burstP95Ms.limit;

		// Act
		const rows = checkBudgets({
			paired: { burstP95Ms: limit + 1, statsOpenMs: budgets.statsOpenMs.limit + 1 },
			raw: { burstP95Ms: limit }
		});

		// Assert
		const burst = rows.find((row) => row.metric === 'burstP95Ms')!;
		expect(burst.values).toEqual({ paired: limit + 1, raw: limit });
		expect(burst.over).toEqual(['paired']);
		expect(failures(rows).map((row) => row.metric)).toEqual(
			[burst, rows.find((row) => row.metric === 'statsOpenMs')!]
				.filter((row) => row.enforce)
				.map((row) => row.metric)
		);
	});

	it('should fail a budget enforced on some layouts only on those', () => {
		// Arrange
		const over = budgets.moveMainLagMs.limit + 1;

		// Act
		const reported = checkBudgets({ paired: { moveMainLagMs: over }, jpeg: { moveMainLagMs: 0 } });
		const failed = checkBudgets({ paired: { moveMainLagMs: over }, raw: { moveMainLagMs: over } });

		// Assert
		expect(failures(reported)).toEqual([]);
		expect(failures(failed)).toEqual([
			expect.objectContaining({
				metric: 'moveMainLagMs',
				over: ['paired', 'raw'],
				failing: ['raw']
			})
		]);
	});

	it('should leave a layout that measured nothing out of the over list', () => {
		// Act
		const rows = checkBudgets({ jpeg: {} });

		// Assert
		expect(rows).toHaveLength(Object.keys(budgets).length);
		expect(rows.every((row) => row.over.length === 0)).toBe(true);
	});
});
