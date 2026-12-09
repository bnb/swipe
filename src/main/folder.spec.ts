import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFixture } from '../../test/fixtures/generate.ts';
import { testExifTool } from '../../test/exiftool.ts';
import { PreviewCache } from './cache.ts';
import { Folder, listFiles, listItems } from './folder.ts';

const exiftool = testExifTool();
let dir: string;
let photos: string;
let folder: Folder;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-folder-'));
	photos = join(dir, 'photos');
	await writeFixture(photos, {
		files: [
			{
				name: 'DSC_0001.JPG',
				kind: 'jpeg',
				width: 600,
				height: 400,
				exif: {
					make: 'NIKON CORPORATION',
					model: 'NIKON Z 6',
					lens: 'NIKKOR Z 50mm f/1.8 S',
					focalLength: 50,
					aperture: 1.8,
					shutter: '1/250',
					iso: 400,
					capturedAt: '2026:11:01 10:00:00'
				}
			},
			{ name: 'dsc_0001.nef', kind: 'raw', width: 600, height: 400 },
			{
				name: 'A7_0002.ARW',
				kind: 'raw',
				width: 600,
				height: 400,
				exif: { make: 'SONY', model: 'ILCE-7M4', orientation: 6 }
			},
			{ name: 'NOPREVIEW.DNG', kind: 'raw', preview: false },
			{ name: 'BROKEN.JPG', kind: 'corrupt' },
			{ name: 'PORTRAIT.JPG', kind: 'jpeg', width: 600, height: 400, exif: { orientation: 8 } },
			{ name: 'notes.txt', kind: 'text' },
			{ name: 'LOCKED.JPG', kind: 'unreadable' },
			{ name: 'GONE.JPG', kind: 'jpeg', width: 300, height: 200 },
			{ name: 'LINE\nBREAK.JPG', kind: 'jpeg', width: 300, height: 200 }
		]
	});
	const items = await listItems(photos);
	folder = new Folder(photos, items, {
		exiftool,
		cache: new PreviewCache(join(dir, 'cache'), 10_000_000),
		urlFor: (path) => `test://${path}`,
		previewUrlFor: (id) => `preview://${id}`
	});
});

afterAll(async () => {
	await exiftool.end();
	await chmod(join(photos, 'LOCKED.JPG'), 0o644);
	await rm(dir, { recursive: true, force: true });
});

describe('listItems', () => {
	it('should list photos and pairs, skipping everything else', async () => {
		// Act
		const items = await listItems(photos);

		// Assert
		expect(items.map((item) => [item.jpeg, item.raw])).toEqual([
			[undefined, 'A7_0002.ARW'],
			['BROKEN.JPG', undefined],
			['DSC_0001.JPG', 'dsc_0001.nef'],
			['GONE.JPG', undefined],
			['LINE\nBREAK.JPG', undefined],
			['LOCKED.JPG', undefined],
			[undefined, 'NOPREVIEW.DNG'],
			['PORTRAIT.JPG', undefined]
		]);
	});

	it('should fail for a folder that does not exist', async () => {
		// Assert
		await expect(listItems(join(dir, 'missing'))).rejects.toThrow(/ENOENT/);
	});
});

