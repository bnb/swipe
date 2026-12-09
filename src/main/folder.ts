import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExifTool, Tags } from 'exiftool-vendored';
import { pairFiles } from '../shared/pairing.ts';
import type { ImageSource, Item, ItemMeta, Prepared } from '../shared/types.ts';
import { PreviewCache } from './cache.ts';
import { isWithin } from './confine.ts';
import { displaySize, largestPreviewTag, toMeta } from './exif.ts';

export interface FolderDeps {
	exiftool: ExifTool;
	cache: PreviewCache;
	/** URL the renderer loads a local file from. */
	urlFor: (path: string) => string;
	/** URL the renderer loads an item's RAW preview from; it resolves through `Folder.preview`. */
	previewUrlFor: (id: string) => string;
}

/**
 * Folders that are an app's own database, never a shoot: opening Pictures must not wander into
 * a Lightroom or Photos library, let alone move anything inside one.
 */
export const packageExtensions =
	/\.(lrlibrary|lrdata|lrcat-data|photoslibrary|aplibrary|cosessiondb|app)$/i;

/**
 * Every file under `root`, as `/`-separated paths relative to it. Subfolders (a card's
 * DCIM/100MSDCF) are included; a folder reached twice, through a link loop or two links to one
 * place, is read once. Symlinked files are followed wherever they point, since moving one moves
 * only the link. A symlinked folder is entered only if it resolves inside `root`: anything
 * listed may be moved, and files elsewhere are never the open folder's to move. Hidden files
 * and folders are skipped, except AppleDouble files. Only the root failing to read is an error.
 */
export async function listFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	const seen = new Set<string>();
	const rootReal = await realpath(root);
	const visit = async (relative: string): Promise<void> => {
		const absolute = join(root, relative);
		const real = await realpath(absolute);
		if (seen.has(real)) return;
		seen.add(real);
		const entries = await readdir(absolute, { withFileTypes: true }).catch((error: unknown) => {
			if (!relative) throw error;
			return [];
		});
		for (const entry of entries) {
			// AppleDouble files (`._name`) are listed so a move takes them along; pairing skips them.
			const appleDouble = entry.name.startsWith('._');
			if (entry.name.startsWith('.') && !appleDouble) continue;
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			const target = entry.isSymbolicLink()
				? await stat(join(absolute, entry.name)).catch(() => undefined)
				: entry;
			if (target?.isFile()) files.push(child);
			else if (target?.isDirectory() && !appleDouble && !packageExtensions.test(entry.name)) {
				const outside =
					entry.isSymbolicLink() && !isWithin(rootReal, await realpath(join(absolute, entry.name)));
				if (!outside) await visit(child);
			}
		}
	};
	await visit('');
	return files;
}

