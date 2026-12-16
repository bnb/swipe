import { elementAt } from './element-at.ts';
import type { Item, ItemChanges } from './types.ts';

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

/** The id of the item a file belongs to, if it's a photo, given its path relative to the folder. */
export function itemId(path: string): string | undefined {
	const { dir, name } = splitPath(path);
	const { base, ext } = split(name);
	return name.startsWith('.') || !kindOf(ext) ? undefined : join(dir, base).toLowerCase();
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/**
 * Natural order, with case breaking ties, so names that differ only in case still sort one way.
 * Code units break the last ties (one name in two Unicode normalisations), so no two names are
 * ever equal and every merge of sorted lists agrees with one sort.
 */
export const naturally = (a: string, b: string) =>
	byName.compare(a, b) || a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);

const byId = (a: Item, b: Item) => naturally(a.id, b.id);

/** A photo's chosen files: the first JPEG and the first RAW in name order. */
interface Files {
	jpeg: string | undefined;
	raw: string | undefined;
}

/**
 * Keeps the first file of each kind in name order, so the choice doesn't depend on readdir order.
 * Named fields, not `files[kind]`: a computed key makes the access a generic (megamorphic) one.
 */
function choose(files: Files, kind: 'jpeg' | 'raw', path: string): void {
	if (kind === 'jpeg') {
		if (files.jpeg === undefined || naturally(path, files.jpeg) < 0) files.jpeg = path;
	} else if (files.raw === undefined || naturally(path, files.raw) < 0) {
		files.raw = path;
	}
}

/**
 * An item, made whole at once with every field in one order, so every item has one shape and none
 * changes after. Adding fields as files were found gave a shape per mix and order of files (a RAW
 * listed before its JPEG, a sidecar or not), which made V8's reads of items megamorphic when
 * sorting, merging and planning moves. The JPEG names the photo, or the RAW if there's none.
 */
const newItem = (id: string, { jpeg, raw }: Files, sidecars: string[] | undefined): Item => ({
	id,
	name: split(splitPath((jpeg ?? raw)!).name).base,
	jpeg,
	raw,
	sidecars: sidecars?.toSorted(naturally)
});

/**
 * Groups a folder's files (paths relative to it, `/`-separated) into items: a JPEG and a RAW
 * with the same basename in the same folder, ignoring case, become one item. Other files whose
 * name starts with an item's basename and a dot (`DSC_0001.xmp`, `DSC_0001.THM`,
 * `DSC_0001.NEF.xmp`) are its sidecars. Dotfiles are skipped. Items come back in natural path
 * order, which is shooting order for every camera that numbers frames.
 */
export function pairFiles(paths: Iterable<string>): Item[] {
	const photos = new Map<string, Files>();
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
		const files = photos.get(id) ?? { jpeg: undefined, raw: undefined };
		choose(files, kind, path);
		photos.set(id, files);
	}
	const sidecars = new Map<string, string[]>();
	for (const { dir, name, path } of others) {
		// The longest basename wins: `DSC_1.NEF.xmp` belongs to DSC_1, not to a photo called DSC.
		for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1)) {
			const id = join(dir, name.slice(0, dot)).toLowerCase();
			if (!photos.has(id)) continue;
			sidecars.set(id, [...(sidecars.get(id) ?? []), path]);
			break;
		}
	}
	return [...photos].map(([id, files]) => newItem(id, files, sidecars.get(id))).toSorted(byId);
}

/**
 * Adds the items of one more folder (`pairFiles` of every file in it, so already sorted) to a
 * sorted list, as the folder is listed one subfolder at a time. A photo's files and sidecars all
 * sit in one folder, so its item is final when that folder is, and merging every folder's items
 * in any order gives what `pairFiles` gives for the whole listing.
 */
export const mergeItems = (list: readonly Item[], added: readonly Item[]): Item[] =>
	finish(merging(list, added));

