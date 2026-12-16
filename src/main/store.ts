import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import writeFileAtomic from 'write-file-atomic';
import { toColumns } from '../shared/decision-columns.ts';
import { elementAt } from '../shared/element-at.ts';
import { defaultPrefetch } from '../shared/prefetch.ts';
import { defaultMoveFolders } from '../shared/move-plan.ts';
import { own, setOwn } from '../shared/own.ts';
import type {
	Decision,
	DecisionRecord,
	Decisions,
	FolderTotals,
	FolderView,
	ItemMeta,
	Settings
} from '../shared/types.ts';

/** The shape of the folder snapshots, logs and totals this code writes. F7 validates against it. */
export const storeVersion = 1;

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

/** One change to a folder, kept as one line of its log until the next compaction. */
export type Change =
	| { op: 'decide'; id: string; record: DecisionRecord | null }
	| { op: 'meta'; id: string; at: number; meta: ItemMeta }
	| { op: 'rekey'; moves: { id: string; newId: string }[] }
	| { op: 'itemCount'; itemCount: number }
	| { op: 'exported'; exported: Record<string, number> };

/** `seq` counts a folder's changes, so a log line the snapshot already holds is never applied twice. */
type LogLine = Change & { version: number; seq: number };

type Snapshot = Omit<FolderData, 'setAside'> & { version?: number; seq?: number };

interface Loaded {
	data: FolderData;
	/** The last change in `data`. */
	seq: number;
	/** The last change handed out, written or not. */
	issued: number;
	counts: Record<Decision, number>;
	/** Whether the log holds changes the snapshot doesn't. */
	logged: boolean;
	/** Whether the folder has a snapshot, which every log needs beside it to say whose it is. */
	saved: boolean;
}

interface Group {
	lines: LogLine[];
	done: PromiseWithResolvers<void>;
}

const defaultSettings: Settings = {
	hintSeen: false,
	prefetch: defaultPrefetch,
	achievements: {},
	moveFolders: defaultMoveFolders
};

/** Folder snapshots are named by a hash of the folder's path; anything else in there isn't one. */
const folderFilePattern = /^[\da-f]{40}\.json$/;

interface Pending {
	timer: ReturnType<typeof setTimeout>;
	value: () => unknown;
	/** Off for a file that can be rebuilt, which saves a full sync on every write. */
	fsync: boolean;
}

/**
 * Only a decision's caller needs to hear that it never reached the disk, to take it back. Every
 * failed write is reported through onError already.
 */
const reported = () => undefined;

/** Moves re-keyed per log line. */
const rekeySlice = 1000;

/** Decisions whose metadata is turned to JSON between pauses: 2,000 took 17 to 21 ms. */
const metaSlice = 1000;

/** What the window opens a folder with, short of its photos. */
export type DecisionsView = Pick<FolderView, 'decisions' | 'exported' | 'setAside'>;

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function apply(data: FolderData, change: Change): void {
	switch (change.op) {
		case 'decide':
			if (change.record) setOwn(data.decisions, change.id, change.record);
			else delete data.decisions[change.id];
			return;
		case 'meta': {
			// Metadata read for a decision taken back or made again since belongs to no decision.
			const record = own(data.decisions, change.id);
			if (record?.at === change.at) record.meta = change.meta;
			return;
		}
		case 'rekey':
			for (const { id, newId } of change.moves) {
				for (const record of [data.decisions, data.exported] as Record<string, unknown>[]) {
					const value = own(record, id);
					if (value === undefined) continue;
					delete record[id];
					setOwn(record, newId, value);
				}
			}
			return;
		case 'itemCount':
			data.itemCount = change.itemCount;
			return;
		case 'exported':
			data.exported = change.exported;
	}
}

/** Ids whose decision a change can add, drop or replace. */
const touched = (change: Change): string[] =>
	change.op === 'decide'
		? [change.id]
		: change.op === 'rekey'
			? change.moves.flatMap(({ id, newId }) => [id, newId])
			: [];

const totalsOf = ({ data, counts }: Loaded): FolderTotals => ({
	path: data.path,
	itemCount: data.itemCount,
	counts: { ...counts }
});

