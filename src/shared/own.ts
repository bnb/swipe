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
