import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import { writeFixture } from '../../test/fixtures/generate.ts';
import { testExifTool } from '../../test/exiftool.ts';
import { PreviewCache } from './cache.ts';
import { ExifQueue } from './exif.ts';
import { Folder, type FolderDeps } from './folder.ts';
import { listItems } from './index/list.ts';

const exiftool = testExifTool();
let dir: string;
let photos: string;
let folder: Folder;
let deps: FolderDeps;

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
	deps = {
		exif: new ExifQueue(exiftool),
		cache: new PreviewCache(join(dir, 'cache'), 10_000_000),
		urlFor: (path) => `test://${path}`,
		previewUrlFor: (id) => `preview://${id}`
	};
	folder = new Folder(photos, items, deps);
});

afterAll(async () => {
	await exiftool.end();
	await chmod(join(photos, 'LOCKED.JPG'), 0o644);
	await rm(dir, { recursive: true, force: true });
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

describe('Folder.addItems', () => {
	it('should serve and prepare photos from a part listed after the folder opened', async () => {
		// Arrange
		const items = await listItems(photos);
		const later = new Folder(
			photos,
			items.filter((item) => item.id !== 'portrait'),
			folder.deps
		);

		// Act
		later.addItems(items.filter((item) => item.id === 'portrait'));

		// Assert
		expect(later.items).toEqual(items);
		expect(await later.serves(join(photos, 'PORTRAIT.JPG'))).toBe(true);
		expect((await later.prepare('portrait')).jpeg).toBeDefined();
	});
});

describe('Folder.applyChanges', () => {
	it('should take in a change to thousands of photos whole', async () => {
		// Arrange
		const name = (index: number) => `P${String(index).padStart(5, '0')}`;
		const items = Array.from({ length: 5000 }, (_, index) => ({
			id: name(index).toLowerCase(),
			name: name(index),
			jpeg: `${name(index)}.JPG`
		}));
		const own = new Folder(photos, items, deps);
		const moved = items.slice(0, 3000);

		// Act
		await own.applyChanges({
			added: moved.map((item) => ({ ...item, id: `hot/${item.id}`, jpeg: `hot/${item.jpeg}` })),
			removed: moved.map((item) => item.id),
			changed: []
		});

		// Assert
		expect(own.items.map((item) => item.id)).toEqual([
			...moved.map((item) => `hot/${item.id}`),
			...items.slice(3000).map((item) => item.id)
		]);
	});

	it('should forget what it prepared only for photos whose JPEG or RAW changed', async () => {
		// Arrange
		const items = await listItems(photos);
		const own = new Folder(photos, items, deps);
		const byId = new Map(items.map((item) => [item.id, item]));
		const first = await own.prepare('dsc_0001');
		const portrait = await own.prepare('portrait');

		// Act
		await own.applyChanges({
			added: [],
			removed: [],
			changed: [
				{ ...byId.get('dsc_0001')!, sidecars: ['DSC_0001.xmp'] },
				{ ...byId.get('portrait')!, raw: 'PORTRAIT.NEF' }
			]
		});

		// Assert
		expect(await own.prepare('dsc_0001')).toBe(first);
		expect(await own.prepare('portrait')).not.toBe(portrait);
	});

	it('should stop serving the files of a photo that went, and serve one that came', async () => {
		// Arrange
		const items = await listItems(photos);
		const own = new Folder(photos, items, deps);
		const [gone] = items;
		assert(gone);
		const came = { id: 'new', name: 'NEW', jpeg: 'NEW.JPG' };

		// Act
		await own.applyChanges({ added: [came], removed: [gone.id, 'never-listed'], changed: [] });

		// Assert
		expect(own.items.map((item) => item.id)).toContain('new');
		expect(own.items.map((item) => item.id)).not.toContain(gone.id);
		expect(await own.serves(join(photos, gone.jpeg ?? gone.raw ?? ''))).toBe(false);
		expect(await own.prepare(gone.id)).toEqual({ id: gone.id, error: 'Not in this folder' });
	});
});

describe('Folder.prepare', () => {
	it('should offer a JPEG at its size without exiftool', async () => {
		// Act
		const prepared = await folder.prepare('dsc_0001');

		// Assert
		expect(prepared).toEqual({
			id: 'dsc_0001',
			jpeg: { url: `test://${join(photos, 'DSC_0001.JPG')}`, width: 600, height: 400 }
		});
	});

	it('should report display size after orientation for a JPEG', async () => {
		// Act
		const { jpeg } = await folder.prepare('portrait');

		// Assert
		expect(jpeg).toMatchObject({ width: 400, height: 600 });
		expect(jpeg?.orientation).toBeUndefined();
	});

	it('should offer nothing to decode for a RAW-only photo', async () => {
		// Act
		const prepared = await folder.prepare('a7_0002');

		// Assert
		expect(prepared).toEqual({ id: 'a7_0002' });
	});

	it('should still offer a corrupt JPEG, leaving the decode to fail visibly', async () => {
		// Act
		const prepared = await folder.prepare('broken');

		// Assert
		expect(prepared.jpeg?.url).toContain('BROKEN.JPG');
		expect(prepared.jpeg?.width).toBeUndefined();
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

	it('should offer a JPEG whose name exiftool refuses, like one with a line break', async () => {
		// Act
		const prepared = await folder.prepare('line\nbreak');

		// Assert
		expect(prepared.jpeg).toMatchObject({ width: 300, height: 200 });
	});

	it('should answer for an id outside the folder without throwing', async () => {
		// Act
		const prepared = await folder.prepare('elsewhere');

		// Assert
		expect(prepared.error).toBe('Not in this folder');
	});
});

describe('Folder.rawPreview', () => {
	it("should extract the RAW's embedded preview to the cache", async () => {
		// Act
		const preview = await folder.rawPreview('dsc_0001');

		// Assert
		expect(preview).toEqual({ url: 'preview://dsc_0001', width: 600, height: 400 });
		const path = (await folder.previewFile('dsc_0001')) ?? '';
		expect(path.startsWith(join(dir, 'cache'))).toBe(true);
		expect(await sharp(await readFile(path)).metadata()).toMatchObject({ width: 600, height: 400 });
	});

	it("should pass on the RAW's orientation, so the window stands a portrait up", async () => {
		// Act
		const preview = await folder.rawPreview('a7_0002');

		// Assert
		expect(preview).toMatchObject({ width: 400, height: 600, orientation: 6 });
	});

	it('should size a preview the cache already held from the cached file', async () => {
		// Arrange: a second folder on the same cache finds the preview there.
		const again = new Folder(photos, await listItems(photos), folder.deps);
		await folder.rawPreview('a7_0002');

		// Act
		const preview = await again.rawPreview('a7_0002');

		// Assert
		expect(preview).toMatchObject({ width: 400, height: 600, orientation: 6 });
	});

	it('should mark a RAW without an embedded preview as having none', async () => {
		// Act
		const preview = await folder.rawPreview('nopreview');

		// Assert
		expect(preview).toBeNull();
	});

	it('should have no preview for a photo without a RAW', async () => {
		// Act
		const preview = await folder.rawPreview('portrait');

		// Assert
		expect(preview).toBeNull();
	});

	it('should fail with what exiftool said about a RAW it could not read', async () => {
		// Arrange
		const odd = join(dir, 'odd');
		await mkdir(odd, { recursive: true });
		await writeFile(join(odd, 'EMPTY.NEF'), '');
		const empty = new Folder(odd, await listItems(odd), folder.deps);

		// Act
		const preview = empty.rawPreview('empty');

		// Assert
		await expect(preview).rejects.toThrow(/empty/i);
	});

	it('should fail for a RAW exiftool refuses, like one with a line break in its name', async () => {
		// Arrange
		const odd = join(dir, 'odd');
		await writeFixture(odd, { files: [{ name: 'RAW\nBREAK.NEF', kind: 'raw' }] });
		const refused = new Folder(odd, await listItems(odd), folder.deps);

		// Act
		const preview = refused.rawPreview('raw\nbreak');

		// Assert
		await expect(preview).rejects.toThrow(/control character/);
	});

	it('should fail for a RAW whose file is gone', async () => {
		// Arrange
		const items = await listItems(photos);
		const gone = new Folder(
			photos,
			[...items, { id: 'lost', name: 'LOST', raw: 'LOST.NEF' }],
			folder.deps
		);

		// Act
		const preview = gone.rawPreview('lost');

		// Assert
		await expect(preview).rejects.toThrow(/ENOENT/);
	});

	it('should report a RAW whose preview could not be cached', async () => {
		// Arrange: the cache directory sits under a file, so nothing can be written there.
		const blocked = new Folder(photos, await listItems(photos), {
			...folder.deps,
			cache: new PreviewCache(join(photos, 'DSC_0001.JPG', 'cache'), 10_000_000)
		});

		// Act
		const preview = blocked.rawPreview('a7_0002');

		// Assert
		await expect(preview).rejects.toThrow(/ENOTDIR/);
	});
});

describe('Folder.previewFile', () => {
	it('should extract a preview again after the cache evicted it', async () => {
		// Arrange: a one-byte cache keeps only the newest preview.
		const small = new Folder(photos, await listItems(photos), {
			...folder.deps,
			cache: new PreviewCache(join(dir, 'small-cache'), 1)
		});
		await small.rawPreview('dsc_0001');
		await small.rawPreview('a7_0002');

		// Act
		const path = (await small.previewFile('dsc_0001')) ?? '';

		// Assert
		expect(await sharp(await readFile(path)).metadata()).toMatchObject({ width: 600, height: 400 });
	});

	it('should have no file for a RAW whose preview could not be made', async () => {
		// Arrange
		const odd = join(dir, 'unreadable');
		await mkdir(odd, { recursive: true });
		await writeFile(join(odd, 'EMPTY.NEF'), '');
		const empty = new Folder(odd, await listItems(odd), folder.deps);

		// Act
		const path = await empty.previewFile('empty');

		// Assert
		expect(path).toBeUndefined();
	});

	it('should have no file for a photo without a RAW', async () => {
		// Act
		const path = await folder.previewFile('portrait');

		// Assert
		expect(path).toBeUndefined();
	});
});

describe('Folder.meta', () => {
	it('should read the overlay metadata from the JPEG of a pair', async () => {
		// Act
		const meta = await folder.meta('dsc_0001');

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

	it('should read a RAW-only photo from its RAW', async () => {
		// Act
		const meta = await folder.meta('a7_0002');

		// Assert
		expect(meta.camera).toBe('SONY ILCE-7M4');
		expect(meta.jpegBytes).toBeUndefined();
	});

	it('should know only what it could read for a photo exiftool refuses', async () => {
		// Act
		const meta = await folder.meta('line\nbreak');

		// Assert
		expect(meta.camera).toBeUndefined();
		expect(meta.jpegBytes).toBeGreaterThan(0);
	});

	it('should know nothing of an id outside the folder', async () => {
		// Act
		const meta = await folder.meta('elsewhere');

		// Assert
		expect(meta).toEqual({});
	});
});