describe('listFiles', () => {
	it('should walk card subfolders, follow symlinks once and skip app libraries and hidden files', async () => {
		// Arrange
		const card = join(dir, 'card');
		await writeFixture(card, {
			files: [
				{ name: 'DCIM/100MSDCF/DSC_0001.JPG', kind: 'jpeg', width: 60, height: 40 },
				{ name: 'DCIM/100MSDCF/loop', kind: 'symlink', target: '../..' },
				{ name: 'DCIM/again', kind: 'symlink', target: '100MSDCF' },
				{ name: 'linked.JPG', kind: 'symlink', target: 'DCIM/100MSDCF/DSC_0001.JPG' },
				{ name: 'broken.JPG', kind: 'symlink', target: 'nowhere.JPG' },
				{ name: 'Lightroom Library.lrlibrary/originals/X.ARW', kind: 'text' },
				{ name: '.Trashes/old.JPG', kind: 'text' },
				{ name: 'DCIM/100MSDCF/._DSC_0001.JPG', kind: 'text' },
				{ name: '._odd/DSC_0002.JPG', kind: 'text' }
			]
		});

		// Act
		const files = await listFiles(card);

		// Assert
		expect(files.toSorted()).toEqual([
			'DCIM/100MSDCF/._DSC_0001.JPG',
			'DCIM/100MSDCF/DSC_0001.JPG',
			'linked.JPG'
		]);
	});

	it('should not enter a symlinked folder that leads outside the opened one', async () => {
		// Arrange: Pictures is linked into the card, and a folder inside the card is linked too.
		const outside = join(dir, 'pictures');
		const card = join(dir, 'linked-card');
		await writeFixture(outside, { files: [{ name: 'PRIVATE.JPG', kind: 'text' }] });
		await writeFixture(card, {
			files: [
				{ name: 'DSC_1.JPG', kind: 'text' },
				{ name: 'inner/DSC_2.JPG', kind: 'text' },
				{ name: 'pictures', kind: 'symlink', target: outside },
				{ name: 'shortcut', kind: 'symlink', target: 'inner' }
			]
		});

		// Act
		const files = await listFiles(card);

		// Assert
		expect(files.toSorted()).toEqual(['DSC_1.JPG', 'inner/DSC_2.JPG']);
	});

	it('should skip a subfolder it may not read', async () => {
		// Arrange
		const card = join(dir, 'locked-card');
		await writeFixture(card, {
			files: [
				{ name: 'A.JPG', kind: 'text' },
				{ name: 'private/B.JPG', kind: 'text' }
			]
		});
		await chmod(join(card, 'private'), 0o000);

		// Act
		const files = await listFiles(card);
		await chmod(join(card, 'private'), 0o755);

		// Assert
		expect(files).toEqual(['A.JPG']);
	});
});

describe('Folder.serves', () => {
	it('should serve exactly the photo files it listed', async () => {
		// Assert
		expect(await folder.serves(join(photos, 'DSC_0001.JPG'))).toBe(true);
		expect(await folder.serves(join(photos, 'dsc_0001.nef'))).toBe(true);
		expect(await folder.serves(join(photos, 'notes.txt'))).toBe(false);
		expect(await folder.serves(join(photos, '..', 'outside.JPG'))).toBe(false);
		expect(await folder.serves('/etc/hosts')).toBe(false);
	});
});

describe('Folder.setItems', () => {
	it('should forget what it prepared only for photos whose files changed', async () => {
		// Arrange
		const items = await listItems(photos);
		const first = await folder.prepare('dsc_0001');
		const portrait = await folder.prepare('portrait');

		// Act
		const stale = folder.setItems(
			items.map((item) => (item.id === 'portrait' ? { ...item, raw: 'PORTRAIT.NEF' } : item))
		);

		// Assert
		expect(stale).toEqual(['portrait']);
		expect(await folder.prepare('dsc_0001')).toBe(first);
		expect(await folder.prepare('portrait')).not.toBe(portrait);
		folder.setItems(items);
	});
});

