import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';

/** Whether `child` is `parent` or somewhere under it, comparing paths as written. */
export function isWithin(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

/**
 * Whether the folder `path` sits in really is inside `rootReal` (a realpath), once symlinks
 * are resolved. For a folder that doesn't exist yet, its nearest existing parent decides.
 */
export async function confined(rootReal: string, path: string): Promise<boolean> {
	let folder = dirname(path);
	for (;;) {
		try {
			return isWithin(rootReal, await realpath(folder));
		} catch {
			const parent = dirname(folder);
			/* v8 ignore next -- only on Windows, where a drive that's gone has no parent that resolves */
			if (parent === folder) return false;
			folder = parent;
		}
	}
}