const fromSnapshot = (path: string, { itemCount, decisions, exported }: Snapshot): FolderData => ({
	path,
	itemCount,
	decisions,
	exported
});

function countAll(decisions: Decisions): Record<Decision, number> {
	const counts = { hot: 0, not: 0, super: 0 };
	for (const { decision } of Object.values(decisions)) counts[decision]++;
	return counts;
}

/**
 * Settings, per-folder decisions and per-folder totals under the app's data directory.
 *
 * A folder is a JSON snapshot plus an append-only log of changes since. Changes are synced as a
 * group every `writeDelayMs`, so a burst of decisions costs one small append, never a rewrite of
 * every decision. The log folds into the snapshot when a folder opens and when the app quits.
 */
export class Store {
	#settings: Settings | undefined;
	#folders = new Map<string, Promise<Loaded>>();
	#groups = new Map<string, Group>();
	#groupTimer: ReturnType<typeof setTimeout> | undefined;
	/** Each folder's latest disk work, so its appends and compactions never overlap. */
	#chains = new Map<string, Promise<void>>();
	/** Folders read this session, by path, kept current as their changes land. */
	#live = new Map<string, Loaded>();
	#totals: Promise<Map<string, FolderTotals>> | undefined;
	#timers = new Map<string, Pending>();
	#writes = new Set<Promise<void>>();

	readonly dir: string;
	/**
	 * Gets unreadable files and failed writes. Neither stops culling: an unreadable file
	 * reads as empty, and a change that can't be written is dropped and its caller told.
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

	#folderFile(path: string, extension = 'json'): string {
		const hash = createHash('sha1').update(path).digest('hex');
		return join(this.dir, 'folders', `${hash}.${extension}`);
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

	/** A folder's decisions, with every change made so far on disk. */
	async folder(path: string): Promise<FolderData> {
		const loaded = await this.#loaded(path);
		await this.#commit(path);
		return loaded.data;
	}

