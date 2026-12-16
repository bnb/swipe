import * as nodeFiles from 'node:fs/promises';
import { join } from 'node:path';
import { elementAt } from '../shared/element-at.ts';
import { emit } from './log.ts';

/** What identifies a source file's contents: which file it is, and its size and mtime. */
export type Identity = { dev: number; ino: number; size: number; mtimeMs: number };

interface Saved {
	version: 1;
	/** Least recently used first. */
	keys: string[];
	bytes: number[];
}

/** The file calls the cache makes, so a test can run it on files in memory. */
export type CacheFiles = Pick<
	typeof nodeFiles,
	'access' | 'mkdir' | 'readdir' | 'readFile' | 'rename' | 'rm' | 'stat' | 'writeFile'
>;

const indexFile = 'index.json';
/** How long the index waits after a change before it's written, so a burst writes it once. */
const saveDelayMs = 1000;

/**
 * Extracted RAW previews on disk, keyed by the source file's device, inode, size and mtime, so
 * an edited or replaced file never shows a stale preview and a moved one keeps its preview.
 * One index file lists the previews in least recently used order, so opening the cache reads
 * one file instead of statting each preview. Past the byte limit the least recently used go.
 */
export class PreviewCache {
	/** Each preview's bytes; the Map's insertion order is use order, oldest first. */
	#index: Promise<Map<string, number>> | undefined;
	#total = 0;
	#pending = new Map<string, Promise<string>>();
	#saveTimer: NodeJS.Timeout | undefined;
	#saving: Promise<void> = Promise.resolve();
	#sweeping: Promise<void> = Promise.resolve();

	readonly dir: string;
	readonly maxBytes: number;
	readonly #tmp: string;
	readonly #files: CacheFiles;

	constructor(dir: string, maxBytes: number, files: CacheFiles = nodeFiles) {
		this.dir = dir;
		this.maxBytes = maxBytes;
		this.#tmp = join(dir, 'tmp');
		this.#files = files;
	}

	static key({ dev, ino, size, mtimeMs }: Identity): string {
		return [dev, ino, size, Math.round(mtimeMs * 1000)].map((n) => n.toString(36)).join('_');
	}

	/** Path of the cached file for `key`, creating it with `write(tempPath)` on a miss. */
	ensure(key: string, write: (tempPath: string) => Promise<void>): Promise<string> {
		const pending = this.#pending.get(key);
		if (pending) return pending;
		const result = this.#ensure(key, write).finally(() => this.#pending.delete(key));
		this.#pending.set(key, result);
		return result;
	}

	/** Loads the index if nothing has yet, and returns how many previews it holds. */
	async load(): Promise<number> {
		return (await this.#load()).size;
	}

	/** Writes the index now if a change is waiting, and waits for the sweep, as on quit. */
	async flush(): Promise<void> {
		if (this.#saveTimer) {
			clearTimeout(this.#saveTimer);
			this.#saveTimer = undefined;
			this.#save();
		}
		await Promise.all([this.#saving, this.#sweeping]);
	}

	async #ensure(key: string, write: (tempPath: string) => Promise<void>): Promise<string> {
		const index = await this.#load();
		const path = join(this.dir, `${key}.jpg`);
		const bytes = index.get(key);
		if (bytes !== undefined) {
			try {
				await this.#files.access(path);
				index.delete(key);
				index.set(key, bytes);
				this.#changed();
				return path;
			} catch {
				// Deleted behind the cache's back: extract it again below.
				this.#forget(index, key);
			}
		}
		const temp = join(this.#tmp, `${key}.tmp`);
		try {
			await write(temp);
			await this.#files.rename(temp, path);
		} catch (error) {
			await this.#files.rm(temp, { force: true });
			throw error;
		}
		const size = (await this.#files.stat(path)).size;
		this.#forget(index, key);
		index.set(key, size);
		this.#total += size;
		await this.#evict(index, key);
		this.#changed();
		return path;
	}

	#load(): Promise<Map<string, number>> {
		this.#index ??= (async () => {
			const started = performance.now();
			// Temp files are leftovers from a crash mid-write, never valid previews.
			await this.#files.rm(this.#tmp, { recursive: true, force: true });
			await this.#files.mkdir(this.#tmp, { recursive: true });
			const index = new Map<string, number>();
			// A missing or unreadable index starts the cache empty; the sweep clears its files.
			const saved = await this.#files
				.readFile(join(this.dir, indexFile), 'utf8')
				.then((text) => JSON.parse(text) as Saved)
				.catch(() => undefined);
			if (saved?.version === 1 && saved.keys.length === saved.bytes.length) {
				for (const [i, key] of saved.keys.entries()) {
					const bytes = elementAt(saved.bytes, i);
					index.set(key, bytes);
					this.#total += bytes;
				}
			}
			emit({
				previewCache: { entries: index.size, loadMs: Math.round(performance.now() - started) }
			});
			this.#sweeping = this.#sweep(index);
			return index;
		})();
		return this.#index;
	}

	/**
	 * Deletes previews the index doesn't list, left by a crash before the index was written, or
	 * by an older cache layout. Runs after the index is ready, so nothing waits on the listing.
	 */
	async #sweep(index: Map<string, number>): Promise<void> {
		const files = await this.#files.readdir(this.dir).catch(() => []);
		const orphans = files.filter((file) => {
			if (file === indexFile || file === 'tmp') return false;
			const key = file.replace(/\.jpg$/, '');
			return !index.has(key) && !this.#pending.has(key);
		});
		await Promise.all(orphans.map((file) => this.#files.rm(join(this.dir, file), { force: true })));
		if (orphans.length > 0) emit({ previewCache: { swept: orphans.length } });
	}

	#forget(index: Map<string, number>, key: string): void {
		this.#total -= index.get(key) ?? 0;
		index.delete(key);
	}

	async #evict(index: Map<string, number>, keep: string): Promise<void> {
		const gone: string[] = [];
		for (const [key, bytes] of index) {
			if (this.#total <= this.maxBytes) break;
			if (key === keep) continue;
			gone.push(key);
			this.#total -= bytes;
		}
		for (const key of gone) index.delete(key);
		await Promise.all(
			gone.map((key) => this.#files.rm(join(this.dir, `${key}.jpg`), { force: true }))
		);
	}

	#changed(): void {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = undefined;
			this.#save();
		}, saveDelayMs);
		this.#saveTimer.unref();
	}

	/** Writes the index after any write already under way. */
	#save(): void {
		this.#saving = this.#saving.then(() => this.#write());
	}

	/** Writes the index atomically: a crash leaves the old one or the new one, never half. */
	async #write(): Promise<void> {
		const index = await this.#load();
		const saved: Saved = { version: 1, keys: [...index.keys()], bytes: [...index.values()] };
		const temp = join(this.#tmp, indexFile);
		try {
			await this.#files.writeFile(temp, JSON.stringify(saved));
			await this.#files.rename(temp, join(this.dir, indexFile));
		} catch (error) {
			emit({ previewCache: { save: 'failed' } }, error);
		}
	}
}
