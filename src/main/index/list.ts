// Listing a folder: names only, one subfolder at a time. The index process runs this so a card's
// files never hold up the main process; nothing here reads a photo.
import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { itemId, naturally, pairFiles } from '../../shared/pairing.ts';
import type { Item } from '../../shared/types.ts';
import { isWithin } from '../confine.ts';

/**
 * Folders that are an app's own database, never a shoot: opening Pictures must not wander into
 * a Lightroom or Photos library, let alone move anything inside one.
 */
export const packageExtensions =
	/\.(lrlibrary|lrdata|lrcat-data|photoslibrary|aplibrary|cosessiondb|app)$/i;

interface Listing {
	real: string;
	files: string[];
	/** The files that are symlinks. */
	links: string[];
	/** Subfolders to enter, in natural order. */
	folders: string[];
	/** How many subfolders sort before this folder's first photo, which goes out after them. */
	ownAt: number;
}

/** One folder's files and subfolders, as paths relative to `root`. Never fails below the root. */
async function readFolder(root: string, rootReal: string, relative: string): Promise<Listing> {
	const absolute = join(root, relative);
	const [real, entries] = await Promise.all([
		realpath(absolute),
		readdir(absolute, { withFileTypes: true })
	]).catch((error: unknown) => {
		if (!relative) throw error;
		return ['', []] as const;
	});
	const files: string[] = [];
	const links: string[] = [];
	const folders: string[] = [];
	await Promise.all(
		entries.map(async (entry) => {
			// AppleDouble files (`._name`) are listed so a move takes them along; pairing skips them.
			const appleDouble = entry.name.startsWith('._');
			if (entry.name.startsWith('.') && !appleDouble) return;
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			const target = entry.isSymbolicLink()
				? await stat(join(absolute, entry.name)).catch(() => undefined)
				: entry;
			if (target?.isFile()) {
				files.push(child);
				if (entry.isSymbolicLink()) links.push(child);
			} else if (target?.isDirectory() && !appleDouble && !packageExtensions.test(entry.name)) {
				const outside =
					entry.isSymbolicLink() && !isWithin(rootReal, await realpath(join(absolute, entry.name)));
				if (!outside) folders.push(child);
			}
		})
	);
	const sorted = folders.toSorted(naturally);
	// Only the first photo matters here, so one pass finds it, without sorting them all.
	let first: string | undefined;
	for (const file of files) {
		const id = itemId(file);
		if (id !== undefined && (first === undefined || naturally(id, first) < 0)) first = id;
	}
	// Ids are paths, so a subfolder's photos all sort as `folder/...`.
	const ownAt =
		first === undefined
			? sorted.length
			: sorted.filter((folder) => naturally(`${folder.toLowerCase()}/`, first) < 0).length;
	return { real, files, links, folders: sorted, ownAt };
}

/**
 * Every file under `root`, one folder at a time, as `/`-separated paths relative to it.
 * Subfolders (a card's DCIM/100MSDCF) are entered in natural order, each read as soon as its
 * parent is, so a card's folders are read in parallel while the first one is handed out. A
 * folder reached twice, through a link loop or two links to one place, is read once. Symlinked
 * files are followed wherever they point, since moving one moves only the link. A symlinked
 * folder is entered only if it resolves inside `root`: anything listed may be moved, and files
 * elsewhere are never the open folder's to move. Hidden files and folders are skipped, except
 * AppleDouble files. Only the root failing to read is an error. The symlinked files listed are
 * added to `links`, from each folder's entries, with no stat of their own.
 */
export async function* walk(root: string, links?: string[]): AsyncGenerator<string[]> {
	const rootReal = await realpath(root);
	const seen = new Set<string>();
	// A stack, so it pops in order: folders still to read, and files ready to hand out.
	const pending: (Promise<Listing> | string[])[] = [readFolder(root, rootReal, '')];
	for (let next = pending.pop(); next; next = pending.pop()) {
		if (Array.isArray(next)) {
			yield next;
			continue;
		}
		const { real, files, folders, ownAt, links: found } = await next;
		if (seen.has(real)) continue;
		seen.add(real);
		links?.push(...found);
		// Every subfolder is read now, and handed out in order. This folder's own files go
		// between them where its first photo sorts, so the first part holds the first photo.
		const reads = folders.map((folder) => readFolder(root, rootReal, folder));
		pending.push(...reads.slice(ownAt).toReversed());
		if (files.length > 0) pending.push(files);
		pending.push(...reads.slice(0, ownAt).toReversed());
	}
}

/** Every file under `root`; see `walk`. */
export async function listFiles(root: string, links?: string[]): Promise<string[]> {
	const files: string[] = [];
	for await (const part of walk(root, links)) files.push(...part);
	return files;
}

/**
 * A folder's photos, one subfolder's worth at a time, first folder first. Only names are read;
 * file contents wait for `prepare`. `mergeItems` puts the batches together.
 */
export async function* indexFolder(root: string): AsyncGenerator<Item[]> {
	for await (const files of walk(root)) {
		const items = pairFiles(files);
		if (items.length > 0) yield items;
	}
}

/** Lists a folder's photos all at once. */
export async function listItems(path: string): Promise<Item[]> {
	return pairFiles(await listFiles(path));
}
