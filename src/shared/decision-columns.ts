import { elementAt } from './element-at.ts';
import type { Decision, DecisionColumns, DecisionRecord, Decisions } from './types.ts';

/** Every decision, at the index `DecisionColumns.decisions` stores for it. */
export const decisionKinds: readonly Decision[] = ['hot', 'not', 'super'];

/** Decisions put into columns between pauses. */
const columnSlice = 5000;

/**
 * A folder's decisions as columns, leaving out their metadata, with `pause` between slices so a
 * folder of 45,000 never holds the event loop for long. The ids and records are taken at once,
 * and a record is replaced rather than changed (its metadata aside), so the columns hold the
 * decisions as they were when this was called.
 */
export async function toColumns(
	decisions: Decisions,
	pause: () => Promise<unknown>
): Promise<DecisionColumns> {
	const ids = Object.keys(decisions);
	const records = Object.values(decisions);
	const columns = {
		ids,
		decisions: new Uint8Array(ids.length),
		at: new Float64Array(ids.length),
		ms: new Float64Array(ids.length)
	};
	for (let from = 0; from < ids.length; from += columnSlice) {
		if (from > 0) await pause();
		for (let index = from; index < Math.min(ids.length, from + columnSlice); index++) {
			const record = elementAt(records, index);
			columns.decisions[index] = decisionKinds.indexOf(record.decision);
			columns.at[index] = record.at;
			columns.ms[index] = record.ms;
		}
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

/** Each decision by its photo's id, to look photos up in. */
export function decisionsById({ ids, decisions }: DecisionColumns): Map<string, Decision> {
	const byId = new Map<string, Decision>();
	for (const [index, id] of ids.entries()) {
		const decision = decisionKinds[elementAt(decisions, index)];
		if (decision) byId.set(id, decision);
	}
	return byId;
}
