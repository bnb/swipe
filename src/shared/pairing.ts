import type { Item } from './types.ts';

export const rawExtensions = new Set([
	'cr2',
	'cr3',
	'nef',
	'nrw',
	'arw',
	'raf',
	'orf',
	'rw2',
	'pef',
	'dng',
	'srw',
	'3fr',
	'iiq',
	'x3f'
]);

// Chromium can't decode HEIC, so HEIC files are left out rather than shown broken.
export const jpegExtensions = new Set(['jpg', 'jpeg']);

function split(name: string): { base: string; ext: string } {
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return { base: name, ext: '' };
	return { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
}

/** Splits a folder-relative path like `DCIM/100MSDCF/DSC_0001.JPG` into its folder and name. */
function splitPath(path: string): { dir: string; name: string } {
	const slash = path.lastIndexOf('/');
	return slash === -1
		? { dir: '', name: path }
		: { dir: path.slice(0, slash), name: path.slice(slash + 1) };
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

const kindOf = (ext: string) =>
	rawExtensions.has(ext)
		? ('raw' as const)
		: jpegExtensions.has(ext)
			? ('jpeg' as const)
			: undefined;

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** Natural order, with case breaking ties, so names that differ only in case still sort one way. */
const naturally = (a: string, b: string) => byName.compare(a, b) || a.localeCompare(b);

/**
 * Groups a folder's files (paths relative to it, `/`-separated) into items: a JPEG and a RAW
 * with the same basename in the same folder, ignoring case, become one item. Other files whose
 * name starts with an item's basename and a dot (`DSC_0001.xmp`, `DSC_0001.THM`,
 * `DSC_0001.NEF.xmp`) are its sidecars. Dotfiles are skipped. Items come back in natural path
 * order, which is shooting order for every camera that numbers frames.
 */
export function pairFiles(paths: Iterable<string>): Item[] {
	const items = new Map<string, Item>();
	const others: { dir: string; name: string; path: string }[] = [];
	for (const path of paths) {
		const { dir, name } = splitPath(path);
		if (name.startsWith('.')) continue;
		const { base, ext } = split(name);
		const kind = kindOf(ext);
		if (!kind) {
			others.push({ dir, name, path });
			continue;
		}
		const id = join(dir, base).toLowerCase();
		const item = items.get(id) ?? { id, name: base };
		// Keep the first file of each kind in name order, so the choice doesn't depend on readdir order.
		const current = item[kind];
		if (current === undefined || naturally(path, current) < 0) item[kind] = path;
		items.set(id, item);
	}
	for (const { dir, name, path } of others) {
		// The longest basename wins: `DSC_1.NEF.xmp` belongs to DSC_1, not to a photo called DSC.
		for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1)) {
			const item = items.get(join(dir, name.slice(0, dot)).toLowerCase());
			if (!item) continue;
			item.sidecars = [...(item.sidecars ?? []), path].toSorted(naturally);
			break;
		}
	}
	for (const item of items.values()) {
		item.name = split(splitPath(item.jpeg ?? item.raw ?? item.name).name).base;
	}
	return [...items.values()].toSorted((a, b) => naturally(a.id, b.id));
}
