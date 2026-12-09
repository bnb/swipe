import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testExifTool } from '../../test/exiftool.ts';
import { writeFixture } from '../../test/fixtures/generate.ts';
import { PreviewCache } from './cache.ts';
import { ExifQueue } from './exif.ts';
import { Folder } from './folder.ts';
import { listItems } from './index/list.ts';
import { servedPath } from './serve.ts';

const exiftool = testExifTool();
let base: string;
let photos: string;
let cacheDir: string;
let folder: Folder;

beforeAll(async () => {
	base = await mkdtemp(join(tmpdir(), 'swipe-serve-'));
	photos = join(base, 'photos');
	cacheDir = join(base, 'previews');
	await writeFixture(photos, {
		files: [
			{ name: 'DSC_1.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'DSC_1.NEF', kind: 'raw', width: 60, height: 40 },
			{ name: 'notes.txt', kind: 'text' },
			{ name: 'LINK_IN.JPG', kind: 'symlink', target: 'DSC_1.JPG' },
			{ name: 'LINK_OUT.JPG', kind: 'symlink', target: '../secret.JPG' },
			{ name: 'GONE.JPG', kind: 'symlink', target: '../gone.JPG' }
		]
	});
	await writeFixture(base, {
		files: [
			{ name: 'secret.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'gone.JPG', kind: 'jpeg', width: 60, height: 40 }
		]
	});
	folder = new Folder(photos, await listItems(photos), {
		exif: new ExifQueue(exiftool),
		cache: new PreviewCache(cacheDir, 10_000_000),
		urlFor: (path) => path,
		previewUrlFor: (id) => id
	});
});

afterAll(async () => {
	await exiftool.end();
	await rm(base, { recursive: true, force: true });
});

describe('servedPath', () => {
	it('should serve a listed photo by its path', async () => {
		// Act
		const path = await servedPath(url({ path: join(photos, 'DSC_1.JPG') }), folder, cacheDir);

		// Assert
		expect(path).toBe(join(photos, 'DSC_1.JPG'));
	});

	it('should refuse paths outside the folder, however they are spelled', async () => {
		// Act
		const served = await Promise.all(
			[
				join(base, 'secret.JPG'),
				join(photos, '..', 'secret.JPG'),
				'/etc/hosts',
				join(photos, 'notes.txt')
			].map((path) => servedPath(url({ path }), folder, cacheDir))
		);

		// Assert
		expect(served).toEqual([undefined, undefined, undefined, undefined]);
	});

	it('should serve a symlinked photo only when its target is inside the folder', async () => {
		// Act
		const [inside, outside] = await Promise.all(
			['LINK_IN.JPG', 'LINK_OUT.JPG'].map((name) =>
				servedPath(url({ path: join(photos, name) }), folder, cacheDir)
			)
		);

		// Assert
		expect(inside).toBe(join(photos, 'LINK_IN.JPG'));
		expect(outside).toBeUndefined();
	});

	it('should serve nothing for a listed photo that has since gone', async () => {
		// Arrange
		await rm(join(base, 'gone.JPG'));

		// Act
		const path = await servedPath(url({ path: join(photos, 'GONE.JPG') }), folder, cacheDir);

		// Assert
		expect(path).toBeUndefined();
	});

	it("should serve a RAW's preview from the cache and nothing for an unknown photo", async () => {
		// Act
		const preview = await servedPath(url({ preview: 'dsc_1' }), folder, cacheDir);
		const unknown = await servedPath(url({ preview: '../../secret' }), folder, cacheDir);

		// Assert
		expect(preview?.startsWith(cacheDir)).toBe(true);
		expect(unknown).toBeUndefined();
	});

	it('should refuse a preview that resolves outside the cache', async () => {
		// Arrange: a folder whose preview lookup went wrong.
		const astray = {
			serves: () => false,
			previewFile: () => Promise.resolve('/etc/hosts')
		} as unknown as Folder;

		// Act
		const path = await servedPath(url({ preview: 'dsc_1' }), astray, cacheDir);

		// Assert
		expect(path).toBeUndefined();
	});

	it('should serve nothing when the preview cannot be made', async () => {
		// Arrange
		const failing = {
			serves: () => false,
			previewFile: () => Promise.reject(new Error('disk full'))
		} as unknown as Folder;

		// Act
		const path = await servedPath(url({ preview: 'dsc_1' }), failing, cacheDir);

		// Assert
		expect(path).toBeUndefined();
	});

	it('should serve nothing with no folder open', async () => {
		// Act
		const path = await servedPath(url({ path: join(photos, 'DSC_1.JPG') }), undefined, cacheDir);

		// Assert
		expect(path).toBeUndefined();
	});
});

describe('Folder.prepare', () => {
	it('should give a photo linked outside the folder no URL, only an error', async () => {
		// Act
		const prepared = await folder.prepare('link_out');

		// Assert
		expect(prepared.jpeg).toBeUndefined();
		expect(prepared.error).toBe('Links outside the folder');
	});
});

// Helpers

function url(params: Record<string, string>): string {
	return `swipe://file/?${new URLSearchParams(params)}`;
}