	#loaded(path: string): Promise<Loaded> {
		let loaded = this.#folders.get(path);
		if (!loaded) {
			loaded = this.#chain(path, () => this.#load(path));
			this.#folders.set(path, loaded);
		}
		return loaded;
	}

	/** Reads a folder and folds any log left over from a crash into its snapshot. */
	async #load(path: string): Promise<Loaded> {
		const { data, seq, logged, saved } = await this.#read(path);
		const counts = countAll(data.decisions);
		const loaded: Loaded = { data, seq, issued: seq, counts, logged, saved };
		if (logged) await this.#compact(path, loaded);
		this.#live.set(path, loaded);
		this.#saveTotals();
		return loaded;
	}

	/**
	 * A folder's snapshot with its log applied in order. A snapshot that can't be parsed is
	 * renamed out of the way with its log, kept for whoever wants to dig into it, and the folder
	 * starts fresh.
	 */
	async #read(path: string): Promise<{
		data: FolderData;
		seq: number;
		logged: boolean;
		saved: boolean;
	}> {
		const file = this.#folderFile(path);
		const logFile = this.#folderFile(path, 'ndjson');
		const fresh = { data: { path, itemCount: 0, decisions: {}, exported: {} }, seq: 0 };
		const [text, log] = await Promise.all(
			[file, logFile].map((at) =>
				readFile(at, 'utf8').catch((error: NodeJS.ErrnoException) => {
					if (error.code !== 'ENOENT') this.onError(error, at);
					return undefined;
				})
			)
		);
		if (text === undefined) return { ...fresh, ...replay(fresh.data, 0, log), saved: false };
		try {
			const snapshot = JSON.parse(text) as Snapshot;
			const data = fromSnapshot(path, snapshot);
			return { data, ...replay(data, snapshot.seq ?? 0, log), saved: true };
		} catch (error) {
			const at = stamp();
			const setAside = file.replace(/\.json$/, `.corrupt-${at}.json`);
			this.onError(error, file);
			await rename(file, setAside).catch((renameError: unknown) => this.onError(renameError, file));
			if (log !== undefined)
				await rename(logFile, logFile.replace(/\.ndjson$/, `.corrupt-${at}.ndjson`)).catch(
					(renameError: unknown) => this.onError(renameError, logFile)
				);
			return { data: { ...fresh.data, setAside }, seq: 0, logged: false, saved: false };
		}
	}

	/** Writes a folder's snapshot, then drops the log it now holds. */
	async #compact(path: string, loaded: Loaded): Promise<void> {
		const file = this.#folderFile(path);
		try {
			await mkdir(dirname(file), { recursive: true });
			const { itemCount, decisions, exported } = loaded.data;
			const snapshot: Snapshot = {
				version: storeVersion,
				seq: loaded.seq,
				path,
				itemCount,
				decisions,
				exported
			};
			await writeFileAtomic(file, JSON.stringify(snapshot));
			// A crash before this leaves lines the snapshot's seq already covers, and they're skipped.
			await rm(this.#folderFile(path, 'ndjson'), { force: true });
			loaded.logged = false;
			loaded.saved = true;
		} catch (error) {
			this.onError(error, file);
		}
	}

	/** Runs `work` after the folder's earlier disk work, in order. */
	#chain<T>(path: string, work: () => Promise<T>): Promise<T> {
		const run = (this.#chains.get(path) ?? Promise.resolve()).then(work);
		this.#chains.set(
			path,
			run.then(
				() => undefined,
				() => undefined
			)
		);
		return run;
	}

	/** Queues a change for the folder's next group, and settles once that group is on disk. */
	#change(path: string, change: Change): Promise<void> {
		const loaded = this.#live.get(path);
		// Queued at once once the folder is read, so a flush right after a change includes it.
		if (!loaded) return this.#loaded(path).then(() => this.#change(path, change));
		let group = this.#groups.get(path);
		if (!group) {
			group = { lines: [], done: Promise.withResolvers<void>() };
			this.#groups.set(path, group);
		}
		group.lines.push({ version: storeVersion, seq: ++loaded.issued, ...change });
		this.#groupTimer ??= setTimeout(() => {
			this.#groupTimer = undefined;
			for (const waiting of this.#groups.keys()) void this.#commit(waiting);
		}, this.writeDelayMs);
		return group.done.promise;
	}

	/**
	 * Appends a folder's waiting changes and syncs them. Only then do they count: one that can't
	 * be written never reaches memory either, so the next snapshot can't bring it back.
	 */
	#commit(path: string): Promise<void> {
		const group = this.#groups.get(path);
		if (!group) return this.#chain(path, async () => undefined);
		this.#groups.delete(path);
		const file = this.#folderFile(path, 'ndjson');
		const write = this.#chain(path, async () => {
			const loaded = await this.#loaded(path);
			if (!loaded.saved) await this.#compact(path, loaded);
			const handle = await open(file, 'a');
			const { size } = await handle.stat();
			try {
				await handle.writeFile(group.lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
				await handle.sync();
			} catch (error) {
				// Lines that are on disk but reported lost would come back on the next replay.
				await handle
					.truncate(size)
					.catch((truncateError: unknown) => this.onError(truncateError, file));
				throw error;
			} finally {
				await handle.close();
			}
			loaded.logged = true;
			for (const line of group.lines) this.#apply(loaded, line);
			this.#saveTotals();
		});
		write.then(
			() => group.done.resolve(),
			(error: unknown) => {
				this.onError(error, file);
				group.done.reject(error);
			}
		);
		// Callers that only want the folder settled don't get the error; `done` already carried it.
		return write.catch(() => undefined);
	}

	#apply(loaded: Loaded, line: LogLine): void {
		const { decisions } = loaded.data;
		const ids = new Set(touched(line));
		for (const id of ids) {
			const record = own(decisions, id);
			if (record) loaded.counts[record.decision]--;
		}
		apply(loaded.data, line);
		for (const id of ids) {
			const record = own(decisions, id);
			if (record) loaded.counts[record.decision]++;
		}
		loaded.seq = line.seq;
	}

	/**
	 * The folder's decisions without their metadata, as the window opens them. The columns are
	 * built a slice at a time, so a folder of 45,000 never holds this process in one go.
	 */
	async view(path: string): Promise<DecisionsView> {
		const data = await this.folder(path);
		return {
			decisions: await toColumns(data.decisions, setImmediate),
			exported: Object.keys(data.exported).length,
			setAside: data.setAside !== undefined
		};
	}

	/**
	 * The folder's decisions' metadata as JSON `[id, meta]` pairs, which the window opened without.
	 * JSON text crosses to the window as one string, where objects are copied one by one.
	 */
	async decisionMeta(path: string): Promise<string> {
		const { decisions } = await this.folder(path);
		// Taken at once, then written a slice at a time, so 45,000 never hold the process in one go.
		const ids = Object.keys(decisions);
		const records = Object.values(decisions);
		const slices: string[] = [];
		for (let from = 0; from < ids.length; from += metaSlice) {
			if (from > 0) await setImmediate();
			const slice = ids.slice(from, from + metaSlice);
			slices.push(
				slice
					.map((id, index) => JSON.stringify([id, elementAt(records, from + index).meta]))
					.join(',')
			);
		}
		return `[${slices.join(',')}]`;
	}

	/** Which sidecars exports have written in the folder, and with what rating. */
	async exported(path: string): Promise<Record<string, number>> {
		return (await this.folder(path)).exported;
	}

	/**
	 * Re-keys decisions after photos moved, so each keeps its decision under its new id. A big
	 * move goes a slice at a time, each written at once, so no one line holds the process for long.
	 * A crash between slices is repaired when the folder opens and replays the move's journal,
	 * with `repair`: then only a photo whose decision is still under its old id moves on.
	 */
	async rekey(path: string, moves: { id: string; newId: string }[], repair = false): Promise<void> {
		if (repair) {
			const { decisions } = await this.folder(path);
			moves = moves.filter(
				({ id, newId }) => own(decisions, id) !== undefined && own(decisions, newId) === undefined
			);
		}
		for (let from = 0; from < moves.length; from += rekeySlice) {
			const saved = this.#change(path, {
				op: 'rekey',
				moves: moves.slice(from, from + rekeySlice)
			}).catch(reported);
			await this.#commit(path);
			await saved;
		}
	}

	/** Settles once the decision is on disk, and rejects if it never gets there. */
	setDecision(path: string, id: string, record: DecisionRecord | null): Promise<void> {
		return this.#change(path, { op: 'decide', id, record });
	}

	/**
	 * Adds metadata read after a decision was saved, unless that decision was taken back or made
	 * again since.
	 */
	addMeta(path: string, id: string, at: number, meta: ItemMeta): Promise<void> {
		return this.#change(path, { op: 'meta', id, at, meta }).catch(reported);
	}

	setItemCount(path: string, itemCount: number): Promise<void> {
		return this.#change(path, { op: 'itemCount', itemCount }).catch(reported);
	}

	/** Replaces which sidecars an export has written, and with what rating. */
	setExported(path: string, exported: Record<string, number>): Promise<void> {
		return this.#change(path, { op: 'exported', exported }).catch(reported);
	}

	/**
	 * Every folder ever culled but `except`, with every decision, for all-time stats. Reads each
	 * whole, so only the stats screen asks.
	 */
	async allFolders(except?: string): Promise<FolderData[]> {
		await this.flush();
		return (await this.#allFolders()).filter((data) => data.path !== except);
	}

	/**
	 * `allFolders` as the stats screen reads it, as JSON: one string crosses to the window, where
	 * every record as an object would be copied one by one.
	 */
	async allRecords(except?: string): Promise<string> {
		const folders = await this.allFolders(except);
		return JSON.stringify(
			folders.map(({ path, itemCount, decisions }) => ({ path, itemCount, decisions }))
		);
	}

	async #allFolders(): Promise<FolderData[]> {
		const dir = join(this.dir, 'folders');
		const files = await readdir(dir).catch(() => []);
		const hashes = new Map(
			[...this.#folders.keys()].map((path) => [this.#folderFile(path), path] as const)
		);
		// A crash mid-write can leave write-file-atomic's temp file behind, and unreadable files are
		// set aside under another name; neither is a folder.
		const read = await Promise.all(
			files
				.filter((file) => folderFilePattern.test(file))
				.map(async (file): Promise<FolderData | undefined> => {
					const at = join(dir, file);
					const cached = hashes.get(at);
					if (cached !== undefined) return (await this.#loaded(cached)).data;
					const snapshot = await this.#readJson<Snapshot>(at);
					if (!snapshot) return undefined;
					const log = await readFile(at.replace(/json$/, 'ndjson'), 'utf8').catch(() => undefined);
					const data = fromSnapshot(snapshot.path, snapshot);
					replay(data, snapshot.seq ?? 0, log);
					return data;
				})
		);
		return read.filter((data): data is FolderData => data !== undefined);
	}

	/** Each folder's counts, from a small file kept current, so achievements never read records. */
	async totals(): Promise<FolderTotals[]> {
		this.#totals ??= this.#readTotals();
		const totals = await this.#totals;
		for (const loaded of this.#live.values()) totals.set(loaded.data.path, totalsOf(loaded));
		return [...totals.values()];
	}

	async #readTotals(): Promise<Map<string, FolderTotals>> {
		const saved = await this.#readJson<{ folders: FolderTotals[] }>(this.#totalsFile);
		const totals = saved
			? saved.folders
			: // Missing, or from a version without it: count every folder once.
				(await this.#allFolders()).map((data) => ({
					path: data.path,
					itemCount: data.itemCount,
					counts: countAll(data.decisions)
				}));
		return new Map(totals.map((entry) => [entry.path, entry]));
	}

	get #totalsFile(): string {
		return join(this.dir, 'totals.json');
	}

	/** Rewrites the totals soon, so a crash loses at most the last few changes' counts. */
	#saveTotals(): void {
		this.#totals ??= this.#readTotals();
		// A cache: a crash that loses it costs one recount.
		this.#schedule(
			this.#totalsFile,
			async () => ({ version: storeVersion, folders: await this.totals() }),
			false
		);
	}

	/** Writes `file` once changes stop for `writeDelayMs`. A failed write goes to onError. */
	#schedule(file: string, value: () => unknown, fsync = true): void {
		clearTimeout(this.#timers.get(file)?.timer);
		const pending: Pending = {
			value,
			fsync,
			timer: setTimeout(() => this.#write(file, pending), this.writeDelayMs)
		};
		this.#timers.set(file, pending);
	}

	#write(file: string, pending: Pending): void {
		clearTimeout(pending.timer);
		this.#timers.delete(file);
		const write = mkdir(dirname(file), { recursive: true })
			.then(() => pending.value())
			.then((value) => writeFileAtomic(file, JSON.stringify(value), { fsync: pending.fsync }))
			.catch((error: unknown) => this.onError(error, file))
			.finally(() => this.#writes.delete(write));
		this.#writes.add(write);
	}

	/** Writes everything waiting now. */
	async flush(): Promise<void> {
		// Changes waiting on their folder's read join its group first.
		await Promise.all(this.#folders.values());
		clearTimeout(this.#groupTimer);
		this.#groupTimer = undefined;
		await Promise.all([...this.#groups.keys()].map((path) => this.#commit(path)));
		await this.#totals;
		for (const [file, pending] of this.#timers) this.#write(file, pending);
		await Promise.all(this.#writes);
	}

	/** Writes everything waiting and folds each open folder's log into its snapshot. Call before quitting. */
	async close(): Promise<void> {
		await this.totals();
		await this.flush();
		await Promise.all(
			[...this.#folders].map(async ([path, loading]) => {
				const loaded = await loading;
				if (loaded.logged) await this.#chain(path, () => this.#compact(path, loaded));
			})
		);
	}
}

/** Applies a log's lines after `seq`, in order. A line cut off by a crash, or garbled, is skipped. */
function replay(
	data: FolderData,
	seq: number,
	log: string | undefined
): { seq: number; logged: boolean } {
	if (log === undefined) return { seq, logged: false };
	for (const text of log.split('\n')) {
		let line: LogLine | null;
		try {
			line = JSON.parse(text) as LogLine | null;
		} catch {
			continue;
		}
		if (typeof line?.seq !== 'number' || line.seq <= seq) continue;
		apply(data, line);
		seq = line.seq;
	}
	return { seq, logged: true };
}
