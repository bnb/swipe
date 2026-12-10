import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { filterItems, matchesFilter, resumeCursor, Session } from './session.ts';
import { computeStats } from './stats.ts';
import type { Decision, DecisionRecord, Filter, Item, ItemMeta } from './types.ts';

describe('Session', () => {
	it('should start from the decisions a folder saved', () => {
		// Arrange
		const saved = { dsc_0001: record('hot'), dsc_0002: record('super') };

		// Act
		const session = new Session(saved);

		// Assert
		expect(Object.fromEntries(session.decisions)).toEqual(saved);
		expect(session.count('hot')).toBe(1);
		expect(session.count('super')).toBe(1);
	});
});

describe('decide', () => {
	it('should record the decision and count it', () => {
		// Arrange
		const session = new Session();

		// Act
		session.decide('dsc_0001', record('hot'), 0);

		// Assert
		expect(session.peek('dsc_0001')?.decision).toBe('hot');
		expect(session.count('hot')).toBe(1);
	});

	it('should move a re-decided photo from one count to the other', () => {
		// Arrange
		const session = new Session({ a: record('not') });

		// Act
		session.decide('a', record('super'), 0);

		// Assert
		expect([session.count('not'), session.count('super')]).toEqual([0, 1]);
	});
});

describe('undoLast', () => {
	it('should clear the latest decision and say where it was made', () => {
		// Arrange
		const session = new Session();
		session.decide('a', record('hot'), 0);
		session.decide('b', record('not'), 1);

		// Act
		const undid = session.undoLast();

		// Assert
		expect(Object.fromEntries(session.decisions)).toEqual({ a: record('hot') });
		expect(undid?.reverted).toMatchObject({ id: 'b', cursor: 1 });
		expect(undid?.undone).toEqual(record('not'));
	});

	it('should restore the earlier decision when a photo was decided twice', () => {
		// Arrange
		const session = new Session();
		session.decide('a', record('not'), 0);
		session.decide('a', record('super'), 0);

		// Act
		session.undoLast();

		// Assert
		expect(session.peek('a')?.decision).toBe('not');
	});

	it('should do nothing past the start', () => {
		// Arrange
		const session = new Session({ a: record('hot') });

		// Act
		const undid = session.undoLast();

		// Assert
		expect(undid).toBeUndefined();
		expect(session.peek('a')?.decision).toBe('hot');
	});

	it.prop([fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c'), decision()))])(
		'should always get back to the start after undoing every decision',
		(steps) => {
			// Arrange
			const session = new Session({ c: record('hot') });
			for (const [index, [photo, choice]] of steps.entries()) {
				session.decide(photo, record(choice), index);
			}

			// Act
			while (session.undoLast());

			// Assert
			expect(Object.fromEntries(session.decisions)).toEqual({ c: record('hot') });
			expect(session.count('hot')).toBe(1);
		}
	);
});

describe('takeBack', () => {
	it('should put back what a photo held before a decision that was not saved', () => {
		// Arrange
		const hot = record('hot');
		const session = new Session({ a: hot });
		session.decide('a', record('not'), 0);
		session.decide('b', record('super'), 1);

		// Act
		const reDecided = session.takeBack('a', session.peek('a'), hot);
		const fresh = session.takeBack('b', session.peek('b'), undefined);

		// Assert
		expect([reDecided, fresh]).toEqual([true, true]);
		expect(session.peek('a')).toBe(hot);
		expect(session.decisions.has('b')).toBe(false);
	});

	it('should keep a newer decision made while the failed one was saving', () => {
		// Arrange
		const session = new Session();
		session.decide('a', record('hot'), 0);
		const failed = session.peek('a');
		session.decide('a', record('not'), 0);

		// Act
		const tookBack = session.takeBack('a', failed, undefined);

		// Assert
		expect(tookBack).toBe(false);
		expect(session.peek('a')?.decision).toBe('not');
	});
});

describe('setList', () => {
	it('should count only decided photos in the list', () => {
		// Arrange
		const session = new Session({ a: record('hot'), b: record('not'), z: record('hot') });

		// Act
		session.setList(['a', 'b', 'c'].map(item));

		// Assert
		expect(session.count('listed')).toBe(2);
	});
});

describe('addToList', () => {
	it('should count decided photos that join the list once', () => {
		// Arrange
		const session = new Session({ a: record('hot'), b: record('not') });
		session.setList([item('a')]);

		// Act
		session.addToList(['a', 'b', 'c'].map(item));

		// Assert
		expect(session.count('listed')).toBe(2);
	});
});

describe('removeFromList', () => {
	it('should stop counting decided photos that leave the list, once', () => {
		// Arrange
		const session = new Session({ a: record('hot'), b: record('not') });
		session.setList(['a', 'b', 'c'].map(item));

		// Act
		session.removeFromList(['a', 'a', 'c', 'z']);

		// Assert
		expect(session.count('listed')).toBe(1);
	});
});

describe('addMeta', () => {
	it('should give metadata to a photo decided before it was read', () => {
		// Arrange
		const session = new Session({ a: record('hot') });

		// Act
		session.addMeta('a', { camera: 'ILCE-7M4' });

		// Assert
		expect(session.stats.stats().by.camera).toEqual([
			{ key: 'ILCE-7M4', total: 1, kept: 1, keepRate: 1 }
		]);
	});

	it('should keep metadata a photo already has', () => {
		// Arrange
		const session = new Session({ a: record('hot', { camera: 'ILCE-7M4' }) });

		// Act
		session.addMeta('a', { camera: 'Z 6' });
		session.addMeta('b', { camera: 'Z 6' });

		// Assert
		expect(session.stats.stats().by.camera.map((row) => row.key)).toEqual(['ILCE-7M4']);
	});
});

describe('addMetas', () => {
	it('should give metadata to photos opened without it', () => {
		// Arrange
		const session = new Session([['__proto__', record('hot')]]);

		// Act
		session.addMetas([['__proto__', { camera: 'ILCE-7M4' }]]);

		// Assert
		expect(session.stats.stats().by.camera.map((row) => row.key)).toEqual(['ILCE-7M4']);
	});

	it('should give metadata to a decision that undo puts back', () => {
		// Arrange
		const session = new Session([['a', record('hot')]]);
		session.decide('a', record('not', { camera: 'Z 6' }), 0);
		session.addMetas([['a', { camera: 'ILCE-7M4' }]]);

		// Act
		session.undoLast();

		// Assert
		expect(session.peek('a')?.meta).toEqual({ camera: 'ILCE-7M4' });
	});
	it('should leave decisions made since the open as they are', () => {
		// Arrange
		const session = new Session();
		session.decide('a', record('hot', { camera: 'Z 6' }), 0);
		session.decide('a', record('not'), 0);
		session.decide('b', record('hot'), 1);
		session.addMetas([['a', { camera: 'ILCE-7M4' }]]);

		// Act
		session.undoLast();
		session.undoLast();

		// Assert
		expect(session.peek('a')?.meta).toEqual({ camera: 'Z 6' });
	});
});

describe('stats', () => {
	it('should keep stats current after they were first read', () => {
		// Arrange
		const session = new Session({ a: record('hot') });
		const before = session.stats.stats().total;

		// Act
		session.decide('b', record('not'), 1);

		// Assert
		expect([before, session.stats.stats().total]).toEqual([1, 2]);
	});
});

describe('Session counts', () => {
	it.prop([fc.dictionary(id(), decision()), fc.array(step())])(
		'should always equal a full recount after any decide, undo, take-back and filter',
		(saved, steps) => {
			// Arrange
			const items = ids.map(item);
			const session = new Session(
				Object.fromEntries(Object.entries(saved).map(([key, choice]) => [key, record(choice)]))
			);
			let list = items;
			session.setList(list);
			const saves: { id: string; unsaved?: DecisionRecord; before?: DecisionRecord }[] = [];

			// Act
			for (const [index, action] of steps.entries()) {
				if (action.kind === 'decide') {
					const before = session.peek(action.id);
					session.decide(action.id, record(action.decision, action.meta), index);
					saves.push({ id: action.id, unsaved: session.peek(action.id), before });
				} else if (action.kind === 'undo') {
					const undid = session.undoLast();
					if (undid) {
						const { reverted, undone } = undid;
						saves.push({ id: reverted.id, unsaved: reverted.previous, before: undone });
					}
				} else if (action.kind === 'takeBack') {
					const save = saves[action.pick % Math.max(1, saves.length)];
					if (save) session.takeBack(save.id, save.unsaved, save.before);
				} else if (action.kind === 'meta') {
					session.addMeta(action.id, action.meta);
				} else {
					list = filterItems(items, session, action.filter);
					session.setList(list);
				}
			}

			// Assert
			const records = [...session.decisions.values()];
			for (const choice of ['hot', 'not', 'super'] as const) {
				expect(session.count(choice)).toBe(records.filter((one) => one.decision === choice).length);
			}
			expect(session.count('listed')).toBe(list.filter((one) => session.peek(one.id)).length);
			expect(session.stats.stats()).toEqual(computeStats(records));
		}
	);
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
		const session = new Session({ a: record('super'), c: record('super'), d: record('hot') });

		// Act
		const list = filterItems(items, session, 'super');

		// Assert
		expect(list.map((entry) => entry.id)).toEqual(['a', 'c']);
	});
});

