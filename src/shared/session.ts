import { SvelteMap } from 'svelte/reactivity';
import { StatsTally } from './stats.ts';
import type { Decision, DecisionRecord, Decisions, Filter, Item, ItemMeta } from './types.ts';

export interface UndoEntry {
	id: string;
	/** What the item held before, so undo restores a re-decision instead of clearing it. */
	previous: DecisionRecord | undefined;
	/** Cursor position when the decision was made, so undo returns to that photo. */
	cursor: number;
}

/** What the session counts: photos with each decision, and decided photos in the list. */
export type Count = Decision | 'listed';

/** Reads a map without subscribing to it, so a walk over every photo doesn't track each one. */
const peek: <K, V>(map: Map<K, V>, key: K) => V | undefined = (map, key) =>
	Map.prototype.get.call(map, key);

/**
 * The decisions in an open folder. Every change happens in place and keeps the counts and stats
 * running, so a key costs the same with 50 decisions as with 50,000.
 */
export class Session {
	/** Reactive per photo, so a view reading one photo's decision updates only with it. */
	readonly decisions: SvelteMap<string, DecisionRecord>;
	readonly undo: UndoEntry[] = [];
	readonly #counts: SvelteMap<Count, number>;
	/** Ids in the list being culled, so a decision knows whether it counts as listed. */
	#listed = new Set<string>();
	#stats: StatsTally | undefined;

	constructor(decisions: Decisions | [string, DecisionRecord][] = {}) {
		const entries = Array.isArray(decisions) ? decisions : Object.entries(decisions);
		const counts = { hot: 0, not: 0, super: 0, listed: 0 };
		for (const [, { decision }] of entries) counts[decision]++;
		this.decisions = new SvelteMap(entries);
		this.#counts = new SvelteMap(Object.entries(counts) as [Count, number][]);
	}

	/**
	 * Stats over every decision. Folded on first use, so opening a folder doesn't hold its first
	 * photo for them, then kept current one decision at a time.
	 */
	get stats(): StatsTally {
		if (!this.#stats) {
			this.#stats = new StatsTally();
			for (const record of Map.prototype.values.call(this.decisions)) this.#stats.add(record);
		}
		return this.#stats;
	}

	count(of: Count): number {
		return this.#counts.get(of)!;
	}

	/** What a photo holds now, without making the caller depend on it. */
	peek(id: string): DecisionRecord | undefined {
		return peek(this.decisions, id);
	}

	/** Takes the list being culled, after a filter is picked or photos come and go. */
	setList(items: readonly Item[]): void {
		this.#listed = new Set(items.map((item) => item.id));
		this.#counts.set('listed', items.filter((item) => this.peek(item.id)).length);
	}

	/** Adds photos that joined the list. */
	addToList(items: readonly Item[]): void {
		for (const { id } of items) {
			if (this.#listed.has(id)) continue;
			this.#listed.add(id);
			if (this.peek(id)) this.#add('listed', 1);
		}
	}

	/** Takes out photos that left the list. */
	removeFromList(ids: Iterable<string>): void {
		for (const id of ids) if (this.#listed.delete(id) && this.peek(id)) this.#add('listed', -1);
	}

	decide(id: string, record: DecisionRecord, cursor: number): void {
		this.undo.push({ id, previous: this.peek(id), cursor });
		this.#set(id, record);
	}

	/**
	 * Reverts the latest decision. Returns it with what its photo held until now, or undefined with
	 * nothing to undo.
	 */
	undoLast(): { reverted: UndoEntry; undone: DecisionRecord | undefined } | undefined {
		const reverted = this.undo.pop();
		if (!reverted) return undefined;
		const undone = this.peek(reverted.id);
		this.#set(reverted.id, reverted.previous);
		return { reverted, undone };
	}

	/**
	 * Puts back what an id held before a change that couldn't be saved, and says whether it did. If
	 * the id has changed again since, that newer change stands.
	 */
	takeBack(id: string, unsaved: DecisionRecord | undefined, before: DecisionRecord | undefined) {
		if (this.peek(id) !== unsaved) return false;
		this.#set(id, before);
		return true;
	}

	/** Gives a photo decided before its metadata was read the metadata, once it is. */
	addMeta(id: string, meta: ItemMeta): void {
		const record = this.peek(id);
		if (!record || Object.keys(record.meta).length > 0) return;
		this.#stats?.remove(record);
		// In place, so a save that fails can still find the record it would take back.
		record.meta = meta;
		this.#stats?.add(record);
	}

	/**
	 * Gives records opened without their metadata (`fromColumns`) the metadata that followed,
	 * including records an undo would put back.
	 */
	addMetas(metas: [string, ItemMeta][]): void {
		for (const [id, meta] of metas) this.addMeta(id, meta);
		if (this.undo.length === 0) return;
		const byId = new Map(metas);
		for (const { id, previous } of this.undo) {
			const meta = byId.get(id);
			if (meta && previous && Object.keys(previous.meta).length === 0) previous.meta = meta;
		}
	}

	#set(id: string, record: DecisionRecord | undefined): void {
		const old = this.peek(id);
		const listed = this.#listed.has(id);
		if (old) {
			this.#add(old.decision, -1);
			this.#stats?.remove(old);
			if (listed) this.#add('listed', -1);
		}
		if (!record) {
			this.decisions.delete(id);
			return;
		}
		this.decisions.set(id, record);
		this.#add(record.decision, 1);
		this.#stats?.add(record);
		if (listed) this.#add('listed', 1);
	}

	#add(of: Count, by: number): void {
		this.#counts.set(of, peek(this.#counts, of)! + by);
	}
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
export function filterItems(items: Item[], session: Session, filter: Filter): Item[] {
	return items.filter((item) => matchesFilter(session.peek(item.id)?.decision, filter));
}

/** Where to start in a reopened folder: the first photo without a decision. */
export function resumeCursor(items: Item[], session: Session): number {
	const index = items.findIndex((item) => !session.peek(item.id));
	return index === -1 ? items.length : index;
}
