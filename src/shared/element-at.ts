/**
 * The element at an index the caller already knows is in range, such as one from a loop bound
 * or a parallel array of the same length. Out of range is a bug, so it throws instead of
 * handing back undefined the way plain indexing would.
 */
export function elementAt<T>(list: ArrayLike<T>, index: number): T {
	const element = list[index];
	if (element === undefined)
		throw new RangeError(`index ${index} is out of range (length ${list.length})`);
	return element;
}
