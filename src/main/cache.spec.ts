import { fc, it } from '@fast-check/vitest';
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, vi } from 'vitest';
import { createFsFromVolume, Volume } from 'memfs';
import { PreviewCache, type CacheFiles } from './cache.ts';

let dir: string;
let opened: PreviewCache[];

beforeEach(async () => {
	// Torn down per call: @fast-check/vitest runs this hook more than once for a property, and a shared
	// afterEach would only remove the last folder.
	const created = await mkdtemp(join(tmpdir(), 'swipe-cache-'));
	const caches: PreviewCache[] = [];
	dir = created;
	opened = caches;
	return async () => {
		await Promise.all(caches.map((cache) => cache.flush()));
		await rm(created, { recursive: true, force: true });
	};
});

describe('PreviewCache.key', () => {
	it('should stay the same when a photo moves to another folder', async () => {
		// Arrange
		await mkdir(join(dir, 'a'));
		await mkdir(join(dir, 'b'));
		await writeFile(join(dir, 'a', 'DSC_1.NEF'), 'raw');
		const before = PreviewCache.key(await stat(join(dir, 'a', 'DSC_1.NEF')));

		// Act
		await rename(join(dir, 'a', 'DSC_1.NEF'), join(dir, 'b', 'DSC_0001.NEF'));
		const after = PreviewCache.key(await stat(join(dir, 'b', 'DSC_0001.NEF')));

		// Assert
		expect(after).toBe(before);
	});

	it('should change when the source file is another file or changes size or time', () => {
		// Arrange
		const file = { dev: 16777232, ino: 4242, size: 100, mtimeMs: 1765300000123.457 };

		// Act
		const keys = new Set([
			PreviewCache.key(file),
			PreviewCache.key({ ...file, dev: file.dev + 1 }),
			PreviewCache.key({ ...file, ino: file.ino + 1 }),
			PreviewCache.key({ ...file, size: file.size + 1 }),
			PreviewCache.key({ ...file, mtimeMs: file.mtimeMs + 0.001 })
		]);

		// Assert
		expect(keys.size).toBe(5);
	});
});