describe('Folder.prepare', () => {
	it('should read the overlay metadata from the JPEG of a pair', async () => {
		// Act
		const { meta } = await folder.prepare('dsc_0001');

		// Assert
		expect(meta).toMatchObject({
			camera: 'NIKON Z 6',
			lens: 'NIKKOR Z 50mm f/1.8 S',
			focalLength: 50,
			aperture: 1.8,
			shutter: '1/250',
			iso: 400,
			width: 600,
			height: 400
		});
		expect(meta.capturedAt).toMatch(/^2026-11-01T10:00:00/);
		expect(meta.jpegBytes).toBeGreaterThan(0);
		expect(meta.rawBytes).toBeGreaterThan(0);
	});

	it("should extract the RAW's embedded preview to the cache", async () => {
		// Act
		const { raw } = await folder.prepare('dsc_0001');

		// Assert
		expect(raw?.url).toBe('preview://dsc_0001');
		const path = (await folder.preview('dsc_0001')) ?? '';
		expect(path.startsWith(join(dir, 'cache'))).toBe(true);
		expect(await sharp(await readFile(path)).metadata()).toMatchObject({ width: 600, height: 400 });
	});

	it('should give the preview the RAW orientation so portraits stand up', async () => {
		// Act
		const prepared = await folder.prepare('a7_0002');

		// Assert
		expect(prepared.raw).toMatchObject({ width: 400, height: 600 });
		expect(prepared.meta.camera).toBe('SONY ILCE-7M4');
	});

	it('should report display size after orientation for a JPEG', async () => {
		// Act
		const { jpeg } = await folder.prepare('portrait');

		// Assert
		expect(jpeg).toMatchObject({ width: 400, height: 600 });
	});

	it('should mark a RAW without an embedded preview as having none', async () => {
		// Act
		const prepared = await folder.prepare('nopreview');

		// Assert
		expect(prepared.raw).toBeNull();
	});

	it('should still offer a corrupt JPEG, leaving the decode to fail visibly', async () => {
		// Act
		const prepared = await folder.prepare('broken');

		// Assert
		expect(prepared.jpeg?.url).toContain('BROKEN.JPG');
		expect(prepared.meta.width).toBeUndefined();
	});

	it('should prepare each item once however often it is asked', async () => {
		// Act
		const [a, b] = await Promise.all([folder.prepare('dsc_0001'), folder.prepare('dsc_0001')]);

		// Assert
		expect(a).toBe(b);
	});

	it('should report a file it has no permission to read', async () => {
		// Act
		const prepared = await folder.prepare('locked');

		// Assert
		expect(prepared.jpeg).toBeUndefined();
		expect(prepared.error).toMatch(/EACCES/);
	});

	it('should report a file deleted after the folder was listed', async () => {
		// Arrange
		await rm(join(photos, 'GONE.JPG'));

		// Act
		const prepared = await folder.prepare('gone');

		// Assert
		expect(prepared.jpeg).toBeUndefined();
		expect(prepared.error).toMatch(/ENOENT/);
	});

	it('should report a name exiftool refuses, like one with a line break', async () => {
		// Act
		const prepared = await folder.prepare('line\nbreak');

		// Assert
		expect(prepared.jpeg).toBeDefined();
		expect(prepared.error).toBeDefined();
	});

	it('should extract a preview again after the cache evicted it', async () => {
		// Arrange: a one-byte cache keeps only the newest preview.
		const small = new Folder(photos, await listItems(photos), {
			exiftool,
			cache: new PreviewCache(join(dir, 'small-cache'), 1),
			urlFor: (path) => path,
			previewUrlFor: (id) => id
		});
		await small.prepare('dsc_0001');
		await small.prepare('a7_0002');

		// Act
		const path = (await small.preview('dsc_0001')) ?? '';

		// Assert
		expect(await sharp(await readFile(path)).metadata()).toMatchObject({ width: 600, height: 400 });
	});

	it('should have no preview for an item without a RAW', async () => {
		// Act
		const path = await folder.preview('portrait');

		// Assert
		expect(path).toBeUndefined();
	});

	it('should report a RAW whose preview could not be cached', async () => {
		// Arrange: the cache directory sits under a file, so nothing can be written there.
		const blocked = new Folder(photos, await listItems(photos), {
			exiftool,
			cache: new PreviewCache(join(photos, 'DSC_0001.JPG', 'cache'), 10_000_000),
			urlFor: (path) => path,
			previewUrlFor: (id) => id
		});

		// Act
		const prepared = await blocked.prepare('a7_0002');

		// Assert
		expect(prepared.raw).toBeNull();
		expect(prepared.error).toMatch(/ENOTDIR/);
	});

	it('should hand out the metadata it prepared', async () => {
		// Act
		const meta = await folder.meta('dsc_0001');

		// Assert
		expect(meta.camera).toBe('NIKON Z 6');
	});

	it('should answer for an id outside the folder without throwing', async () => {
		// Act
		const prepared = await folder.prepare('elsewhere');

		// Assert
		expect(prepared.error).toBe('Not in this folder');
	});
});
