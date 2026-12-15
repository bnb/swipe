import type { Decision, DecisionRecord, ItemMeta } from './types.ts';

/** Longer looks than this count as a break, not as time spent deciding. */
export const maxDecisionMs = 60_000;

export interface Breakdown {
	key: string;
	total: number;
	kept: number;
	keepRate: number;
}

export interface Bytes {
	jpeg: number;
	raw: number;
}

export interface Stats {
	total: number;
	counts: Record<Decision, number>;
	/** Share of decisions that were hot or super, 0 to 1. */
	keepRate: number;
	/** Median time per decision in ms, or undefined with no decisions. */
	medianMs?: number;
	kept: Bytes;
	/** What deleting the "not" pile would free. */
	notBytes: Bytes;
	by: Record<'camera' | 'lens' | 'focalLength' | 'aperture' | 'iso', Breakdown[]>;
}

const isKept = (decision: Decision) => decision !== 'not';

const groupKey: Record<keyof Stats['by'], (meta: ItemMeta) => string | undefined> = {
	camera: (meta) => meta.camera,
	lens: (meta) => meta.lens,
	focalLength: (meta) =>
		meta.focalLength === undefined ? undefined : `${Math.round(meta.focalLength)} mm`,
	aperture: (meta) => (meta.aperture === undefined ? undefined : `f/${meta.aperture}`),
	iso: (meta) => (meta.iso === undefined ? undefined : `ISO ${meta.iso}`)
};

type Group = { total: number; kept: number };
type Groups = Record<keyof Stats['by'], Map<string, Group>>;

const groupNames = Object.keys(groupKey) as (keyof Stats['by'])[];

/** Adds `by` to `into`'s entry for `key`, dropping the entry once it counts nothing. */
function bump<K>(into: Map<K, number>, key: K, by: number): void {
	const count = (into.get(key) ?? 0) + by;
	if (count === 0) into.delete(key);
	else into.set(key, count);
}

/** The middle of the times counted in `times` (time to how many decisions took it). */
function median(times: Map<number, number>): number | undefined {
	const sorted = [...times].toSorted(([a], [b]) => a - b);
	const total = sorted.reduce((sum, [, count]) => sum + count, 0);
	if (total === 0) return undefined;
	// The time at a zero-based position among every decision, in order.
	const at = (position: number) => {
		let seen = 0;
		return sorted.find(([, count]) => (seen += count) > position)![0];
	};
	const middle = Math.floor(total / 2);
	return total % 2 ? at(middle) : (at(middle - 1) + at(middle)) / 2;
}

/**
 * Stats that take in or give back one decision at a time, so they stay current at any number of
 * decisions and `stats()` costs no more with 50,000 than with 50.
 */
export class StatsTally {
	#total = 0;
	readonly #counts: Record<Decision, number> = { hot: 0, not: 0, super: 0 };
	readonly #kept: Bytes = { jpeg: 0, raw: 0 };
	readonly #notBytes: Bytes = { jpeg: 0, raw: 0 };
	/** How many decisions took each time, in ms, leaving out breaks. */
	readonly #times = new Map<number, number>();
	readonly #groups = Object.fromEntries(groupNames.map((name) => [name, new Map()])) as Groups;

	get total(): number {
		return this.#total;
	}

	count(decision: Decision): number {
		return this.#counts[decision];
	}

	add(record: DecisionRecord): void {
		this.#fold(record, 1);
	}

	remove(record: DecisionRecord): void {
		this.#fold(record, -1);
	}

	#fold({ decision, meta, ms }: DecisionRecord, sign: 1 | -1): void {
		const kept = isKept(decision);
		this.#total += sign;
		this.#counts[decision] += sign;
		const bucket = kept ? this.#kept : this.#notBytes;
		bucket.jpeg += sign * (meta.jpegBytes ?? 0);
		bucket.raw += sign * (meta.rawBytes ?? 0);
		if (ms <= maxDecisionMs) bump(this.#times, ms, sign);
		for (const name of groupNames) {
			const key = groupKey[name](meta);
			if (key === undefined) continue;
			const groups = this.#groups[name];
			const group = groups.get(key) ?? { total: 0, kept: 0 };
			group.total += sign;
			if (kept) group.kept += sign;
			if (group.total === 0) groups.delete(key);
			else groups.set(key, group);
		}
	}

	/** Stats over every decision taken in here and in `others`. */
	stats(others: StatsTally[] = []): Stats {
		const tallies = [this, ...others];
		const sum = (pick: (tally: StatsTally) => number) =>
			tallies.reduce((total, tally) => total + pick(tally), 0);
		const total = sum((tally) => tally.#total);
		const counts: Record<Decision, number> = {
			hot: sum((tally) => tally.#counts.hot),
			not: sum((tally) => tally.#counts.not),
			super: sum((tally) => tally.#counts.super)
		};
		const times = new Map<number, number>();
		for (const tally of tallies) for (const [ms, count] of tally.#times) bump(times, ms, count);
		const breakdown = (name: keyof Stats['by']): Breakdown[] => {
			const merged = new Map<string, Group>();
			for (const tally of tallies) {
				for (const [key, group] of tally.#groups[name]) {
					const into = merged.get(key) ?? { total: 0, kept: 0 };
					merged.set(key, { total: into.total + group.total, kept: into.kept + group.kept });
				}
			}
			return [...merged]
				.map(([key, group]) => Object.assign(group, { key, keepRate: group.kept / group.total }))
				.toSorted((a, b) => b.total - a.total || a.key.localeCompare(b.key));
		};
		return {
			total,
			counts,
			keepRate: total === 0 ? 0 : (counts.hot + counts.super) / total,
			medianMs: median(times),
			kept: { jpeg: sum((tally) => tally.#kept.jpeg), raw: sum((tally) => tally.#kept.raw) },
			notBytes: {
				jpeg: sum((tally) => tally.#notBytes.jpeg),
				raw: sum((tally) => tally.#notBytes.raw)
			},
			by: Object.fromEntries(groupNames.map((name) => [name, breakdown(name)])) as Stats['by']
		};
	}
}

export function computeStats(records: DecisionRecord[]): Stats {
	const tally = new StatsTally();
	for (const record of records) tally.add(record);
	return tally.stats();
}

/**
 * Decisions per minute over the given timestamps (epoch ms, ascending). Needs two decisions
 * to measure a rate; fewer give 0.
 */
export function pace(timestamps: number[]): number {
	const [first] = timestamps;
	const last = timestamps.at(-1);
	if (first === undefined || last === undefined) return 0;
	// One decision spans 0 ms, so it gives 0 here too.
	const span = last - first;
	if (span <= 0) return 0;
	return ((timestamps.length - 1) / span) * 60_000;
}
