import { constants, type Stats } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Tags } from 'exiftool-vendored';
import { imageSize } from 'image-size';
import { mergeItems } from '../shared/pairing.ts';
import type { ImageSource, Item, ItemMeta, Prepared } from '../shared/types.ts';
import { PreviewCache } from './cache.ts';
import { isWithin } from './confine.ts';
import { displaySize, largestPreviewTag, toMeta, type ExifQueue } from './exif.ts';

export interface FolderDeps {
	exif: ExifQueue;
	cache: PreviewCache;
	/** URL the renderer loads a local file from. */
	urlFor: (path: string) => string;
	/** URL the renderer loads an item's RAW preview from; it resolves through `previewFile`. */
	previewUrlFor: (id: string) => string;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One of a photo's files: readable and inside the folder, or why not. */
type Checked = { path: string; stats: Stats } | { path: string; error: string };

const readable = (file: Checked | undefined) => (file && 'stats' in file ? file : undefined);

/** Enough of a JPEG to find its size and orientation, which come before the picture. */
const headBytes = 256 * 1024;

async function head(path: string): Promise<Uint8Array> {
	const file = await open(path);
	try {
		const { buffer, bytesRead } = await file.read(new Uint8Array(headBytes), 0, headBytes, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}

/**
 * A JPEG's size as displayed. `turn` is its RAW's orientation, for an embedded preview: the
 * renderer turns the preview by it while drawing, unless the preview is turned itself, which the
 * decoder applies.
 */
function shown(bytes: Uint8Array, turn?: number): Omit<ImageSource, 'url'> {
	const { width, height, orientation } = imageSize(bytes);
	const turnedItself = orientation !== undefined && orientation !== 1;
	const extra = !turnedItself && turn !== undefined && turn !== 1;
	return {
		...displaySize({
			ImageWidth: width,
			ImageHeight: height,
			Orientation: turnedItself ? orientation : turn
		}),
		...(extra ? { orientation: turn } : {})
	};
}

/**
 * One open folder: gets each photo ready to show, once, however many times it's asked for. A
 * JPEG shows without exiftool; a RAW preview and metadata come from it only when asked for,
 * nearest the cursor first.
 */
export class Folder {
	#byId: Map<string, Item>;
	#served = new Set<string>();
	/** What was worked out for each photo, by what it is, until its files change. */
	readonly #known = new Map<string, Map<string, Promise<unknown>>>();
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

	/** Takes in photos from the next part of the folder as it's listed. */
	addItems(items: Item[]): void {
		this.items = mergeItems(this.items, items);
		for (const item of items) {
			this.#byId.set(item.id, item);
			for (const file of [item.jpeg, item.raw]) if (file) this.#served.add(join(this.path, file));
		}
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
			this.#known.delete(id);
			this.#previews.delete(id);
		}
		this.items = items;
		this.#byId = next;
		this.#served = this.#listed(items);
		return stale;
	}

	/** What the window needs to show a photo's JPEG. No exiftool: only its first bytes are read. */
	prepare(id: string): Promise<Prepared> {
		return this.#once(id, 'prepare', () => this.#prepare(id));
	}

	/** A photo's RAW preview, pulled out by exiftool into the cache; null when the RAW has none. */
	rawPreview(id: string): Promise<ImageSource | null> {
		return this.#once(id, 'preview', () => this.#rawPreview(id));
	}

	/** What the info overlay and stats show, read by exiftool after any picture it's asked for. */
	meta(id: string): Promise<ItemMeta> {
		return this.#once(id, 'meta', () => this.#meta(id));
	}

	/** Path of an item's cached RAW preview, or undefined when it has none. */
	async previewFile(id: string): Promise<string | undefined> {
		await this.rawPreview(id).catch(() => undefined);
		return this.#previews.get(id)?.();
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

	#once<T>(id: string, what: string, work: () => Promise<T>): Promise<T> {
		let known = this.#known.get(id);
		if (!known) this.#known.set(id, (known = new Map()));
		let result = known.get(what) as Promise<T> | undefined;
		if (!result) {
			result = work();
			known.set(what, result);
		}
		return result;
	}

	/** A photo's files, checked up front so the window never fetches one it can't have. */
	#files(id: string): Promise<{ jpeg?: Checked; raw?: Checked }> {
		return this.#once(id, 'files', async () => {
			const item = this.#byId.get(id);
			const check = async (file: string | undefined): Promise<Checked | undefined> => {
				if (!file) return undefined;
				const path = join(this.path, file);
				try {
					await access(path, constants.R_OK);
					if (!(await this.serves(path))) throw new Error('Links outside the folder');
					return { path, stats: await stat(path) };
				} catch (error) {
					return { path, error: reason(error) };
				}
			};
			const [jpeg, raw] = await Promise.all([check(item?.jpeg), check(item?.raw)]);
			return { jpeg, raw };
		});
	}

	/** Everything exiftool says about a RAW, shared by its preview and, without a JPEG, its metadata. */
	#rawTags(id: string, path: string): Promise<Tags> {
		return this.#once(id, 'raw-tags', () =>
			this.deps.exif.run(id, 'picture', (exiftool) => exiftool.read(path))
		);
	}

	async #prepare(id: string): Promise<Prepared> {
		if (!this.#byId.has(id)) return { id, error: 'Not in this folder' };
		const { jpeg } = await this.#files(id);
		if (!jpeg) return { id };
		if ('error' in jpeg) return { id, error: jpeg.error };
		// A JPEG whose size can't be read is still offered, so its decode fails visibly.
		const size = await head(jpeg.path)
			.then((bytes) => shown(bytes))
			.catch(() => ({}));
		return { id, jpeg: { url: this.deps.urlFor(jpeg.path), ...size } };
	}

	async #rawPreview(id: string): Promise<ImageSource | null> {
		const { raw } = await this.#files(id);
		if (!raw) return null;
		if ('error' in raw) throw new Error(raw.error);
		const tags = await this.#rawTags(id, raw.path);
		const tag = largestPreviewTag(tags);
		if (!tag) {
			// exiftool reports files it can't open in the result instead of failing.
			if (tags.errors?.length) throw new Error(tags.errors.join('; '));
			return null;
		}
		const { exif, cache, previewUrlFor } = this.deps;
		const extract = () =>
			cache.ensure(PreviewCache.key(raw.path, raw.stats.size, raw.stats.mtimeMs), (temp) =>
				exif.run(id, 'picture', (exiftool) => exiftool.extractBinaryTag(tag, raw.path, temp))
			);
		const file = await extract();
		this.#previews.set(id, extract);
		return { url: previewUrlFor(id), ...shown(await head(file), tags.Orientation) };
	}

	async #meta(id: string): Promise<ItemMeta> {
		const { jpeg, raw } = await this.#files(id);
		const [fromJpeg, fromRaw] = [readable(jpeg), readable(raw)];
		const tags = await (
			fromJpeg
				? this.deps.exif.run(id, 'meta', (exiftool) =>
						exiftool.read(fromJpeg.path, { readArgs: ['-fast2'] })
					)
				: fromRaw
					? this.#rawTags(id, fromRaw.path)
					: Promise.resolve<Tags>({})
		).catch((): Tags => ({}));
		return { ...toMeta(tags), jpegBytes: fromJpeg?.stats.size, rawBytes: fromRaw?.stats.size };
	}
}
