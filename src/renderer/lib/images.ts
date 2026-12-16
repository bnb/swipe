import { elementAt } from '../../shared/element-at.ts';
import { prefetchPlan } from '../../shared/prefetch.ts';
import type {
	ImageSource,
	Item,
	ItemChanges,
	ItemMeta,
	PrefetchSettings,
	Prepared,
	SwipeApi
} from '../../shared/types.ts';
import type { Decode } from './decoders.ts';
import { fit, type Size } from './fit.ts';

export type Variant = 'jpeg' | 'raw';

export type Slot =
	| { state: 'loading' }
	| { state: 'ready'; bitmap: ImageBitmap }
	| { state: 'error'; reason: string }
	/** The RAW carries no embedded preview to show. */
	| { state: 'missing' };

/** The picture that stands for an item when nothing asks for the RAW: the JPEG if there is one. */
export const primaryVariant = (item: Item): Variant => (item.jpeg ? 'jpeg' : 'raw');

const keyOf = (id: string, variant: Variant) => `${id}:${variant}`;

/** Bytes a picture takes once decoded for `box`; the whole box when its size isn't known yet. */
function decodedBytes(source: ImageSource | null | undefined, box: Size): number {
	const { resizeWidth = box.width, resizeHeight = box.height } = source ? fit(source, box) : {};
	return resizeWidth * resizeHeight * 4;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface ImageCacheOptions {
	api: Pick<SwipeApi, 'prepare' | 'rawPreview' | 'meta' | 'focus'>;
	folder: string;
	settings: PrefetchSettings;
	/** Called whenever a slot changes, so the view can redraw. */
	onChange: () => void;
	/** Called when a photo's metadata arrives. */
	/** Called with a photo's id once its metadata is read. */
	onMeta: (id: string) => void;
	/** Device pixels to scale pictures down to. */
	box: () => Size;
	/** Pictures fetched and decoded at once. */
	concurrency: number;
	/** Fetches, decodes and scales one picture, off the main thread. */
	decode: Decode;
	/**
	 * Decoded bytes the window may hold. Pictures closest to the cursor come first, and the one
	 * at the cursor is always kept.
	 */
	maxBytes: number;
}

/** What was asked of main for one photo, kept until its files change. */
interface Asked {
	item: Item;
	prepared?: Promise<Prepared>;
	preview?: Promise<ImageSource | null>;
	meta?: ItemMeta;
	/**
	 * Each picture's source once known, for the byte budget. A map, since `sources[variant]`, a
	 * computed key, makes V8's access generic (megamorphic) on the path every key press takes.
	 */
	sources: Map<Variant, ImageSource | null>;
}

/**
 * Decoded pictures around the cursor. Each one is fetched, decoded and scaled to the screen in a
 * worker before it's needed, so showing it is a single draw call. Pictures that leave the window
 * are released. Metadata is asked for across the window too, after the pictures.
 */
export class ImageCache {
	#slots = new Map<string, Slot>();
	#asked = new Map<string, Asked>();
	/**
	 * The last size seen of each variant. A card's photos are mostly one size, so it stands in
	 * for pictures not asked for yet when the window's bytes are counted.
	 */
	#typical = new Map<Variant, ImageSource | null>();
	#wanted: { item: Item; variant: Variant }[] = [];
	#inflight = 0;
	#disposed = false;

	readonly options: ImageCacheOptions;

	constructor(options: ImageCacheOptions) {
		this.options = options;
	}

	get(id: string, variant: Variant): Slot | undefined {
		return this.#slots.get(keyOf(id, variant));
	}

	/** A photo's metadata, once it has been read. */
	meta(id: string): ItemMeta | undefined {
		return this.#asked.get(id)?.meta;
	}

	/** Re-plans around `cursor` in `list`. `rawHere` forces the RAW at the cursor (Space held). */
	focus(list: Item[], cursor: number, rawHere: boolean): void {
		const wanted = new Map<string, { item: Item; variant: Variant }>();
		const want = (item: Item, variant: Variant) =>
			wanted.set(keyOf(item.id, variant), { item, variant });
		const here = list[cursor];
		// The forced RAW goes first: it's what's on screen while Space is down.
		if (rawHere && here?.raw) want(here, 'raw');
		const plan = prefetchPlan(cursor, list.length, this.options.settings);
		const { api, folder } = this.options;
		api.focus(
			folder,
			plan.map(({ index }) => elementAt(list, index).id)
		);
		for (const { index, raw } of plan) {
			const item = elementAt(list, index);
			this.#ask(item);
			want(item, primaryVariant(item));
			if (raw && item.raw) want(item, 'raw');
		}
		const box = this.options.box();
		let bytes = 0;
		this.#wanted = [...wanted.values()].filter(({ item, variant }, index) => {
			const source = this.#asked.get(item.id)?.sources.get(variant) ?? this.#typical.get(variant);
			bytes += decodedBytes(source, box);
			return index === 0 || bytes <= this.options.maxBytes;
		});
		// Every wanted picture is asked of main now, so exiftool works on RAW previews ahead of
		// the decodes; a failure shows when the picture loads.
		for (const { item, variant } of this.#wanted) {
			void this.#source(item, variant).catch(() => undefined);
		}
		const kept = new Set(this.#wanted.map(({ item, variant }) => keyOf(item.id, variant)));
		for (const [key, slot] of this.#slots) {
			if (kept.has(key)) continue;
			if (slot.state === 'ready') slot.bitmap.close();
			if (slot.state !== 'loading') this.#slots.delete(key);
		}
		this.#pump();
	}

	/** Snapshot for the harness: which pictures are in which state. */
	describe(): Record<string, Slot['state']> {
		return Object.fromEntries([...this.#slots].map(([key, slot]) => [key, slot.state]));
	}

	/**
	 * Drops what was loaded for photos that went away or whose JPEG or RAW changed, so they load
	 * again from their new files.
	 */
	forget({ removed, changed }: Pick<ItemChanges, 'removed' | 'changed'>): void {
		const after = new Map(changed.map((item) => [item.id, item]));
		for (const id of [...removed, ...after.keys()]) {
			const item = this.#asked.get(id)?.item;
			const now = after.get(id);
			if (!item || (now?.jpeg === item.jpeg && now?.raw === item.raw)) continue;
			this.#asked.delete(id);
			for (const variant of ['jpeg', 'raw'] as const) {
				const slot = this.#slots.get(keyOf(id, variant));
				if (slot?.state === 'ready') slot.bitmap.close();
				if (slot?.state !== 'loading') this.#slots.delete(keyOf(id, variant));
			}
		}
	}

	dispose(): void {
		this.#disposed = true;
		for (const slot of this.#slots.values()) if (slot.state === 'ready') slot.bitmap.close();
		this.#slots.clear();
	}

	/** Starts preparing a photo and reading its metadata, once each. */
	#ask(item: Item): Asked {
		let asked = this.#asked.get(item.id);
		if (asked) return asked;
		// Every field from the start, so each photo's record keeps one shape as its answers arrive.
		asked = {
			item,
			prepared: undefined,
			preview: undefined,
			meta: undefined,
			sources: new Map()
		};
		this.#asked.set(item.id, asked);
		void this.#readMeta(asked);
		return asked;
	}

	async #readMeta(asked: Asked): Promise<void> {
		const { api, folder } = this.options;
		asked.meta = await api.meta(folder, asked.item.id).catch(() => undefined);
		if (asked.meta && !this.#disposed) this.options.onMeta(asked.item.id);
	}

	/** The picture to decode for a variant, from main; null when the RAW has no preview. */
	async #source(item: Item, variant: Variant): Promise<ImageSource | null> {
		const asked = this.#ask(item);
		const { api, folder } = this.options;
		let source: ImageSource | null;
		if (variant === 'raw') {
			asked.preview ??= api.rawPreview(folder, item.id);
			source = await asked.preview;
		} else {
			asked.prepared ??= api.prepare(folder, item.id);
			const prepared = await asked.prepared;
			if (!prepared.jpeg) throw new Error(prepared.error ?? 'Unreadable');
			source = prepared.jpeg;
		}
		asked.sources.set(variant, source);
		if (source) this.#typical.set(variant, source);
		return source;
	}

	#pump(): void {
		for (const [index, { item, variant }] of this.#wanted.entries()) {
			// The photo on screen never queues behind decodes for photos the cursor already passed.
			if (index > 0 && this.#inflight >= this.options.concurrency) return;
			const key = keyOf(item.id, variant);
			if (this.#slots.has(key)) continue;
			this.#slots.set(key, { state: 'loading' });
			this.#inflight++;
			void this.#fill(key, item, variant);
		}
	}

	/** Loads one picture into its slot, then starts the next one the window wants. */
	async #fill(key: string, item: Item, variant: Variant): Promise<void> {
		const slot = await this.#load(item, variant);
		this.#inflight--;
		const keep =
			!this.#disposed && this.#wanted.some((want) => keyOf(want.item.id, want.variant) === key);
		if (!keep && slot.state === 'ready') slot.bitmap.close();
		if (this.#disposed) return;
		if (keep) this.#slots.set(key, slot);
		else this.#slots.delete(key);
		this.options.onChange();
		this.#pump();
	}

	async #load(item: Item, variant: Variant, again = false): Promise<Slot> {
		try {
			const source = await this.#source(item, variant);
			if (source === null) return { state: 'missing' };
			const { file, width, height, orientation } = source;
			const bitmap = await this.options.decode({
				file,
				size: { width, height },
				orientation,
				box: this.options.box()
			});
			return { state: 'ready', bitmap };
		} catch (error) {
			// The preview cache may have evicted a RAW preview since it was asked for; asking main again
			// extracts it again.
			const asked = this.#asked.get(item.id);
			if (variant === 'raw' && !again && asked) {
				// Cleared, not deleted: a deleted field would give the record a new, slower shape.
				asked.preview = undefined;
				return this.#load(item, variant, true);
			}
			return { state: 'error', reason: reasonOf(error) };
		}
	}
}
