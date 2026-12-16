import { fc, it } from '@fast-check/vitest';
import { setImmediate } from 'node:timers/promises';
import { describe, expect } from 'vitest';
import { decisionKinds, decisionsById, fromColumns, toColumns } from './decision-columns.ts';
import type { DecisionRecord, Decisions } from './types.ts';

describe('toColumns', () => {
	it('should keep each decision, when and how long, but not the metadata', async () => {
		// Arrange
		const decisions = {
			dsc_0001: { decision: 'super' as const, at: 1796000000000, ms: 700, meta: { iso: 400 } }
		};

		// Act
		const entries = fromColumns(await toColumns(decisions, setImmediate));

		// Assert
		expect(entries).toEqual([
			['dsc_0001', { decision: 'super', at: 1796000000000, ms: 700, meta: {} }]
		]);
	});

	it('should hold the decisions as they were when asked, through every pause', async () => {
		// Arrange: more decisions than one slice, with ones not yet taken changed at every pause.
		const decisions: Decisions = {};
		for (let index = 0; index < 12_000; index++)
			decisions[`p${index}`] = { decision: 'hot', at: index, ms: 1, meta: {} };
		const before = Object.entries(decisions).map(([id, record]) => [id, { ...record }]);
		let pauses = 0;
		const change = () => {
			pauses++;
			delete decisions[`p${11_000 + pauses}`];
			decisions[`p${11_999 - pauses}`] = { decision: 'not', at: -1, ms: 2, meta: {} };
			decisions[`new${pauses}`] = { decision: 'super', at: 0, ms: 0, meta: {} };
			return Promise.resolve();
		};

		// Act
		const entries = fromColumns(await toColumns(decisions, change));

		// Assert
		expect(pauses).toBe(2);
		expect(entries).toEqual(before);
	});
});

describe('fromColumns', () => {
	it.prop([fc.dictionary(fc.string(), decisionRecord())])(
		'should always give back what toColumns took, metadata aside',
		async (decisions) => {
			// Act
			const entries = fromColumns(await toColumns(decisions, setImmediate));

			// Assert
			expect(entries).toEqual(
				Object.entries(decisions).map(([id, record]) => [id, { ...record, meta: {} }])
			);
		}
	);

	it('should leave out a decision it does not know', () => {
		// Arrange: 255 is what toColumns stores for a decision outside decisionKinds.
		const columns = {
			ids: ['dsc_1', 'dsc_2'],
			decisions: new Uint8Array([2, 255]),
			at: new Float64Array([10, 20]),
			ms: new Float64Array([300, 400])
		};

		// Act
		const entries = fromColumns(columns);

		// Assert
		expect(entries).toEqual([['dsc_1', { decision: 'super', at: 10, ms: 300, meta: {} }]]);
	});
});

describe('decisionsById', () => {
	it('should look each decision up by its photo, leaving out one it does not know', () => {
		// Arrange: 255 is what toColumns stores for a decision outside decisionKinds.
		const columns = {
			ids: ['dsc_1', 'dsc_2', '__proto__'],
			decisions: new Uint8Array([2, 255, 0]),
			at: new Float64Array([10, 20, 30]),
			ms: new Float64Array([300, 400, 500])
		};

		// Act
		const byId = decisionsById(columns);

		// Assert
		expect([...byId]).toEqual([
			['dsc_1', 'super'],
			['__proto__', 'hot']
		]);
	});
});

// Helpers

function decisionRecord(): fc.Arbitrary<DecisionRecord> {
	return fc.record({
		decision: fc.constantFrom(...decisionKinds),
		at: fc.maxSafeInteger(),
		ms: fc.maxSafeInteger(),
		meta: fc.constant({})
	});
}