/** Lists a folder's photos. Only names are read here; file contents wait for `prepare`. */
export async function listItems(path: string): Promise<Item[]> {
	return pairFiles(await listFiles(path));
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One open folder: gets items ready to show, once each, however many times they're asked for. */
export class Folder {
	#byId: Map<string, Item>;
	#served = new Set<string>();
	readonly #prepared = new Map<string, Promise<Prepared>>();
	/** Each RAW preview's cache lookup, which extracts it again if the cache evicted it since. */
	readonly #previews = new Map<string, () => Promise<string>>();

	readonly path: string;
	items: Item[];
	readonly deps: FolderDeps;

	constructor(path: string, items: Item[], deps: FolderDeps) {
		this.path = path;
		this.items = items;
		this.deps = deps;
		this.#byId = new Map(items.map((item) => [item.id, item]));
		this.#served = this.#listed(items);
	}

	#listed(items: Item[]): Set<string> {
		return new Set(
			items.flatMap((item) =>
				[item.jpeg, item.raw].flatMap((file) => (file ? [join(this.path, file)] : []))
			)
		);
	}

	/**
	 * Takes a fresh listing of the folder. Photos whose files are the same keep what was
	 * prepared for them; ones whose files changed are prepared again when asked. Returns the ids
	 * that changed or went away.
	 */
	setItems(items: Item[]): string[] {
		const next = new Map(items.map((item) => [item.id, item]));
		const stale = [...this.#byId].flatMap(([id, before]) => {
			const after = next.get(id);
			return after?.jpeg === before.jpeg && after?.raw === before.raw ? [] : [id];
		});
		for (const id of stale) {
			this.#prepared.delete(id);
			this.#previews.delete(id);
		}
		this.items = items;
		this.#byId = next;
		this.#served = this.#listed(items);
		return stale;
	}

	prepare(id: string): Promise<Prepared> {
		let prepared = this.#prepared.get(id);
		if (!prepared) {
			prepared = this.#prepare(id);
			this.#prepared.set(id, prepared);
		}
		return prepared;
	}

	async meta(id: string): Promise<ItemMeta> {
		return (await this.prepare(id)).meta;
	}

	/**
	 * Whether `path` is one of the listed photos' files and really sits in the folder, the only
	 * files it serves. A listed photo can be a symlink to anywhere; it moves as a link, but what
	 * it points at outside the folder is never shown. Resolved each time, since a link can change.
	 */
	async serves(path: string): Promise<boolean> {
		if (!this.#served.has(path)) return false;
		const real = await Promise.all([realpath(this.path), realpath(path)]).catch(() => undefined);
		return real !== undefined && isWithin(...real);
	}

	/** Path of an item's cached RAW preview, or undefined when it has none. */
	async preview(id: string): Promise<string | undefined> {
		await this.prepare(id);
		return this.#previews.get(id)?.();
	}

	async #prepare(id: string): Promise<Prepared> {
		const item = this.#byId.get(id);
		if (!item) return { id, meta: {}, error: 'Not in this folder' };
		const jpegPath = item.jpeg && join(this.path, item.jpeg);
		const rawPath = item.raw && join(this.path, item.raw);
		const errors: string[] = [];
		const [jpegStat, rawStat] = await Promise.all(
			[jpegPath, rawPath].map((path) =>
				path
					? // Checking up front keeps the renderer from fetching a file it can't have.
						access(path, constants.R_OK)
							.then(() => this.serves(path))
							.then((served) => {
								if (!served) throw new Error('Links outside the folder');
								return stat(path);
							})
							.catch((error: unknown) => {
								errors.push(reason(error));
							})
					: undefined
			)
		);
		const read = async (path: string): Promise<Tags> => {
			try {
				const tags = await this.deps.exiftool.read(path);
				// exiftool reports files it can't open in the result instead of failing.
				errors.push(...(tags.errors ?? []));
				return tags;
			} catch (error) {
				errors.push(reason(error));
				return {};
			}
		};
		const [jpegTags, rawTags] = await Promise.all([
			jpegPath && jpegStat ? read(jpegPath) : undefined,
			rawPath && rawStat ? read(rawPath) : undefined
		]);
		const meta: ItemMeta = {
			...toMeta(jpegTags ?? rawTags ?? {}),
			jpegBytes: jpegStat?.size,
			rawBytes: rawStat?.size
		};
		const prepared: Prepared = { id, meta };
		if (jpegPath && jpegStat) {
			prepared.jpeg = { url: this.deps.urlFor(jpegPath), ...displaySize(jpegTags ?? {}) };
		}
		if (rawPath && rawStat && rawTags) {
			prepared.raw = await this.#rawPreview(
				id,
				rawPath,
				rawStat.size,
				rawStat.mtimeMs,
				rawTags
			).catch((error: unknown) => {
				errors.push(reason(error));
				return null;
			});
		}
		if (errors.length > 0) prepared.error = errors.join('; ');
		return prepared;
	}

	async #rawPreview(
		id: string,
		path: string,
		bytes: number,
		mtimeMs: number,
		tags: Tags
	): Promise<ImageSource | null> {
		const tag = largestPreviewTag(tags);
		if (!tag) return null;
		const { exiftool, cache, previewUrlFor } = this.deps;
		const extract = () =>
			cache.ensure(PreviewCache.key(path, bytes, mtimeMs), async (temp) => {
				await exiftool.extractBinaryTag(tag, path, temp);
				// Embedded previews usually lack the RAW's orientation; copy it so portraits stand up.
				if (tags.Orientation !== undefined && tags.Orientation !== 1) {
					await exiftool.write(temp, { 'Orientation#': tags.Orientation }, ['-overwrite_original']);
				}
			});
		const cached = await extract();
		this.#previews.set(id, extract);
		return { url: previewUrlFor(id), ...displaySize(await exiftool.read(cached)) };
	}
}
