import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { computeStats, maxDecisionMs, pace } from './stats.ts';
import type { Decision, DecisionRecord, ItemMeta } from './types.ts';

describe('computeStats', () => {
	it('should count decisions and the share kept', () => {
		// Arrange
		const records = [record('super'), record('hot'), record('not'), record('not')];

		// Act
		const stats = computeStats(records);

		// Assert
		expect(stats.counts).toEqual({ super: 1, hot: 1, not: 2 });
		expect(stats.keepRate).toBe(0.5);
	});

	it('should report nothing kept and no time with no decisions', () => {
		// Act
		const stats = computeStats([]);

		// Assert
		expect(stats.keepRate).toBe(0);
		expect(stats.medianMs).toBeUndefined();
	});

	it('should take the median time per decision, leaving out breaks', () => {
		// Arrange
		const records = [
			record('hot', {}, 1000),
			record('hot', {}, 3000),
			record('not', {}, maxDecisionMs + 1)
		];

		// Act
		const stats = computeStats(records);

		// Assert
		expect(stats.medianMs).toBe(2000);
	});

	it('should total JPEG and RAW bytes kept and in the not pile separately', () => {
		// Arrange
		const records = [
			record('super', { jpegBytes: 10, rawBytes: 100 }),
			record('not', { jpegBytes: 20, rawBytes: 200 }),
			record('not', { rawBytes: 300 })
		];

		// Act
		const stats = computeStats(records);

		// Assert
		expect(stats.kept).toEqual({ jpeg: 10, raw: 100 });
		expect(stats.notBytes).toEqual({ jpeg: 20, raw: 500 });
	});

	it('should break keep rate down by camera, most used first', () => {
		// Arrange
		const records = [
			record('hot', { camera: 'X-T5' }),
			record('not', { camera: 'Z 6' }),
			record('super', { camera: 'Z 6' }),
			record('not', { camera: 'Z 6' })
		];

		// Act
		const { camera } = computeStats(records).by;

		// Assert
		expect(camera).toEqual([
			{ key: 'Z 6', total: 3, kept: 1, keepRate: 1 / 3 },
			{ key: 'X-T5', total: 1, kept: 1, keepRate: 1 }
		]);
	});

	it('should label focal length, aperture and ISO groups the way photographers write them', () => {
		// Arrange
		const records = [record('hot', { focalLength: 49.9, aperture: 1.8, iso: 400 })];

		// Act
		const { by } = computeStats(records);

		// Assert
		expect([by.focalLength[0].key, by.aperture[0].key, by.iso[0].key]).toEqual([
			'50 mm',
			'f/1.8',
			'ISO 400'
		]);
	});

	it('should leave photos without a value out of that breakdown', () => {
		// Arrange
		const records = [record('hot', { lens: 'NIKKOR Z 50mm f/1.8 S' }), record('hot')];

		// Act
		const { lens } = computeStats(records).by;

		// Assert
		expect(lens).toEqual([{ key: 'NIKKOR Z 50mm f/1.8 S', total: 1, kept: 1, keepRate: 1 }]);
	});

	it.prop([
		fc.array(fc.tuple(decision(), fc.option(fc.constantFrom('A', 'B', 'C'), { nil: undefined })))
	])('should always keep breakdown totals within the decision count', (entries) => {
		// Arrange
		const records = entries.map(([choice, camera]) => record(choice, { camera }));

		// Act
		const stats = computeStats(records);

		// Assert
		const total = stats.by.camera.reduce((sum, row) => sum + row.total, 0);
		expect(total).toBe(entries.filter(([, camera]) => camera !== undefined).length);
		expect(stats.counts.hot + stats.counts.not + stats.counts.super).toBe(stats.total);
		expect(stats.keepRate).toBeGreaterThanOrEqual(0);
		expect(stats.keepRate).toBeLessThanOrEqual(1);
	});
});

describe('pace', () => {
	it('should give decisions per minute between the first and last timestamp', () => {
		// Arrange: 31 decisions, one every two seconds, span one minute.
		const timestamps = Array.from({ length: 31 }, (_, index) => index * 2000);

		// Act
		const perMinute = pace(timestamps);

		// Assert
		expect(perMinute).toBe(30);
	});

	it('should be 0 with fewer than two decisions or no time between them', () => {
		// Assert
		expect(pace([])).toBe(0);
		expect(pace([5])).toBe(0);
		expect(pace([5, 5])).toBe(0);
	});
});

// Helpers

function record(choice: Decision, meta: ItemMeta = {}, ms = 1000): DecisionRecord {
	return { decision: choice, at: 0, ms, meta };
}

function decision() {
	return fc.constantFrom<Decision>('hot', 'not', 'super');
}
