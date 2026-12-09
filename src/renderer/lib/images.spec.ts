import { describe, expect, it } from 'vitest';
import type { Item, Prepared } from '../../shared/types.ts';
import type { Decode } from './decoders.ts';
import { fit } from './fit.ts';
import { ImageCache, primaryVariant, type ImageCacheOptions } from './images.ts';

interface FakeBitmap {
	url: string;
	width: number;
	height: number;
	closed: boolean;
	close(): void;
}

const box = { width: 400, height: 300 };
const bytesPerPicture = box.width * box.height * 4;
const settings = { ahead: 12, behind: 3, rawAhead: 0, rawBehind: 0 };

const items = (count: number, raw = false): Item[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `p${index}`,
		name: `P${index}`,
		jpeg: `P${index}.JPG`,
		...(raw ? { raw: `P${index}.ARW` } : {})
	}));

/** A decoder that hands back fake bitmaps at the size it was asked for, and keeps every one. */
function fakeDecoder(fail?: (url: string) => string | undefined) {
	const bitmaps: FakeBitmap[] = [];
	const decode: Decode = async ({ url, size, box: target }) => {
		await Promise.resolve();
		const error = fail?.(url);
		if (error) throw new Error(error);
		const { resizeWidth = target.width, resizeHeight = target.height } = fit(size ?? {}, target);
		const bitmap: FakeBitmap = {
			url,
			width: resizeWidth,
			height: resizeHeight,
			closed: false,
			close() {
				this.closed = true;
			}
		};
		bitmaps.push(bitmap);
		return bitmap as unknown as ImageBitmap;
	};
	return { decode, bitmaps };
}

function cache(overrides: Partial<ImageCacheOptions> = {}, prepared?: (id: string) => Prepared) {
	const decoder = fakeDecoder();
	const options: ImageCacheOptions = {
		api: {
			prepare: async (_folder, id) =>
				prepared?.(id) ?? {
					id,
					meta: {},
					jpeg: { url: `swipe://photo/${id}.jpg`, width: 4000, height: 3000 },
					raw: { url: `swipe://preview/${id}.jpg`, width: 1616, height: 1080 }
				}
		},
		folder: '/card',
		settings,
		onChange: () => undefined,
		box: () => box,
		concurrency: 4,
		decode: decoder.decode,
		maxBytes: 100 * bytesPerPicture,
		...overrides
	};
	return { images: new ImageCache(options), bitmaps: decoder.bitmaps };
}

