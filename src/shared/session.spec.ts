import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import {
	decide,
	filterItems,
	matchesFilter,
	own,
	resumeCursor,
	takeBack,
	undo,
	type Session
} from './session.ts';
import type { Decision, DecisionRecord, Item } from './types.ts';

describe('decide', () => {
	it('should record the decision and move to the next photo', () => {
		// Arrange
		const session = start();

		// Act
		const next = decide(session, 'dsc_0001', record('hot'));

		// Assert
		expect(next.decisions.dsc_0001.decision).toBe('hot');
		expect(next.cursor).toBe(1);
	});

	it('should leave the session it was given untouched', () => {
		// Arrange
		const session = start();

		// Act
		decide(session, 'dsc_0001', record('hot'));

		// Assert
		expect(session).toEqual(start());
	});
});

describe('undo', () => {
	it('should clear the latest decision and go back to that photo', () => {
		// Arrange
		const session = decide(decide(start(), 'a', record('hot')), 'b', record('not'));

		// Act
		const { session: after, reverted } = undo(session);

		// Assert
		expect(after.decisions).toEqual({ a: record('hot') });
		expect(after.cursor).toBe(1);
		expect(reverted?.id).toBe('b');
	});

	it('should restore the earlier decision when a photo was decided twice', () => {
		// Arrange
		const first = decide(start(), 'a', record('not'));
		const again = decide({ ...first, cursor: 0 }, 'a', record('super'));

		// Act
		const { session } = undo(again);

		// Assert
		expect(session.decisions.a.decision).toBe('not');
	});

	it('should return to the photo it undid, wherever the cursor went since', () => {
		// Arrange
		const decided = decide({ ...start(), cursor: 4 }, 'e', record('hot'));

		// Act
		const { session } = undo({ ...decided, cursor: 9 });

		// Assert
		expect(session.cursor).toBe(4);
	});

	it('should do nothing past the start', () => {
		// Arrange
		const session = start();

		// Act
		const { session: after, reverted } = undo(session);

		// Assert
		expect(after).toBe(session);
		expect(reverted).toBeUndefined();
	});

	it.prop([fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c'), decision()))])(
		'should always get back to the start after undoing every decision',
		(steps) => {
			// Arrange
			let session = start();
			for (const [id, choice] of steps) session = decide(session, id, record(choice));

			// Act
			for (let step = 0; step < steps.length; step++) session = undo(session).session;

			// Assert
			expect(session).toEqual(start());
		}
	);
});

describe('takeBack', () => {
	it('should put back what a photo held before a decision that was not saved', () => {
		// Arrange
		const hot = record('hot');
		const first = decide({ decisions: {}, undo: [], cursor: 0 }, 'a', hot);
		const second = decide(decide(first, 'a', record('not')), 'b', record('super'));

		// Act
		const reDecided = takeBack(second, 'a', second.decisions.a, hot);
		const fresh = takeBack(second, 'b', second.decisions.b, undefined);

		// Assert
		expect(reDecided.decisions.a).toBe(hot);
		expect(fresh.decisions).not.toHaveProperty('b');
		expect(fresh.cursor).toBe(second.cursor);
	});

	it('should keep a newer decision made while the failed one was saving', () => {
		// Arrange
		const failed = decide({ decisions: {}, undo: [], cursor: 0 }, 'a', record('hot'));
		const newer = decide(failed, 'a', record('not'));

		// Act
		const after = takeBack(newer, 'a', failed.decisions.a, undefined);

		// Assert
		expect(after).toBe(newer);
	});
});

describe('matchesFilter', () => {
	it('should match undecided photos only under undecided and all', () => {
		// Act
		const matches = (['all', 'undecided', 'hot', 'not', 'super'] as const).map((filter) =>
			matchesFilter(undefined, filter)
		);

		// Assert
		expect(matches).toEqual([true, true, false, false, false]);
	});
});

describe('filterItems', () => {
	it('should keep only photos with the chosen decision, in folder order', () => {
		// Arrange
		const items = ['a', 'b', 'c', 'd'].map(item);
		const decisions = { a: record('super'), c: record('super'), d: record('hot') };

		// Act
		const list = filterItems(items, decisions, 'super');

		// Assert
		expect(list.map((entry) => entry.id)).toEqual(['a', 'c']);
	});
});

describe('resumeCursor', () => {
	it('should reopen a folder at its first undecided photo', () => {
		// Arrange
		const items = ['a', 'b', 'c'].map(item);

		// Act
		const cursor = resumeCursor(items, { a: record('hot'), c: record('not') });

		// Assert
		expect(cursor).toBe(1);
	});

	it('should land past the end when everything is decided', () => {
		// Arrange
		const items = ['a'].map(item);

		// Act
		const cursor = resumeCursor(items, { a: record('hot') });

		// Assert
		expect(cursor).toBe(1);
	});
});

describe('photos named like object properties', () => {
	it('should treat constructor and __proto__ as undecided photos', () => {
		// Arrange
		const items = ['__proto__', 'constructor', 'a'].map(item);

		// Act
		const cursor = resumeCursor(items, {});
		const undecided = filterItems(items, {}, 'undecided');

		// Assert
		expect(cursor).toBe(0);
		expect(undecided).toEqual(items);
	});

	it('should undo a decision on a photo named constructor back to none', () => {
		// Arrange
		const session = decide(start(), 'constructor', record('hot'));

		// Act
		const { session: after } = undo(session);

		// Assert
		expect(after.decisions).toEqual({});
	});

	it('should restore the earlier decision on a photo named __proto__', () => {
		// Arrange
		const session = decide(decide(start(), '__proto__', record('hot')), '__proto__', record('not'));

		// Act
		const { session: after } = undo(session);

		// Assert
		expect(Object.keys(after.decisions)).toEqual(['__proto__']);
		expect(own(after.decisions, '__proto__')?.decision).toBe('hot');
	});
});

// Helpers

function start(): Session {
	return { decisions: {}, undo: [], cursor: 0 };
}

function record(choice: Decision): DecisionRecord {
	return { decision: choice, at: 0, ms: 0, meta: {} };
}

function item(id: string): Item {
	return { id, name: id, jpeg: `${id}.jpg` };
}

function decision() {
	return fc.constantFrom<Decision>('hot', 'not', 'super');
}
