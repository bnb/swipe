import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

interface Entry {
	bytes: number;
	usedAt: number;
}

/**
 * Extracted RAW previews on disk, keyed by source path, size and mtime so an edited or
 * replaced file never shows a stale preview. Least recently used files go first once the
 * cache passes its byte limit; use time lives in each file's mtime, so it survives restarts.
 */
export class PreviewCache {
	#index: Promise<Map<string, Entry>> | undefined;
	#pending = new Map<string, Promise<string>>();

	readonly dir: string;
	readonly maxBytes: number;

	constructor(dir: string, maxBytes: number) {
		this.dir = dir;
		this.maxBytes = maxBytes;
	}

	static key(path: string, bytes: number, mtimeMs: number): string {
		return createHash('sha1').update(`${path}\0${bytes}\0${mtimeMs}`).digest('hex');
	}

	/** Path of the cached file for `key`, creating it with `write(tempPath)` on a miss. */
	ensure(key: string, write: (tempPath: string) => Promise<void>): Promise<string> {
		const pending = this.#pending.get(key);
		if (pending) return pending;
		const result = this.#ensure(key, write).finally(() => this.#pending.delete(key));
		this.#pending.set(key, result);
		return result;
	}

	async #ensure(key: string, write: (tempPath: string) => Promise<void>): Promise<string> {
		const index = await this.#load();
		const file = `${key}.jpg`;
		const path = join(this.dir, file);
		const now = Date.now();
		const hit = index.get(file);
		if (hit) {
			try {
				await utimes(path, now / 1000, now / 1000);
				hit.usedAt = now;
				return path;
			} catch {
				// Deleted behind the cache's back: extract it again below.
			}
		}
		const temp = join(this.dir, `${key}.${process.pid}.tmp`);
		try {
			await write(temp);
			await rename(temp, path);
		} catch (error) {
			await rm(temp, { force: true });
			throw error;
		}
		index.set(file, { bytes: (await stat(path)).size, usedAt: now });
		await this.#evict(index, file);
		return path;
	}

	#load(): Promise<Map<string, Entry>> {
		this.#index ??= (async () => {
			await mkdir(this.dir, { recursive: true });
			const index = new Map<string, Entry>();
			for (const file of await readdir(this.dir)) {
				const path = join(this.dir, file);
				// Leftovers from a crash mid-write are never valid previews.
				if (!file.endsWith('.jpg')) {
					await rm(path, { force: true });
					continue;
				}
				const info = await stat(path);
				index.set(file, { bytes: info.size, usedAt: info.mtimeMs });
			}
			return index;
		})();
		return this.#index;
	}

	async #evict(index: Map<string, Entry>, keep: string): Promise<void> {
		let total = 0;
		for (const entry of index.values()) total += entry.bytes;
		if (total <= this.maxBytes) return;
		const oldestFirst = [...index].toSorted(([, a], [, b]) => a.usedAt - b.usedAt);
		for (const [file, entry] of oldestFirst) {
			if (total <= this.maxBytes) break;
			if (file === keep) continue;
			await rm(join(this.dir, file), { force: true });
			index.delete(file);
			total -= entry.bytes;
		}
	}
}