/** Lets every pending prepare and decode finish. */
async function settle(): Promise<void> {
	for (let round = 0; round < 50; round++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const ready = (images: ImageCache) =>
	Object.entries(images.describe())
		.filter(([, state]) => state === 'ready')
		.map(([key]) => key);

describe('ImageCache', () => {
	it('should decode each picture scaled to fit the box', async () => {
		// Arrange
		const { images } = cache();

		// Act
		images.focus(items(1), 0, false);
		await settle();

		// Assert
		const slot = images.get('p0', 'jpeg');
		expect(slot?.state).toBe('ready');
		const bitmap = slot?.state === 'ready' ? slot.bitmap : undefined;
		expect([bitmap?.width, bitmap?.height]).toEqual([400, 300]);
	});

	it('should hold no more decoded bytes than its budget, nearest the cursor first', async () => {
		// Arrange
		const { images } = cache({ maxBytes: 5 * bytesPerPicture });
		const list = items(40);
		images.focus(list, 20, false);
		await settle();

		// Act
		images.focus(list, 20, false);
		await settle();

		// Assert
		expect(ready(images).toSorted()).toEqual(
			['p20', 'p21', 'p22', 'p23', 'p24'].map((id) => `${id}:jpeg`)
		);
	});

	it('should keep the picture at the cursor even when it alone is over budget', async () => {
		// Arrange
		const { images } = cache({ maxBytes: 1 });

		// Act
		images.focus(items(5), 2, false);
		await settle();

		// Assert
		expect(ready(images)).toEqual(['p2:jpeg']);
	});

	it('should count small RAW previews as small once their size is known', async () => {
		// Arrange
		const list: Item[] = Array.from({ length: 30 }, (_, index) => ({
			id: `p${index}`,
			name: `P${index}`,
			raw: `P${index}.ARW`
		}));
		const preview = { width: 200, height: 150 };
		const { images } = cache({ maxBytes: 8 * 200 * 150 * 4 }, (id) => ({
			id,
			meta: {},
			raw: { url: `swipe://preview/${id}.jpg`, ...preview }
		}));
		images.focus(list, 0, false);
		await settle();

		// Act
		images.focus(list, 0, false);
		await settle();

		// Assert
		expect(ready(images)).toHaveLength(8);
	});

	it('should release pictures that leave the window', async () => {
		// Arrange
		const { images, bitmaps } = cache();
		const list = items(40);
		images.focus(list, 0, false);
		await settle();

		// Act
		images.focus(list, 30, false);
		await settle();

		// Assert
		const p0 = bitmaps.find((bitmap) => bitmap.url.endsWith('/p0.jpg'));
		expect(p0?.closed).toBe(true);
		expect(images.get('p0', 'jpeg')).toBeUndefined();
		expect(images.get('p30', 'jpeg')?.state).toBe('ready');
	});

	it('should close a picture that finished after the window moved on', async () => {
		// Arrange
		const { images, bitmaps } = cache();
		const list = items(40);

		// Act
		images.focus(list, 0, false);
		images.focus(list, 30, false);
		await settle();

		// Assert
		const early = bitmaps.filter((bitmap) => bitmap.url.endsWith('/p0.jpg'));
		expect(early.every((bitmap) => bitmap.closed)).toBe(true);
		expect(images.get('p0', 'jpeg')).toBeUndefined();
	});

	it('should decode at most `concurrency` pictures at once', async () => {
		// Arrange
		let inflight = 0;
		let most = 0;
		const decoder = fakeDecoder();
		const { images } = cache({
			concurrency: 2,
			decode: async (request) => {
				most = Math.max(most, ++inflight);
				await new Promise((resolve) => setTimeout(resolve, 1));
				inflight--;
				return decoder.decode(request);
			}
		});

		// Act
		images.focus(items(20), 0, false);
		await settle();

		// Assert
		expect(most).toBe(2);
		expect(ready(images)).toHaveLength(13);
	});

	it('should put the RAW first while Space is held', async () => {
		// Arrange
		const order: string[] = [];
		const decoder = fakeDecoder();
		const { images } = cache({
			concurrency: 1,
			decode: (request) => {
				order.push(request.url);
				return decoder.decode(request);
			}
		});

		// Act
		images.focus(items(3, true), 0, true);
		await settle();

		// Assert
		expect(order[0]).toBe('swipe://preview/p0.jpg');
		expect(images.get('p0', 'raw')?.state).toBe('ready');
	});

	it('should mark a picture it cannot show, and why', async () => {
		// Arrange
		const decoder = fakeDecoder((url) => (url.includes('p1') ? 'Unreadable' : undefined));
		const { images } = cache({ decode: decoder.decode }, (id) =>
			id === 'p2'
				? { id, meta: {}, raw: null }
				: id === 'p3'
					? { id, meta: {}, error: 'Not a photo' }
					: { id, meta: {}, jpeg: { url: `swipe://photo/${id}.jpg` } }
		);
		const list = [...items(2), { id: 'p2', name: 'P2', raw: 'P2.ARW' }, ...items(4).slice(3)];
		list.push({ id: 'p4', name: 'P4' });

		// Act
		images.focus(list, 0, false);
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')?.state).toBe('ready');
		expect(images.get('p1', 'jpeg')).toEqual({ state: 'error', reason: 'Unreadable' });
		expect(images.get('p2', 'raw')).toEqual({ state: 'missing' });
		expect(images.get('p3', 'jpeg')).toEqual({ state: 'error', reason: 'Not a photo' });
		expect(images.get('p4', 'raw')).toEqual({ state: 'error', reason: 'Unreadable' });
	});

	it('should report a failed prepare as the picture error', async () => {
		// Arrange
		const { images } = cache({
			api: { prepare: () => Promise.reject(new Error('exiftool died')) }
		});

		// Act
		images.focus(items(1), 0, false);
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')).toEqual({ state: 'error', reason: 'Error: exiftool died' });
		expect(images.prepared('p0')?.error).toBe('Error: exiftool died');
	});

	it('should report a decoder that throws something other than an Error', async () => {
		// Arrange
		const { images } = cache({ decode: () => Promise.reject('gone') });

		// Act
		images.focus(items(1), 0, false);
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')).toEqual({ state: 'error', reason: 'gone' });
	});

	it('should forget photos whose files changed, so they load again', async () => {
		// Arrange
		const { images, bitmaps } = cache();
		const list = items(3, true);
		images.focus(list, 0, false);
		await settle();

		// Act
		images.forget([list[0], { ...list[1], raw: undefined }]);

		// Assert
		expect(images.prepared('p0')).toBeDefined();
		expect(images.prepared('p1')).toBeUndefined();
		expect(images.prepared('p2')).toBeUndefined();
		expect(images.get('p1', 'jpeg')).toBeUndefined();
		expect(bitmaps.find((bitmap) => bitmap.url.endsWith('/p1.jpg'))?.closed).toBe(true);
	});

	it('should let a picture still loading finish when its photo is forgotten', async () => {
		// Arrange
		const decoder = fakeDecoder();
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const { images } = cache({
			decode: async (request) => {
				await held;
				return decoder.decode(request);
			}
		});
		images.focus(items(1), 0, false);
		await settle();

		// Act
		images.forget([]);
		release();
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')?.state).toBe('ready');
	});

	it('should close everything and stop updating once disposed', async () => {
		// Arrange
		let changes = 0;
		const { images, bitmaps } = cache({ onChange: () => changes++ });
		images.focus(items(5), 0, false);
		await settle();
		const before = changes;

		// Act
		images.focus(items(8), 4, false);
		images.dispose();
		await settle();

		// Assert
		expect(changes).toBe(before);
		expect(bitmaps.every((bitmap) => bitmap.closed)).toBe(true);
		expect(images.describe()).toEqual({});
	});
});

describe('primaryVariant', () => {
	it('should show the JPEG when there is one, else the RAW', () => {
		expect(primaryVariant({ id: 'a', name: 'A', jpeg: 'A.JPG', raw: 'A.ARW' })).toBe('jpeg');
		expect(primaryVariant({ id: 'a', name: 'A', raw: 'A.ARW' })).toBe('raw');
	});
});

describe('fit', () => {
	it('should scale down to the box and never up', () => {
		expect(fit({ width: 7008, height: 4672 }, { width: 2880, height: 1920 })).toEqual({
			resizeWidth: 2880,
			resizeHeight: 1920,
			resizeQuality: 'high'
		});
		expect(fit({ width: 100, height: 50 }, box)).toMatchObject({ resizeWidth: 100 });
		expect(fit({}, box)).toEqual({});
	});
});