describe('PreviewCache.ensure', () => {
	it('should write a preview once and serve it from disk after', async () => {
		// Arrange
		const cache = open(1000);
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
		const cache = open(1000);
		const path = await cache.ensure('k', (temp) => writeFile(temp, 'jpeg'));
		await rm(path);

		// Act
		const again = await cache.ensure('k', (temp) => writeFile(temp, 'fresh'));

		// Assert
		expect(await readFile(again, 'utf8')).toBe('fresh');
	});

	it('should share one write between callers asking at the same time', async () => {
		// Arrange
		const cache = open(1000);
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
		const cache = open(1000);

		// Act
		const result = cache.ensure('k', async (temp) => {
			await writeFile(temp, 'half');
			throw new Error('exiftool fell over');
		});

		// Assert
		await expect(result).rejects.toThrow('exiftool fell over');
		expect(await previews(dir)).toEqual([]);
		expect(await readdir(join(dir, 'tmp'))).toEqual([]);
	});

	it('should drop the least recently used previews once over its limit', async () => {
		// Arrange
		const cache = open(25);
		const write = (temp: string) => writeFile(temp, '0123456789');
		await cache.ensure('used', write);
		await cache.ensure('old', write);
		await cache.ensure('used', write);

		// Act
		await cache.ensure('new', write);

		// Assert
		expect(await previews(dir)).toEqual(['new.jpg', 'used.jpg']);
	});

	it('should keep a preview bigger than the whole limit until the next one arrives', async () => {
		// Arrange
		const cache = open(5);

		// Act
		const path = await cache.ensure('huge', (temp) => writeFile(temp, '0123456789'));

		// Assert
		expect(await readFile(path, 'utf8')).toBe('0123456789');
	});

	it('should remember use order across restarts', async () => {
		// Arrange
		const write = (temp: string) => writeFile(temp, '0123456789');
		const before = open(25);
		await before.ensure('old', write);
		await before.ensure('recent', write);
		await before.flush();
		const after = open(25);

		// Act
		await after.ensure('new', write);

		// Assert
		expect(await previews(dir)).toEqual(['new.jpg', 'recent.jpg']);
	});

	it('should write its index a second after the last change without being flushed', async () => {
		// Arrange
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const before = open(1000);
		await before.ensure('k', (temp) => writeFile(temp, 'jpeg'));

		// Act
		await vi.advanceTimersByTimeAsync(1000);
		vi.useRealTimers();
		await before.flush();

		// Assert
		expect(await open(1000).load()).toBe(1);
	});

	it('should clear half-written files and previews its index never listed when it opens', async () => {
		// Arrange
		await mkdir(join(dir, 'tmp'));
		await writeFile(join(dir, 'tmp', 'crashed.tmp'), 'partial');
		await writeFile(join(dir, 'unlisted.jpg'), 'from a crash before the index was written');
		await writeFile(join(dir, '0a4d55a8d778e5022fab701977c5d840bbc486d0.jpg'), 'older layout');
		const cache = open(1000);

		// Act
		const entries = await cache.load();

		// Assert
		expect(entries).toBe(0);
		expect(await readdir(join(dir, 'tmp'))).toEqual([]);
		await cache.flush();
		expect(await previews(dir)).toEqual([]);
	});

	it('should open from its index when its folder can not be listed', async () => {
		// Arrange: write and search access only, so the sweep's listing fails.
		const before = open(1000);
		await before.ensure('k', (temp) => writeFile(temp, 'jpeg'));
		await before.flush();
		await chmod(dir, 0o300);

		// Act
		const cache = open(1000);
		const entries = await cache.load();
		await cache.flush();

		// Assert
		await chmod(dir, 0o700);
		expect(entries).toBe(1);
	});

	it.each([
		['cut off', '{"version":1,"keys":['],
		['missing sizes', '{"version":1,"keys":["a"],"bytes":[]}']
	])('should start empty when its index is unreadable (%s)', async (_, index) => {
		// Arrange
		await writeFile(join(dir, 'index.json'), index);
		const cache = open(1000);

		// Act
		const entries = await cache.load();

		// Assert
		expect(entries).toBe(0);
	});

	it('should keep serving previews when its index can not be written', async () => {
		// Arrange: a folder where the index file goes, so renaming over it fails.
		await mkdir(join(dir, 'index.json', 'blocked'), { recursive: true });
		const cache = open(1000);
		await cache.ensure('k', (temp) => writeFile(temp, 'jpeg'));

		// Act
		await cache.flush();
		const path = await cache.ensure('k', () => Promise.reject(new Error('not asked')));

		// Assert
		expect(await readFile(path, 'utf8')).toBe('jpeg');
	});

	// Files in memory: on a real disk, how long the runs take depends on everything else using it.
	it.prop([fc.array(step(), { minLength: 1 }), fc.integer({ min: 1, max: 40 })])(
		'should always hold what a least recently used model of the same steps holds',
		async (steps, maxBytes) => {
			// Arrange
			const root = '/cache';
			const { promises: files } = createFsFromVolume(new Volume());
			const memory = files as unknown as CacheFiles;
			const model = new Map<string, number>();
			let cache = new PreviewCache(root, maxBytes, memory);

			try {
				for (const action of steps) {
					// Act
					if (action.kind === 'restart') {
						await cache.flush();
						cache = new PreviewCache(root, maxBytes, memory);
						continue;
					}
					await cache.ensure(action.key, (temp) =>
						memory.writeFile(temp, 'x'.repeat(action.bytes))
					);
					useInModel(model, maxBytes, action.key, action.bytes);

					// Assert
					expect(await previews(root, memory)).toEqual(
						[...model.keys()].map((key) => `${key}.jpg`).toSorted()
					);
				}
			} finally {
				await cache.flush();
			}
		}
	);
});

// Helpers

function open(maxBytes: number): PreviewCache {
	const cache = new PreviewCache(dir, maxBytes);
	opened.push(cache);
	return cache;
}

/** The preview files in a cache folder, sorted, without its index or temp folder. */
async function previews(
	root: string,
	files: Pick<CacheFiles, 'readdir'> = { readdir }
): Promise<string[]> {
	return (await files.readdir(root)).filter((file) => file.endsWith('.jpg')).toSorted();
}

type Step = { kind: 'ensure'; key: string; bytes: number } | { kind: 'restart' };

function step(): fc.Arbitrary<Step> {
	return fc.oneof(
		{
			weight: 6,
			arbitrary: fc.record({
				kind: fc.constant('ensure' as const),
				key: fc.constantFrom('a', 'b', 'c', 'd', 'e'),
				bytes: fc.integer({ min: 1, max: 20 })
			})
		},
		{ weight: 1, arbitrary: fc.constant({ kind: 'restart' as const }) }
	);
}

/** The model: a hit moves a key to the newest end; past the limit the oldest others go. */
function useInModel(model: Map<string, number>, maxBytes: number, key: string, bytes: number) {
	const size = model.get(key) ?? bytes;
	model.delete(key);
	model.set(key, size);
	let total = [...model.values()].reduce((sum, value) => sum + value, 0);
	for (const [other, otherBytes] of model) {
		if (total <= maxBytes) break;
		if (other === key) continue;
		model.delete(other);
		total -= otherBytes;
	}
}