describe('resumeCursor', () => {
	it('should reopen a folder at its first undecided photo', () => {
		// Arrange
		const items = ['a', 'b', 'c'].map(item);

		// Act
		const cursor = resumeCursor(items, new Session({ a: record('hot'), c: record('not') }));

		// Assert
		expect(cursor).toBe(1);
	});

	it('should land past the end when everything is decided', () => {
		// Arrange
		const items = ['a'].map(item);

		// Act
		const cursor = resumeCursor(items, new Session({ a: record('hot') }));

		// Assert
		expect(cursor).toBe(1);
	});
});

describe('photos named like object properties', () => {
	it('should treat constructor and __proto__ as undecided photos', () => {
		// Arrange
		const items = ['__proto__', 'constructor', 'a'].map(item);
		const session = new Session();

		// Act
		const cursor = resumeCursor(items, session);
		const undecided = filterItems(items, session, 'undecided');

		// Assert
		expect(cursor).toBe(0);
		expect(undecided).toEqual(items);
	});

	it('should restore the earlier decision on a photo named __proto__', () => {
		// Arrange
		const session = new Session();
		session.decide('__proto__', record('hot'), 0);
		session.decide('__proto__', record('not'), 0);

		// Act
		session.undoLast();

		// Assert
		expect([...session.decisions.keys()]).toEqual(['__proto__']);
		expect(session.peek('__proto__')?.decision).toBe('hot');
	});
});

// Helpers

const ids = ['a', 'b', 'c', 'd', 'constructor'];

function record(choice: Decision, read: ItemMeta = {}): DecisionRecord {
	return { decision: choice, at: 0, ms: 700, meta: read };
}

function item(key: string): Item {
	return { id: key, name: key, jpeg: `${key}.jpg` };
}

function id() {
	return fc.constantFrom(...ids);
}

function decision() {
	return fc.constantFrom<Decision>('hot', 'not', 'super');
}

function meta() {
	return fc.record({ camera: fc.constantFrom('ILCE-7M4', 'Z 6') }, { requiredKeys: [] });
}

function step() {
	return fc.oneof(
		fc.record({
			kind: fc.constant('decide' as const),
			id: id(),
			decision: decision(),
			meta: meta()
		}),
		fc.record({ kind: fc.constant('undo' as const) }),
		fc.record({ kind: fc.constant('takeBack' as const), pick: fc.nat() }),
		fc.record({ kind: fc.constant('meta' as const), id: id(), meta: meta() }),
		fc.record({
			kind: fc.constant('filter' as const),
			filter: fc.constantFrom<Filter>('all', 'undecided', 'hot', 'not', 'super')
		})
	);
}
