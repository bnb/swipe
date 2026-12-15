import { assert, describe, expect, it } from 'vitest';
import type { ImageSource, Item } from '../../shared/types.ts';
import type { Decode } from './decoders.ts';
import { fit, orient, quarterTurn } from './fit.ts';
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
	const decode: Decode = async ({ file, size, box: target }) => {
		const url = 'photo' in file ? file.photo : file.preview;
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

/** What main has for a photo: its JPEG, its RAW preview (null for none), or why neither. */
interface Pictures {
	jpeg?: ImageSource;
	raw?: ImageSource | null;
	error?: string;
}

function cache(overrides: Partial<ImageCacheOptions> = {}, pictures?: (id: string) => Pictures) {
	const decoder = fakeDecoder();
	const picturesOf = (id: string): Pictures =>
		pictures?.(id) ?? {
			jpeg: { file: { photo: `/card/${id}.jpg` }, width: 4000, height: 3000 },
			raw: { file: { preview: `/cache/${id}.jpg` }, width: 1616, height: 1080 }
		};
	const options: ImageCacheOptions = {
		api: {
			prepare: async (_folder, id) => {
				const { jpeg, error } = picturesOf(id);
				return { id, jpeg, error };
			},
			rawPreview: async (_folder, id) => {
				const { raw, error } = picturesOf(id);
				if (raw === undefined) throw new Error(error ?? 'Unreadable');
				return raw;
			},
			meta: async (_folder, id) => ({ camera: `camera of ${id}` }),
			focus: () => undefined
		},
		folder: '/card',
		settings,
		onChange: () => undefined,
		onMeta: () => undefined,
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
	it("should ask main again, once, for a RAW preview it couldn't read", async () => {
		// Arrange: p0's first preview is gone when read, as one the cache evicted would be; p1's
		// never reads.
		const asks = new Map<string, number>();
		const decoder = fakeDecoder((url) =>
			url.includes('p1') || url.endsWith('p0-1.jpg') ? 'Unreadable' : undefined
		);
		const { images } = cache({
			decode: decoder.decode,
			api: {
				prepare: async (_folder, id) => ({ id }),
				rawPreview: async (_folder, id) => {
					asks.set(id, (asks.get(id) ?? 0) + 1);
					return { file: { preview: `/cache/${id}-${asks.get(id)}.jpg` } };
				},
				meta: async () => ({}),
				focus: () => undefined
			}
		});

		// Act
		images.focus(
			[
				{ id: 'p0', name: 'P0', raw: 'P0.ARW' },
				{ id: 'p1', name: 'P1', raw: 'P1.ARW' }
			],
			0,
			false
		);
		await settle();

		// Assert
		expect(images.get('p0', 'raw')?.state).toBe('ready');
		expect(images.get('p1', 'raw')).toEqual({ state: 'error', reason: 'Unreadable' });
		expect(Object.fromEntries(asks)).toEqual({ p0: 2, p1: 2 });
	});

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
			raw: { file: { preview: `/cache/${id}.jpg` }, ...preview }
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
				order.push('preview' in request.file ? request.file.preview : request.file.photo);
				return decoder.decode(request);
			}
		});

		// Act
		images.focus(items(3, true), 0, true);
		await settle();

		// Assert
		expect(order[0]).toBe('/cache/p0.jpg');
		expect(images.get('p0', 'raw')?.state).toBe('ready');
	});

	it('should mark a picture it cannot show, and why', async () => {
		// Arrange
		const decoder = fakeDecoder((url) => (url.includes('p1') ? 'Unreadable' : undefined));
		const { images } = cache({ decode: decoder.decode }, (id) =>
			id === 'p2'
				? { raw: null }
				: id === 'p3'
					? { error: 'Not a photo' }
					: { jpeg: { file: { photo: `/card/${id}.jpg` } } }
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
		const { images } = cache();
		images.options.api.prepare = () => Promise.reject(new Error('main went away'));

		// Act
		images.focus(items(1), 0, false);
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')).toEqual({ state: 'error', reason: 'main went away' });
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

	it('should forget photos that went or whose files changed, so they load again', async () => {
		// Arrange
		const { images, bitmaps } = cache();
		const list = items(3, true);
		const [first, second] = list;
		assert(first && second);
		images.focus(list, 0, false);
		await settle();

		// Act
		images.forget({ removed: ['p2'], changed: [first, { ...second, raw: undefined }] });
		images.focus(list, 0, false);
		await settle();

		// Assert
		const decoded = (id: string) =>
			bitmaps.filter((bitmap) => bitmap.url.endsWith(`/card/${id}.jpg`));
		expect(decoded('p0')).toHaveLength(1);
		expect(decoded('p1')).toHaveLength(2);
		expect(decoded('p2')).toHaveLength(2);
		expect(decoded('p1')[0]?.closed).toBe(true);
		expect(images.get('p1', 'jpeg')?.state).toBe('ready');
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
		images.forget({ removed: ['p0'], changed: [] });
		release();
		await settle();

		// Assert
		expect(images.get('p0', 'jpeg')?.state).toBe('ready');
	});

	it('should read metadata across the window and say when each arrives', async () => {
		// Arrange
		let arrived = 0;
		const { images } = cache({ onMeta: () => arrived++ });

		// Act
		images.focus(items(3), 0, false);
		await settle();

		// Assert
		expect(images.meta('p2')).toEqual({ camera: 'camera of p2' });
		expect(arrived).toBe(3);
	});

	it('should know no metadata for a photo main could not read', async () => {
		// Arrange
		const { images } = cache();
		images.options.api.meta = () => Promise.reject(new Error('main went away'));

		// Act
		images.focus(items(1), 0, false);
		await settle();

		// Assert
		expect(images.meta('p0')).toBeUndefined();
	});

	it('should tell main which photos come first, in the order the window wants them', () => {
		// Arrange
		const told: string[][] = [];
		const { images } = cache({ settings: { ahead: 2, behind: 1, rawAhead: 0, rawBehind: 0 } });
		images.options.api.focus = (_folder, ids) => told.push(ids);

		// Act
		images.focus(items(6), 2, false);

		// Assert
		expect(told).toEqual([['p2', 'p3', 'p4', 'p1']]);
	});

	it("should pass a RAW preview's orientation on to the decoder", async () => {
		// Arrange
		const asked: (number | undefined)[] = [];
		const decoder = fakeDecoder();
		const { images } = cache(
			{
				decode: (request) => {
					asked.push(request.orientation);
					return decoder.decode(request);
				}
			},
			(id) => ({ raw: { file: { preview: `/cache/${id}.jpg` }, orientation: 6 } })
		);

		// Act
		images.focus([{ id: 'p0', name: 'P0', raw: 'P0.ARW' }], 0, false);
		await settle();

		// Assert
		expect(asked).toEqual([6]);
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

describe('orient', () => {
	it('should turn a picture stored on its side so its top left lands top right', () => {
		// Act
		const transform = orient(6, 400, 600);

		// Assert: the stored top left (0, 0) and top right (600, 0).
		expect(apply(transform, [0, 0])).toEqual([400, 0]);
		expect(apply(transform, [600, 0])).toEqual([400, 600]);
	});

	it.each([1, 2, 3, 4, 5, 6, 7, 8, undefined])(
		'should map orientation %s onto exactly the canvas',
		(orientation) => {
			// Arrange
			const [width, height] = [400, 600];
			const stored: [number, number] = quarterTurn(orientation) ? [height, width] : [width, height];

			// Act
			const transform = orient(orientation, width, height);
			const points: [number, number][] = [
				[0, 0],
				[stored[0], 0],
				[0, stored[1]],
				[stored[0], stored[1]]
			];
			const corners = points.map((point) => apply(transform, point).join(','));

			// Assert
			expect(corners.toSorted()).toEqual(['0,0', '0,600', '400,0', '400,600']);
		}
	);
});

/** Where a canvas transform puts a point. */
function apply(
	[a, b, c, d, e, f]: ReturnType<typeof orient>,
	[x, y]: [number, number]
): [number, number] {
	return [a * x + c * y + e, b * x + d * y + f];
}
