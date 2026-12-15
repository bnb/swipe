import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { testExifTool } from '../../test/exiftool.ts';
import { writeFixture, type FixtureExif } from '../../test/fixtures/generate.ts';
import {
	displaySize,
	ExifQueue,
	largestPreviewTag,
	readTags,
	toMeta,
	type ExifWork,
	type ReadTags
} from './exif.ts';

const exiftool = testExifTool();

afterAll(async () => {
	await exiftool.end();
});

describe('largestPreviewTag', () => {
	it('should pick the embedded JPEG with the most bytes', () => {
		// Arrange
		const tags: ReadTags = {
			ThumbnailImage: binary(9_000),
			PreviewImage: binary(800_000),
			JpgFromRaw: binary(4_000_000)
		};

		// Act
		const tag = largestPreviewTag(tags);

		// Assert
		expect(tag).toBe('JpgFromRaw');
	});

	it('should pick the bigger preview whatever its tag name', () => {
		// Arrange: some cameras keep a small JpgFromRaw and a full-size PreviewImage.
		const tags: ReadTags = { JpgFromRaw: binary(200_000), PreviewImage: binary(3_000_000) };

		// Act
		const tag = largestPreviewTag(tags);

		// Assert
		expect(tag).toBe('PreviewImage');
	});

	it('should find nothing in a file without embedded images', () => {
		// Act
		const tag = largestPreviewTag({ Make: 'Canon' });

		// Assert
		expect(tag).toBeUndefined();
	});
});

describe('displaySize', () => {
	it('should swap width and height for quarter-turn orientations', () => {
		// Assert
		expect(displaySize({ ImageWidth: 6000, ImageHeight: 4000, Orientation: 6 })).toEqual({
			width: 4000,
			height: 6000
		});
		expect(displaySize({ ImageWidth: 6000, ImageHeight: 4000, Orientation: 3 })).toEqual({
			width: 6000,
			height: 4000
		});
	});

	it("should prefer exiftool's composite size over a RAW's thumbnail width", () => {
		// Assert
		expect(displaySize({ ImageSize: '6048x4024', ImageWidth: 160, ImageHeight: 120 })).toEqual({
			width: 6048,
			height: 4024
		});
	});

	it('should know nothing without both dimensions', () => {
		// Assert
		expect(displaySize({ ImageWidth: 6000 })).toEqual({});
	});
});

describe('toMeta', () => {
	it('should not repeat the maker when the model already names it', () => {
		// Assert
		expect(toMeta({ Make: 'NIKON CORPORATION', Model: 'NIKON Z 6' }).camera).toBe('NIKON Z 6');
		expect(toMeta({ Make: 'Canon', Model: 'Canon EOS R5' }).camera).toBe('Canon EOS R5');
	});

	it('should put the maker in front of a bare model code', () => {
		// Assert
		expect(toMeta({ Make: 'SONY', Model: 'ILCE-7M4' }).camera).toBe('SONY ILCE-7M4');
		expect(toMeta({ Make: 'FUJIFILM', Model: 'X-T5' }).camera).toBe('FUJIFILM X-T5');
	});

	it('should fall back to the maker, then to nothing', () => {
		// Assert
		expect(toMeta({ Make: 'Leica ' }).camera).toBe('Leica');
		expect(toMeta({ Model: 'Q3' }).camera).toBe('Q3');
		expect(toMeta({}).camera).toBeUndefined();
	});

	it('should prefer the lens model over older lens tags', () => {
		// Assert
		expect(toMeta({ LensModel: 'RF24-70mm F2.8 L IS USM', Lens: 'RF24-70mm' }).lens).toBe(
			'RF24-70mm F2.8 L IS USM'
		);
		expect(toMeta({ LensID: 'AF-S Nikkor 35mm f/1.8G' }).lens).toBe('AF-S Nikkor 35mm f/1.8G');
	});

	it('should read focal length as millimetres and ignore junk', () => {
		// Assert
		expect(toMeta({ FocalLength: '23.0 mm' }).focalLength).toBe(23);
		expect(toMeta({ FocalLength: 'unknown' }).focalLength).toBeUndefined();
	});

	it('should give the capture time as ISO 8601, with its offset', () => {
		// Assert
		expect(toMeta({ DateTimeOriginal: '2026:12:04 08:50:13-05:00' }).capturedAt).toBe(
			'2026-12-04T08:50:13-05:00'
		);
	});

	it('should place a capture time without an offset in the zone its offset tag gives', () => {
		// Assert
		expect(
			toMeta({ DateTimeOriginal: '2026:12:04 08:50:13', OffsetTimeOriginal: '+09:00' }).capturedAt
		).toBe('2026-12-04T08:50:13+09:00');
	});

	it("should take a zone from another capture time, unless it's UTC", () => {
		// Arrange
		const at = '2026:12:04 08:50:13';

		// Assert
		expect(toMeta({ DateTimeOriginal: at, CreateDate: `${at}+09:00` }).capturedAt).toBe(
			'2026-12-04T08:50:13+09:00'
		);
		expect(toMeta({ DateTimeOriginal: at, CreateDate: `${at}+00:00` }).capturedAt).toBe(
			'2026-12-04T08:50:13'
		);
	});

	it('should keep a capture time that is not a date as it was written', () => {
		// Assert
		expect(toMeta({ DateTimeOriginal: '0000:00:00 00:00:00' }).capturedAt).toBe(
			'0000:00:00 00:00:00'
		);
	});
});

