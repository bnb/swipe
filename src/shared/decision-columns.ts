import { elementAt } from './element-at.ts';
import type {
	Decision,
	DecisionColumns,
	DecisionRecord,
	Decisions,
	FolderSnapshot,
	FolderView
} from './types.ts';

/** Every decision, at the index `DecisionColumns.decisions` stores for it. */
export const decisionKinds: readonly Decision[] = ['hot', 'not', 'super'];

/** A folder's decisions as columns, leaving out their metadata. */
export function toColumns(decisions: Decisions): DecisionColumns {
	const ids = Object.keys(decisions);
	const columns = {
		ids,
		decisions: new Uint8Array(ids.length),
		at: new Float64Array(ids.length),
		ms: new Float64Array(ids.length)
	};
	for (const [index, record] of Object.values(decisions).entries()) {
		columns.decisions[index] = decisionKinds.indexOf(record.decision);
		columns.at[index] = record.at;
		columns.ms[index] = record.ms;
	}
	return columns;
}

/**
 * Records back from columns, with empty metadata for `Session.addMetas` to fill. Entries rather
 * than an object, so an id like `__proto__` stays a photo.
 */
export function fromColumns({
	ids,
	decisions,
	at,
	ms
}: DecisionColumns): [string, DecisionRecord][] {
	return ids.flatMap((id, index): [string, DecisionRecord][] => {
		const decision = decisionKinds[elementAt(decisions, index)];
		// toColumns stores a decision it doesn't know (from a garbled file) as 255: leave it out.
		if (!decision) return [];
		return [[id, { decision, at: elementAt(at, index), ms: elementAt(ms, index), meta: {} }]];
	});
}

export const toView = (folder: FolderSnapshot): FolderView => ({
	...folder,
	decisions: toColumns(folder.decisions)
});
