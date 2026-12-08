import { prefetchPlan } from '../../shared/prefetch.ts';
import type {
	ImageSource,
	Item,
	PrefetchSettings,
	Prepared,
	SwipeApi
} from '../../shared/types.ts';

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

/** Decode size: the source scaled down to fit the screen, so each bitmap holds screen pixels only. */
function fit(source: ImageSource, box: { width: number; height: number }): ImageBitmapOptions {
	const { width, height } = source;
	if (!width || !height) return {};
	const scale = Math.min(1, box.width / width, box.height / height);
	return {
		resizeWidth: Math.max(1, Math.round(width * scale)),
		resizeHeight: Math.max(1, Math.round(height * scale)),
		resizeQuality: 'high'
	};
}

export interface ImageCacheOptions {
	api: Pick<SwipeApi, 'prepare'>;
	folder: string;
	settings: PrefetchSettings;
	/** Called whenever a slot changes, so the view can redraw. */
	onChange: () => void;
	/** Device pixels to scale pictures down to. */
	box: () => { width: number; height: number };
	/** Pictures fetched and decoded at once. */
	concurrency: number;
}

/**
 * Decoded pictures around the cursor. Each one is fetched, decoded off the main thread and
 * scaled to the screen before it's needed, so showing it is a single draw call. Pictures that
 * leave the window are released.
 */
export class ImageCache {
	#slots = new Map<string, Slot>();
	#prepared = new Map<string, Promise<Prepared>>();
	#resolved = new Map<string, Prepared>();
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

	/** Metadata for an item that's been prepared, without waiting. */
	prepared(id: string): Prepared | undefined {
		return this.#resolved.get(id);
	}

	/** Re-plans around `cursor` in `list`. `rawHere` forces the RAW at the cursor (Space held). */
	focus(list: Item[], cursor: number, rawHere: boolean): void {
		const wanted = new Map<string, { item: Item; variant: Variant }>();
		const want = (item: Item, variant: Variant) =>
			wanted.set(keyOf(item.id, variant), { item, variant });
		const here = list[cursor];
		// The forced RAW goes first: it's what's on screen while Space is down.
		if (rawHere && here?.raw) want(here, 'raw');
		for (const { index, raw } of prefetchPlan(cursor, list.length, this.options.settings)) {
			const item = list[index];
			void this.#prepare(item.id);
			want(item, primaryVariant(item));
			if (raw && item.raw) want(item, 'raw');
		}
		this.#wanted = [...wanted.values()];
		for (const [key, slot] of this.#slots) {
			if (wanted.has(key)) continue;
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
	 * Drops what was loaded for photos whose files changed or went away, given the folder's
	 * current listing, so they load again from their new files.
	 */
	forget(items: Item[]): void {
		const current = new Map(items.map((item) => [item.id, item]));
		for (const [id, prepared] of this.#resolved) {
			const item = current.get(id);
			const same =
				item &&
				Boolean(item.jpeg) === Boolean(prepared.jpeg) &&
				Boolean(item.raw) === (prepared.raw !== undefined);
			if (same) continue;
			this.#resolved.delete(id);
			this.#prepared.delete(id);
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

	#prepare(id: string): Promise<Prepared> {
		let prepared = this.#prepared.get(id);
		if (!prepared) {
			prepared = this.options.api
				.prepare(this.options.folder, id)
				.catch((error: unknown): Prepared => ({ id, meta: {}, error: String(error) }))
				.then((result) => {
					this.#resolved.set(id, result);
					return result;
				});
			this.#prepared.set(id, prepared);
		}
		return prepared;
	}

	#pump(): void {
		for (const [index, { item, variant }] of this.#wanted.entries()) {
			// The photo on screen never queues behind decodes for photos the cursor already passed.
			if (index > 0 && this.#inflight >= this.options.concurrency) return;
			const key = keyOf(item.id, variant);
			if (this.#slots.has(key)) continue;
			this.#slots.set(key, { state: 'loading' });
			this.#inflight++;
			void this.#fill(key, item.id, variant);
		}
	}

	/** Loads one picture into its slot, then starts the next one the window wants. */
	async #fill(key: string, id: string, variant: Variant): Promise<void> {
		const slot = await this.#load(id, variant);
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

	async #load(id: string, variant: Variant): Promise<Slot> {
		try {
			const prepared = await this.#prepare(id);
			const source = variant === 'jpeg' ? prepared.jpeg : prepared.raw;
			if (source === null) return { state: 'missing' };
			if (!source) return { state: 'error', reason: prepared.error ?? 'Unreadable' };
			const response = await fetch(source.url);
			if (!response.ok) return { state: 'error', reason: 'Unreadable' };
			const bitmap = await createImageBitmap(
				await response.blob(),
				fit(source, this.options.box())
			);
			return { state: 'ready', bitmap };
		} catch (error) {
			return { state: 'error', reason: error instanceof Error ? error.message : String(error) };
		}
	}
}
