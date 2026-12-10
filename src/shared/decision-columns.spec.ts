import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { decisionKinds, fromColumns, toColumns, toView } from './decision-columns.ts';
import type { DecisionRecord, FolderSnapshot } from './types.ts';

describe('toColumns', () => {
	it('should keep each decision, when and how long, but not the metadata', () => {
		// Arrange
		const decisions = {
			dsc_0001: { decision: 'super' as const, at: 1796000000000, ms: 700, meta: { iso: 400 } }
		};

		// Act
		const entries = fromColumns(toColumns(decisions));

		// Assert
		expect(entries).toEqual([
			['dsc_0001', { decision: 'super', at: 1796000000000, ms: 700, meta: {} }]
		]);
	});
});

describe('toView', () => {
	it('should keep the rest of the folder as it is', () => {
		// Arrange
		const folder: FolderSnapshot = {
			path: '/Volumes/Card',
			items: [{ id: 'dsc_0001', name: 'DSC_0001', jpeg: 'DSC_0001.JPG' }],
			decisions: {},
			exported: 2,
			canUndoMove: true,
			setAside: false,
			complete: false
		};

		// Act
		const view = toView(folder);

		// Assert
		expect({ ...view, decisions: undefined }).toEqual({ ...folder, decisions: undefined });
	});
});

describe('fromColumns', () => {
	it.prop([fc.dictionary(fc.string(), decisionRecord())])(
		'should always give back what toColumns took, metadata aside',
		(decisions) => {
			// Act
			const entries = fromColumns(toColumns(decisions));

			// Assert
			expect(entries).toEqual(
				Object.entries(decisions).map(([id, record]) => [id, { ...record, meta: {} }])
			);
		}
	);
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
