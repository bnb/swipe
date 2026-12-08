import type { PrefetchSettings } from './types.ts';

export const defaultPrefetch: PrefetchSettings = {
	ahead: 12,
	behind: 3,
	rawAhead: 3,
	rawBehind: 1
};

export interface PlanEntry {
	index: number;
	/** Whether the RAW preview should be decoded too, not just extracted to disk. */
	raw: boolean;
}

/**
 * The items worth having ready around the cursor, most urgent first: the cursor itself, then
 * neighbours by distance, with each step behind weighted like several steps ahead because
 * culling mostly moves forward and only goes back on undo.
 */
export function prefetchPlan(
	cursor: number,
	length: number,
	settings: PrefetchSettings
): PlanEntry[] {
	const { ahead, behind, rawAhead, rawBehind } = settings;
	const backWeight = behind > 0 ? Math.max(1, ahead / behind) : 1;
	const entries: (PlanEntry & { score: number })[] = [];
	const from = Math.max(0, cursor - behind);
	const to = Math.min(length - 1, cursor + ahead);
	for (let index = from; index <= to; index++) {
		const distance = index - cursor;
		const score = distance >= 0 ? distance : -distance * backWeight;
		const raw = distance >= 0 ? distance <= rawAhead : -distance <= rawBehind;
		entries.push({ index, raw, score });
	}
	return entries
		.toSorted((a, b) => a.score - b.score || b.index - a.index)
		.map(({ index, raw }) => ({ index, raw }));
}
