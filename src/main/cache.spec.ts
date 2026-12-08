import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PreviewCache } from './cache.ts';

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-cache-'));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('PreviewCache.key', () => {
	it('should change when the source file changes size or time', () => {
		// Act
		const keys = new Set([
			PreviewCache.key('/a/DSC_1.NEF', 100, 1),
			PreviewCache.key('/a/DSC_1.NEF', 101, 1),
			PreviewCache.key('/a/DSC_1.NEF', 100, 2),
			PreviewCache.key('/b/DSC_1.NEF', 100, 1)
		]);

		// Assert
		expect(keys.size).toBe(4);
	});
});

describe('PreviewCache.ensure', () => {
	it('should write a preview once and serve it from disk after', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 1000);
		let writes = 0;
		const write = async (temp: string) => {
			writes++;
			await writeFile(temp, 'jpeg');
		};

		// Act
		const first = await cache.ensure('k', write);
		const second = await cache.ensure('k', write);

		// Assert
		expect(second).toBe(first);
		expect(await readFile(first, 'utf8')).toBe('jpeg');
		expect(writes).toBe(1);
	});

	it('should write a preview again when its file was deleted from under it', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 1000);
		const path = await cache.ensure('k', (temp) => writeFile(temp, 'jpeg'));
		await rm(path);

		// Act
		const again = await cache.ensure('k', (temp) => writeFile(temp, 'fresh'));

		// Assert
		expect(await readFile(again, 'utf8')).toBe('fresh');
	});

	it('should share one write between callers asking at the same time', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 1000);
		let writes = 0;
		const write = async (temp: string) => {
			writes++;
			await writeFile(temp, 'jpeg');
		};

		// Act
		await Promise.all([cache.ensure('k', write), cache.ensure('k', write)]);

		// Assert
		expect(writes).toBe(1);
	});

	it('should leave nothing behind when the write fails', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 1000);

		// Act
		const result = cache.ensure('k', async (temp) => {
			await writeFile(temp, 'half');
			throw new Error('exiftool fell over');
		});

		// Assert
		await expect(result).rejects.toThrow('exiftool fell over');
		expect(await readdir(dir)).toEqual([]);
	});

	it('should drop the least recently used previews once over its limit', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 25);
		const write = (temp: string) => writeFile(temp, '0123456789');
		await cache.ensure('old', write);
		await cache.ensure('used', write);
		await sleep(5);
		await cache.ensure('used', write);

		// Act
		await cache.ensure('new', write);

		// Assert
		expect((await readdir(dir)).toSorted()).toEqual(['new.jpg', 'used.jpg']);
	});

	it('should keep a preview bigger than the whole limit until the next one arrives', async () => {
		// Arrange
		const cache = new PreviewCache(dir, 5);

		// Act
		const path = await cache.ensure('huge', (temp) => writeFile(temp, '0123456789'));

		// Assert
		expect(await readFile(path, 'utf8')).toBe('0123456789');
	});

	it('should remember use order across restarts and clear half-written files', async () => {
		// Arrange
		await writeFile(join(dir, 'old.jpg'), '0123456789');
		await writeFile(join(dir, 'recent.jpg'), '0123456789');
		await writeFile(join(dir, 'crashed.123.tmp'), 'partial');
		await utimes(join(dir, 'old.jpg'), 1, 1);
		const cache = new PreviewCache(dir, 25);

		// Act
		await cache.ensure('new', (temp) => writeFile(temp, '0123456789'));

		// Assert
		expect((await readdir(dir)).toSorted()).toEqual(['new.jpg', 'recent.jpg']);
	});
});

// Helpers

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
