import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { defaultPrefetch } from '../shared/prefetch.ts';
import { defaultMoveFolders } from '../shared/move-plan.ts';
import { own, setOwn } from '../shared/session.ts';
import type { DecisionRecord, Decisions, Settings } from '../shared/types.ts';

export interface FolderData {
	path: string;
	/** Items in the folder when it was last opened, so stats can tell when a folder is finished. */
	itemCount: number;
	decisions: Decisions;
	/** Item id to the rating last written to its sidecar, so a later undo can clear it. */
	exported: Record<string, number>;
	/** Set when the saved file couldn't be read: where it was put aside. Never saved. */
	setAside?: string;
}

const defaultSettings: Settings = {
	hintSeen: false,
	prefetch: defaultPrefetch,
	achievements: {},
	moveFolders: defaultMoveFolders
};

/** Folder files are named by a hash of the folder's path; anything else in there isn't one. */
const folderFilePattern = /^[\da-f]{40}\.json$/;

interface Pending {
	timer: ReturnType<typeof setTimeout>;
	value: () => unknown;
	saved: PromiseWithResolvers<void>;
}

const omitSetAside = (key: string, value: unknown) => (key === 'setAside' ? undefined : value);

/**
 * Settings and per-folder decisions as small JSON files under the app's data directory.
 * Every change lands in memory at once and on disk shortly after, written atomically.
 */
export class Store {
	#settings: Settings | undefined;
	#folders = new Map<string, Promise<FolderData>>();
	#timers = new Map<string, Pending>();
	/** Each file's latest write, kept after it lands so a caller can still ask how it went. */
	#saves = new Map<string, PromiseWithResolvers<void>>();
	#writes = new Set<Promise<void>>();
	#decisions: Promise<unknown> = Promise.resolve();

	readonly dir: string;
	/**
	 * Gets unreadable files and failed writes. Neither stops culling: an unreadable file
	 * reads as empty, and a failed write keeps the data in memory for the next change.
	 */
	readonly onError: (error: unknown, file: string) => void;
	readonly writeDelayMs: number;

	constructor(dir: string, onError: (error: unknown, file: string) => void, writeDelayMs = 300) {
		this.dir = dir;
		this.onError = onError;
		this.writeDelayMs = writeDelayMs;
	}

	async #readJson<T>(path: string): Promise<T | undefined> {
		try {
			return JSON.parse(await readFile(path, 'utf8')) as T;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(error, path);
			return undefined;
		}
	}

	#folderFile(path: string): string {
		return join(this.dir, 'folders', `${createHash('sha1').update(path).digest('hex')}.json`);
	}

	async settings(): Promise<Settings> {
		this.#settings ??= {
			...defaultSettings,
			...(await this.#readJson<Partial<Settings>>(join(this.dir, 'settings.json')))
		};
		return this.#settings;
	}

	async saveSettings(patch: Partial<Settings>): Promise<Settings> {
		this.#settings = { ...(await this.settings()), ...patch };
		this.#schedule(join(this.dir, 'settings.json'), () => this.#settings);
		return this.#settings;
	}

	folder(path: string): Promise<FolderData> {
		let data = this.#folders.get(path);
		if (!data) {
			data = this.#readFolder(path);
			this.#folders.set(path, data);
		}
		return data;
	}

	/**
	 * A folder's saved decisions. One that can't be parsed is renamed out of the way, kept for
	 * whoever wants to dig into it, and the folder starts fresh.
	 */
	async #readFolder(path: string): Promise<FolderData> {
		const file = this.#folderFile(path);
		const fresh: FolderData = { path, itemCount: 0, decisions: {}, exported: {} };
		let text: string;
		try {
			text = await readFile(file, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(error, file);
			return fresh;
		}
		try {
			return JSON.parse(text) as FolderData;
		} catch (error) {
			const setAside = file.replace(
				/\.json$/,
				`.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
			);
			this.onError(error, file);
			await rename(file, setAside).catch((renameError: unknown) => this.onError(renameError, file));
			return { ...fresh, setAside };
		}
	}

	/** Re-keys decisions after photos moved, so each keeps its decision under its new id. */
	rekey(path: string, moves: { id: string; newId: string }[]): Promise<FolderData> {
		return this.updateFolder(path, (data) => {
			for (const { id, newId } of moves) {
				for (const record of [data.decisions, data.exported] as Record<string, unknown>[]) {
					const value = own(record, id);
					if (value === undefined) continue;
					delete record[id];
					setOwn(record, newId, value);
				}
			}
		});
	}

	async updateFolder(path: string, change: (data: FolderData) => void): Promise<FolderData> {
		const data = await this.folder(path);
		change(data);
		this.#schedule(this.#folderFile(path), () => data);
		return data;
	}

	/**
	 * Decisions land in the order they were made, even when one is still waiting on its photo's
	 * metadata: otherwise an undo could be overtaken by the decision it reverts.
	 */
	setDecision(
		path: string,
		id: string,
		record: DecisionRecord | null | Promise<DecisionRecord | null>
	): Promise<FolderData> {
		const applied = this.#decisions.then(async () => {
			const resolved = await record;
			return this.updateFolder(path, (data) => {
				if (resolved) setOwn(data.decisions, id, resolved);
				else delete data.decisions[id];
			});
		});
		this.#decisions = applied.catch(() => undefined);
		return applied;
	}

	/** Every folder ever culled, for all-time stats. */
	async allFolders(): Promise<FolderData[]> {
		await this.flush();
		const dir = join(this.dir, 'folders');
		const files = await readdir(dir).catch(() => []);
		// A crash mid-write can leave write-file-atomic's temp file behind, and unreadable files are
		// set aside under another name; neither is a folder.
		const saved = await Promise.all(
			files
				.filter((file) => folderFilePattern.test(file))
				.map((file) => this.#readJson<FolderData>(join(dir, file)))
		);
		return saved.filter((data): data is FolderData => data !== undefined);
	}

	/** Settles once the folder's latest change is on disk, and rejects if writing it failed. */
	saved(path: string): Promise<void> {
		return this.#saves.get(this.#folderFile(path))?.promise ?? Promise.resolve();
	}

	#schedule(file: string, value: () => unknown): void {
		const previous = this.#timers.get(file);
		clearTimeout(previous?.timer);
		// Changes that wait for one write are saved, or not, together.
		let saved = previous?.saved;
		if (!saved) {
			saved = Promise.withResolvers<void>();
			// Most changes don't ask; a failed write is already reported through onError.
			saved.promise.catch(() => undefined);
			this.#saves.set(file, saved);
		}
		const pending: Pending = {
			value,
			saved,
			timer: setTimeout(() => this.#write(file, pending), this.writeDelayMs)
		};
		this.#timers.set(file, pending);
	}

	#write(file: string, pending: Pending): void {
		clearTimeout(pending.timer);
		this.#timers.delete(file);
		const write = mkdir(dirname(file), { recursive: true })
			.then(() => writeFileAtomic(file, JSON.stringify(pending.value(), omitSetAside)))
			.then(
				() => pending.saved.resolve(),
				(error: unknown) => {
					this.onError(error, file);
					pending.saved.reject(error);
				}
			)
			.finally(() => this.#writes.delete(write));
		this.#writes.add(write);
	}

	/** Writes everything pending now. Call before quitting. */
	async flush(): Promise<void> {
		await this.#decisions;
		for (const [file, pending] of this.#timers) this.#write(file, pending);
		await Promise.all(this.#writes);
	}
}