/** Items a stepped list operation goes through between steps. */
const stepItems = 2000;

/** `mergeItems` a step at a time; see `applyingChanges`. */
function* merging(list: readonly Item[], added: readonly Item[]): Generator<void, Item[]> {
	const merged: Item[] = [];
	let from = 0;
	let stepAt = stepItems;
	for (const item of added) {
		let low = from;
		let high = list.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (byId(elementAt(list, middle), item) < 0) low = middle + 1;
			else high = middle;
		}
		for (; from < low; from++) merged.push(elementAt(list, from));
		merged.push(item);
		if (merged.length < stepAt) continue;
		stepAt = merged.length + stepItems;
		yield;
	}
	for (; from < list.length; from++) merged.push(elementAt(list, from));
	return merged;
}

/**
 * Takes in what changed and gives a sorted list the same items `pairFiles` gives for the files
 * as they are now. `added` must be in list order, as `Pairer.changes` gives it.
 */
export const applyChanges = (list: readonly Item[], changes: ItemChanges): Item[] =>
	finish(applyingChanges(list, changes));

/**
 * `applyChanges` a step at a time: it stops every couple of thousand items, so main can let
 * other work in while a list of 50,000 is rebuilt, and returns the list.
 */
export function* applyingChanges(
	list: readonly Item[],
	changes: ItemChanges
): Generator<void, Item[]> {
	const gone = new Set(changes.removed);
	const now = new Map(changes.changed.map((item) => [item.id, item]));
	const kept: Item[] = [];
	// An index, not `entries()`, which makes a pair for every item of every rebuild.
	for (let index = 0; index < list.length; index++) {
		const item = elementAt(list, index);
		if (!gone.has(item.id)) kept.push(now.get(item.id) ?? item);
		if (index % stepItems === stepItems - 1) yield;
	}
	return yield* merging(kept, changes.added);
}

/** Runs a stepped operation through in one go. */
function finish<T>(steps: Generator<void, T>): T {
	let step = steps.next();
	while (!step.done) step = steps.next();
	return step.value;
}

/**
 * Changes made one after another, as one: applying the result gives the list applying each in turn
 * does, in one pass over the list instead of one per change. `listed` says whether an id is in the
 * list the first change applies to.
 */
export function foldChanges(
	all: readonly ItemChanges[],
	listed: (id: string) => boolean
): ItemChanges {
	const latest = new Map<string, Item | null>();
	for (const { added, removed, changed } of all) {
		for (const id of removed) latest.set(id, null);
		for (const item of [...changed, ...added]) latest.set(item.id, item);
	}
	const folded: ItemChanges = { added: [], removed: [], changed: [] };
	for (const [id, item] of latest) {
		if (item === null) {
			if (listed(id)) folded.removed.push(id);
		} else if (listed(id)) folded.changed.push(item);
		else folded.added.push(item);
	}
	folded.added.sort(byId);
	return folded;
}

/**
 * `changes` in parts of at most `size` photos from each list, so a move of thousands is taken
 * in a part at a time. An id is in one list only, so applying the parts in turn gives what
 * applying them all at once does.
 */
export function* inParts(changes: ItemChanges, size: number): Generator<ItemChanges> {
	const { added, removed, changed } = changes;
	const longest = Math.max(added.length, removed.length, changed.length);
	for (let from = 0; from < longest; from += size) {
		yield {
			added: added.slice(from, from + size),
			removed: removed.slice(from, from + size),
			changed: changed.slice(from, from + size)
		};
	}
}

const sameItem = (a: Item, b: Item) =>
	a.name === b.name &&
	a.jpeg === b.jpeg &&
	a.raw === b.raw &&
	(a.sidecars ?? []).join('/') === (b.sidecars ?? []).join('/');

/**
 * `pairFiles` one file at a time: files come and go, and `changes` says which items that
 * touched, so a folder being watched never has to be paired whole again. Each change looks only
 * at the item its file belongs to and the sidecars that could belong to it.
 */
