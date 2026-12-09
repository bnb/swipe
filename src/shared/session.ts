import type { Decision, DecisionRecord, Decisions, Filter, Item } from './types.ts';

export interface UndoEntry {
	id: string;
	/** What the item held before, so undo restores a re-decision instead of clearing it. */
	previous: DecisionRecord | undefined;
	/** Cursor position when the decision was made, so undo returns to that photo. */
	cursor: number;
}

export interface Session {
	decisions: Decisions;
	undo: UndoEntry[];
	cursor: number;
}

/**
 * An id's own entry. Ids are file names, so one like `constructor` or `__proto__` must not find
 * what every object inherits.
 */
export function own<T>(record: Record<string, T>, id: string): T | undefined {
	return Object.hasOwn(record, id) ? record[id] : undefined;
}

/** Sets an id's own entry: plain assignment would set the prototype for an id like `__proto__`. */
export function setOwn<T>(record: Record<string, T>, id: string, value: T): void {
	Object.defineProperty(record, id, {
		value,
		writable: true,
		enumerable: true,
		configurable: true
	});
}

export function decide(session: Session, id: string, record: DecisionRecord): Session {
	return {
		decisions: { ...session.decisions, [id]: record },
		undo: [...session.undo, { id, previous: own(session.decisions, id), cursor: session.cursor }],
		cursor: session.cursor + 1
	};
}

/**
 * Puts back what an id held before a change that couldn't be saved. If the id has changed again
 * since, that newer change stands.
 */
export function takeBack(
	session: Session,
	id: string,
	unsaved: DecisionRecord | undefined,
	before: DecisionRecord | undefined
): Session {
	if (own(session.decisions, id) !== unsaved) return session;
	const decisions = { ...session.decisions };
	if (before) setOwn(decisions, id, before);
	else delete decisions[id];
	return { ...session, decisions };
}

/** Reverts the latest decision. With nothing to undo, returns the same session. */
export function undo(session: Session): { session: Session; reverted?: UndoEntry } {
	const reverted = session.undo.at(-1);
	if (!reverted) return { session };
	const decisions = { ...session.decisions };
	if (reverted.previous) setOwn(decisions, reverted.id, reverted.previous);
	else delete decisions[reverted.id];
	return {
		session: { decisions, undo: session.undo.slice(0, -1), cursor: reverted.cursor },
		reverted
	};
}

export function matchesFilter(decision: Decision | undefined, filter: Filter): boolean {
	if (filter === 'all') return true;
	if (filter === 'undecided') return decision === undefined;
	return decision === filter;
}

/**
 * The list to cull, taken once when a filter is picked. Re-deciding an item keeps it in place
 * instead of making it vanish from under the cursor.
 */
export function filterItems(items: Item[], decisions: Decisions, filter: Filter): Item[] {
	return items.filter((item) => matchesFilter(own(decisions, item.id)?.decision, filter));
}

/** Where to start in a reopened folder: the first photo without a decision. */
export function resumeCursor(items: Item[], decisions: Decisions): number {
	const index = items.findIndex((item) => !own(decisions, item.id));
	return index === -1 ? items.length : index;
}