describe('readTags', () => {
	it('should place a capture time with no offset where its GPS position is, as read() does', async () => {
		// Arrange: taken in Tokyo, with no offset tag.
		const path = await photo({
			capturedAt: '2026:12:04 08:50:13',
			gps: { latitude: 35.68, longitude: 139.69 }
		});

		try {
			// Act
			const meta = toMeta(await readTags(exiftool, path, '-fast2'));

			// Assert
			expect(meta.capturedAt).toBe('2026-12-04T08:50:13+09:00');
		} finally {
			await rm(join(path, '..'), { recursive: true, force: true });
		}
	});
});

describe('ExifQueue', () => {
	it('should run what is nearest the cursor first', async () => {
		// Arrange
		const { queue, order, run, release } = oneAtATime();
		queue.focus(['b', 'c', 'a']);
		const done = [run('a'), run('c'), run('b')];

		// Act
		await release();
		await Promise.all(done);

		// Assert
		expect(order).toEqual(['b:picture', 'c:picture', 'a:picture']);
	});

	it('should read pictures before metadata', async () => {
		// Arrange
		const { queue, order, run, release } = oneAtATime();
		queue.focus(['a', 'b']);
		const done = [run('a', 'meta'), run('b', 'picture')];

		// Act
		await release();
		await Promise.all(done);

		// Assert
		expect(order).toEqual(['b:picture', 'a:meta']);
	});

	it('should run photos the cursor left behind in the order they were asked for', async () => {
		// Arrange
		const { queue, order, run, release } = oneAtATime();
		queue.focus(['elsewhere']);
		const done = [run('p'), run('q')];

		// Act
		await release();
		await Promise.all(done);

		// Assert
		expect(order).toEqual(['p:picture', 'q:picture']);
	});

	it('should pass on a failure and carry on with the next call', async () => {
		// Arrange
		const { queue, order, run, release } = oneAtATime();
		const failed = queue
			.run('bad', 'picture', () => Promise.reject(new Error('unreadable')))
			.then(
				() => 'ran',
				(error: Error) => error.message
			);
		const next = run('good');

		// Act
		await release();

		// Assert
		expect(await failed).toBe('unreadable');
		await next;
		expect(order).toEqual(['good:picture']);
	});

	it('should start exiftool ahead of the first photo', async () => {
		// Arrange
		const queue = new ExifQueue(exiftool);

		// Act
		const warmed = queue.warm();

		// Assert
		await expect(warmed).resolves.toBeUndefined();
	});
});

// Helpers

/** A small JPEG with `exif`, in a folder of its own. */
async function photo(exif: FixtureExif): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'swipe-exif-'));
	await writeFixture(dir, {
		files: [{ name: 'P.JPG', kind: 'jpeg', width: 60, height: 40, exif }]
	});
	return join(dir, 'P.JPG');
}

/** A binary tag as exiftool prints it. */
function binary(bytes: number): string {
	return `(Binary data ${bytes} bytes, use -b option to extract)`;
}

/** A queue with one slot, held by a first call until `release`, recording what runs after. */
function oneAtATime() {
	const queue = new ExifQueue(exiftool, 1);
	const order: string[] = [];
	const gate = Promise.withResolvers<void>();
	const first = queue.run('first', 'picture', () => gate.promise);
	const run = (id: string, work: ExifWork = 'picture') =>
		queue.run(id, work, async () => {
			order.push(`${id}:${work}`);
		});
	const release = async () => {
		gate.resolve();
		await first;
	};
	return { queue, order, run, release };
}