export class Pairer {
	/** Each item's JPEG and RAW files, by item id. */
	readonly #photos = new Map<string, Set<string>>();
	/** Files that aren't photos, by every id they could be a sidecar of. */
	readonly #byPrefix = new Map<string, Set<string>>();
	readonly #others = new Set<string>();
	/** Each item touched since the last `changes`, as it was before. */
	#before = new Map<string, Item | undefined>();

	add(paths: Iterable<string>): void {
		for (const path of paths) this.#update(path, true);
	}

	remove(paths: Iterable<string>): void {
		for (const path of paths) this.#update(path, false);
	}

	has(path: string): boolean {
		const id = itemId(path);
		return id === undefined ? this.#others.has(path) : this.#photos.get(id)?.has(path) === true;
	}

	/** Every file it holds, dotfiles left out. */
	*files(): Generator<string> {
		for (const files of this.#photos.values()) yield* files;
		yield* this.#others;
	}

	/** The items that came, went or changed since the last call; `added` in list order. */
	changes(): ItemChanges {
		const changes: ItemChanges = { added: [], removed: [], changed: [] };
		for (const [id, before] of this.#before) {
			const after = this.#item(id);
			if (!before && after) changes.added.push(after);
			else if (before && !after) changes.removed.push(id);
			else if (before && after && !sameItem(before, after)) changes.changed.push(after);
		}
		this.#before = new Map();
		changes.added.sort(byId);
		return changes;
	}

	#update(path: string, present: boolean): void {
		if (splitPath(path).name.startsWith('.')) return;
		const id = itemId(path);
		if (id !== undefined) {
			const files = this.#photos.get(id) ?? new Set<string>();
			if (files.has(path) === present) return;
			this.#touch(id);
			// A photo coming or going can move sidecars between it and the photos named like them.
			for (const other of this.#byPrefix.get(id) ?? [])
				for (const owner of this.#owners(other)) this.#touch(owner);
			if (present) this.#photos.set(id, files.add(path));
			else if (files.delete(path) && files.size === 0) this.#photos.delete(id);
			return;
		}
		if (this.#others.has(path) === present) return;
		const [owner] = this.#owners(path);
		if (owner !== undefined) this.#touch(owner);
		for (const prefix of prefixes(path)) {
			const others = this.#byPrefix.get(prefix) ?? new Set<string>();
			if (present) this.#byPrefix.set(prefix, others.add(path));
			else if (others.delete(path) && others.size === 0) this.#byPrefix.delete(prefix);
		}
		if (present) this.#others.add(path);
		else this.#others.delete(path);
	}

	#touch(id: string): void {
		if (!this.#before.has(id)) this.#before.set(id, this.#item(id));
	}

	/**
	 * The photos a file that isn't one could be a sidecar of, longest name first. The first is the
	 * one it belongs to.
	 */
	#owners(path: string): string[] {
		return prefixes(path).filter((id) => this.#photos.has(id));
	}

	#item(id: string): Item | undefined {
		const files = this.#photos.get(id);
		if (!files) return undefined;
		const chosen: Files = { jpeg: undefined, raw: undefined };
		for (const path of files)
			choose(chosen, rawExtensions.has(split(path).ext) ? 'raw' : 'jpeg', path);
		const sidecars = [...(this.#byPrefix.get(id) ?? [])].filter(
			(other) => this.#owners(other)[0] === id
		);
		return newItem(id, chosen, sidecars.length > 0 ? sidecars : undefined);
	}
}

/** The ids a file could be a sidecar of, longest first: `a.nef.xmp` gives `a.nef`, then `a`. */
function prefixes(path: string): string[] {
	const { dir, name } = splitPath(path);
	const ids: string[] = [];
	for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1))
		ids.push(join(dir, name.slice(0, dot)).toLowerCase());
	return ids;
}
