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

function breakdown(
	records: DecisionRecord[],
	key: (meta: ItemMeta) => string | undefined
): Breakdown[] {
	const groups = new Map<string, { total: number; kept: number }>();
	for (const record of records) {
		const name = key(record.meta);
		if (name === undefined) continue;
		const group = groups.get(name) ?? { total: 0, kept: 0 };
		group.total++;
		if (isKept(record.decision)) group.kept++;
		groups.set(name, group);
	}
	return [...groups]
		.map(([name, { total, kept }]) => ({ key: name, total, kept, keepRate: kept / total }))
		.toSorted((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = values.toSorted((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function computeStats(records: DecisionRecord[]): Stats {
	const counts: Record<Decision, number> = { hot: 0, not: 0, super: 0 };
	const kept: Bytes = { jpeg: 0, raw: 0 };
	const notBytes: Bytes = { jpeg: 0, raw: 0 };
	for (const { decision, meta } of records) {
		counts[decision]++;
		const bucket = isKept(decision) ? kept : notBytes;
		bucket.jpeg += meta.jpegBytes ?? 0;
		bucket.raw += meta.rawBytes ?? 0;
	}
	const total = records.length;
	return {
		total,
		counts,
		keepRate: total === 0 ? 0 : (counts.hot + counts.super) / total,
		medianMs: median(records.map((record) => record.ms).filter((ms) => ms <= maxDecisionMs)),
		kept,
		notBytes,
		by: {
			camera: breakdown(records, groupKey.camera),
			lens: breakdown(records, groupKey.lens),
			focalLength: breakdown(records, groupKey.focalLength),
			aperture: breakdown(records, groupKey.aperture),
			iso: breakdown(records, groupKey.iso)
		}
	};
}

/**
 * Decisions per minute over the given timestamps (epoch ms, ascending). Needs two decisions
 * to measure a rate; fewer give 0.
 */
export function pace(timestamps: number[]): number {
	if (timestamps.length < 2) return 0;
	const span = timestamps[timestamps.length - 1] - timestamps[0];
	if (span <= 0) return 0;
	return ((timestamps.length - 1) / span) * 60_000;
}
