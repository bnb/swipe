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
	for (const [index, id] of ids.entries()) {
		const record = decisions[id];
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
	return ids.map((id, index) => [
		id,
		{ decision: decisionKinds[decisions[index]], at: at[index], ms: ms[index], meta: {} }
	]);
}

export const toView = (folder: FolderSnapshot): FolderView => ({
	...folder,
	decisions: toColumns(folder.decisions)
});
