// The open folder: listing and watching it, deciding, exporting ratings, and moving photos into
// decision folders. main.ts wires this to IPC; nothing here knows about windows.
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { ExifTool } from 'exiftool-vendored';
import pMap from 'p-map';
import { decisionsById } from '../shared/decision-columns.ts';
import {
	planMoves,
	resolveMoveFolders,
	validFolderName,
	type MovePlan
} from '../shared/move-plan.ts';
import { moveErrors } from '../shared/move-errors.ts';
import { foldChanges } from '../shared/pairing.ts';
import type {
	DecisionRecord,
	ExportResult,
	FolderChanges,
	FolderItems,
	FolderView,
	Item,
	ItemChanges,
	MoveFolders,
	MovePreview,
	MoveResult,
	Notice,
	OpenResult
} from '../shared/types.ts';
import type { PreviewCache } from './cache.ts';
import type { ExifQueue } from './exif.ts';
import { exportRatings } from './export.ts';
import { Folder } from './folder.ts';
import type { Indexer, IndexWatch, StoreApi } from './index/indexer.ts';
import { listFiles } from './index/list.ts';
import { emit } from './log.ts';
import {
	finishedMoves,
	Journal,
	lastMove,
	reasonFor as moveReason,
	recover,
	runBatch,
	undoBatch,
	type MoveOutcome
} from './move.ts';

export interface ShootDeps {
	/** The decision store, in the index process. */
	store: StoreApi;
	exiftool: ExifTool;
	exif: ExifQueue;
	cache: PreviewCache;
	/** Where move journals live. */
	journals: string;
	/** Lists the open folder one part at a time, then watches it. */
	index: Pick<Indexer, 'list' | 'check' | 'stop' | 'resume'>;
	onItems: (batch: FolderItems) => void;
	onChanged: (changes: FolderChanges) => void;
	onMoveProgress: (done: number, total: number) => void;
	onExportProgress: (done: number, total: number) => void;
	/** Harness only: a pause after each journal step, so a test can kill the app midway. */
	moveStepDelayMs?: number;
}

/** Files a move plan stats at once. */
const statsAtOnce = 64;

/** Moved photos whose files go to the index process in one check. */
const checkPhotos = 1000;

/**
 * Photos one rebuild of a folder's list takes in at most, as many as a part the index process sends,
 * so the bookkeeping after it stays as short as one part's.
 */
const foldPhotos = 2000;

/** A change the index process sent, and when it first heard of it. */
interface Heard {
	folder: Folder;
	changes: ItemChanges;
	heardAt?: number;
}

/** Moves re-keyed per call to the store, so no one message holds main for long. */
const rekeyPart = 1000;

const photos = (count: number) => `${count} photo${count === 1 ? '' : 's'}`;

const reasonFor = (error: unknown) => {
	const code = (error as NodeJS.ErrnoException).code;
	if (code === 'ENOENT') return "This folder is missing. If it's on a card or drive, reconnect it.";
	if (code === 'EACCES' || code === 'EPERM')
		return "swipe isn't allowed to read this folder. Check its permissions.";
	return "Couldn't read this folder. Try again.";
};

export class Shoot {
	readonly deps: ShootDeps;
	folder: Folder | undefined;
	#moving = false;
	#plan: { root: string; plan: MovePlan } | undefined;
	#work: Promise<unknown> = Promise.resolve();
	/** Settles once the open folder is listed whole. */
	#listing: Promise<void> = Promise.resolve();
	/** Settles once metadata for every decision so far is saved with it. */
	#describing: Promise<unknown> = Promise.resolve();
	/** Settles once every change heard of so far is in the open folder's list. */
	#applying: Promise<void> = Promise.resolve();
	/** Changes the index process saw that no rebuild of a folder's list has taken in yet, oldest first. */
	#heard: Heard[] = [];
	#notices: Notice[] = [];
	/** Lets the rest of a listing held for the window's first photo go on. */
	#release = () => {};

	constructor(deps: ShootDeps) {
		this.deps = deps;
	}

	/** Finishes or rolls back moves a crash cut off. Call once at startup. */
	async recover(): Promise<void> {
		for (const { batch, forward, back } of await recover(this.deps.journals)) {
			emit({
				move: { action: 'recover', batch: batch.id, forward: forward.length, back: back.length }
			});
			const parts = [
				forward.length > 0 && `finished moving ${photos(forward.length)}`,
				back.length > 0 && `put ${photos(back.length)} back`
			].filter(Boolean);
			if (parts.length > 0)
				this.#notices.push({ message: `swipe quit during a move. It ${parts.join(' and ')}.` });
		}
	}

	/** Notices since the last call. */
	notices(): Notice[] {
		return this.#notices.splice(0);
	}

	/**
	 * Opens a folder with the photos of its first part, so the first photo can show while the
	 * rest is listed. The rest arrives through `onItems`; with `hold`, only once `shown` says
	 * the first photo is on screen, so passing it on never competes with that photo.
	 */
	async open(path: string, hold = false): Promise<OpenResult> {
		const begin = performance.now();
		const absolute = resolve(path);
		try {
			if (!(await stat(absolute)).isDirectory())
				return { ok: false, path: absolute, reason: "That's a file. Open the folder it's in." };
			// What changes while the folder is listed waits until every part is passed on.
			const early: Parameters<IndexWatch['changed']>[] = [];
			let listed: Folder | undefined;
			const asked = process.threadCpuUsage();
			const parts = this.deps.index.list(
				absolute,
				{
					// What starting the watcher cost main, which the perf check holds to a budget.
					started: () => {
						const { user, system } = process.threadCpuUsage(asked);
						const mainMs = (user + system) / 1000;
						emit({
							watch: { action: 'start', root: absolute, mainMs: Math.round(mainMs * 10) / 10 }
						});
					},
					changed: (changes, heardAt) =>
						listed ? this.#changed(listed, changes, heardAt) : early.push([changes, heardAt]),
					failed: (error) => emit({ watch: { root: absolute } }, error)
				},
				hold
			);
			const first = await parts.next();
			const folder = new Folder(absolute, first.done ? [] : first.value, this.deps);
			this.folder = folder;
			// An older folder's held listing goes on, to find it's no longer open and stop.
			this.#release();
			const shown = hold ? new Promise<void>((release) => (this.#release = release)) : undefined;
			await this.#replayMoves(absolute);
			const snapshot = await this.#snapshot(folder, first.done === true);
			const firstMs = performance.now() - begin;
			const rest = first.done
				? Promise.resolve()
				: Promise.resolve(shown).then(() => {
						// The index process holds the rest of the walk until now, so it serves the first photo
						// instead of pairing a card's worth of files. A folder opened since has its own hold.
						if (this.folder === folder) this.deps.index.resume();
						return this.#listRest(folder, parts);
					});
			// Saving waits for the whole listing, so it never holds up the first photo.
			this.#listing = rest.then(() => {
				listed = folder;
				for (const [changes, heardAt] of early.splice(0)) this.#changed(folder, changes, heardAt);
				return this.#listed(folder, snapshot, begin, firstMs);
			});
			return { ok: true, folder: snapshot };
		} catch (error) {
			emit({ folder: { action: 'open', ms: Math.round(performance.now() - begin) } }, error);
			return { ok: false, path: absolute, reason: reasonFor(error) };
		}
	}

	/** Saves a folder once it's listed whole. */
	async #listed(
		folder: Folder,
		snapshot: FolderView,
		begin: number,
		firstMs: number
	): Promise<void> {
		if (this.folder !== folder) return;
		const { path, items } = folder;
		this.#setItemCount(path, items.length);
		await this.deps.store.saveSettings({ lastFolder: path });
		emit({
			folder: {
				action: 'open',
				items: items.length,
				pairs: items.filter((item) => item.jpeg && item.raw).length,
				decided: snapshot.decisions.ids.length,
				setAside: snapshot.setAside,
				firstMs: Math.round(firstMs),
				ms: Math.round(performance.now() - begin)
			}
		});
	}

	/** Takes in the rest of a folder's photos and passes them on, until another folder opens. */
	async #listRest(folder: Folder, parts: AsyncGenerator<Item[]>): Promise<void> {
		try {
			for (let part = await parts.next(); !part.done; part = await parts.next()) {
				if (this.folder !== folder) return void (await parts.return(undefined));
				folder.addItems(part.value);
				this.deps.onItems({ path: folder.path, items: part.value, complete: false });
				// Parts listed while the first photo showed are all waiting: let IPC in between them.
				await setImmediate();
			}
		} catch (error) {
			// A subfolder can't fail the listing; only the root going away can. What was listed stays.
			emit({ folder: { action: 'list', root: folder.path } }, error);
		}
		this.deps.onItems({ path: folder.path, items: [], complete: true });
	}

	/** The window has the open folder's first photo on screen, or none to show. */
	shown(path: string): void {
		if (this.folder?.path === path) this.#release();
	}

	current(path: string): Folder {
		if (this.folder?.path !== path) throw new Error(`${path} is not the open folder`);
		return this.folder;
	}

	/** The folder as the window shows it. `canUndoMove` is read from the journals unless given. */
	async #snapshot(folder: Folder, complete = true, canUndoMove?: boolean): Promise<FolderView> {
		// The store's decisions as they are now; they keep changing as decisions come in.
		const view = await this.deps.store.view(folder.path);
		canUndoMove ??= (await lastMove(this.deps.journals, folder.path)) !== undefined;
		// Photos are read last, with no wait after, so a change applied after this is passed on.
		return { path: folder.path, items: folder.items, ...view, canUndoMove, complete };
	}

	/**
	 * Records a decision, and resolves once it's on disk, so the window can take back one that
	 * never gets there. Its photo's metadata is added once exiftool has read it, so saving never
	 * waits on exiftool.
	 */
	decide(path: string, id: string, record: Omit<DecisionRecord, 'meta'> | null): Promise<void> {
		const folder = this.current(path);
		const { store } = this.deps;
		const saved = store.setDecision(path, id, record && { ...record, meta: {} });
		if (record) {
			const described = folder.meta(id).then((meta) => store.addMeta(path, id, record.at, meta));
			this.#describing = Promise.allSettled([this.#describing, described]);
		}
		return saved;
	}

	/** The open folder's decisions' metadata as JSON; see `Store.decisionMeta`. */
	async decisionMeta(path: string): Promise<string> {
		return this.deps.store.decisionMeta(this.current(path).path);
	}

	/** Runs one export or move at a time, so quitting can wait for whichever is under way. */
	#serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#work.then(work);
		this.#work = run.catch(() => undefined);
		return run;
	}

	/**
	 * Resolves once the open folder is listed, decisions have their metadata, and no
	 * export or move is running.
	 */
	idle(): Promise<unknown> {
		return Promise.all([this.#listing, this.#describing, this.#work, this.#applying]);
	}

	exportRatings(path: string): Promise<ExportResult> {
		return this.#serial(() => this.#export(path));
	}

	async #export(path: string): Promise<ExportResult> {
		const begin = performance.now();
		// Every photo is listed and every decision lands first, so the last key press before export
		// counts.
		await this.#listing;
		const folder = this.current(path);
		const { store } = this.deps;
		await store.flush();
		// A copy from the index process, so the export can change it.
		const [{ decisions }, exported] = await Promise.all([store.view(path), store.exported(path)]);
		const result = await exportRatings(
			this.deps.exiftool,
			path,
			folder.items,
			decisionsById(decisions),
			exported,
			this.deps.onExportProgress
		);
		await store.setExported(path, exported);
		emit({
			export: { ...result, failed: result.failed.length, ms: Math.round(performance.now() - begin) }
		});
		return result;
	}

	/**
	 * Plans a move without touching anything, and keeps the plan for `move`. Without `folders`, it
	 * picks this folder's names from the saved ones (see `resolveMoveFolders`).
	 */
	async previewMove(path: string, folders?: MoveFolders): Promise<MovePreview> {
		const folder = this.current(path);
		await this.#listing;
		const names =
			folders ?? resolveMoveFolders(folder.items, (await this.deps.store.settings()).moveFolders);
		const invalid = Object.values(names).find((name) => !validFolderName(name));
		if (invalid !== undefined) throw new Error(`"${invalid}" can't be a folder name`);
		await this.deps.store.flush();
		const { decisions } = await this.deps.store.view(path);
		const info = new Map<string, { bytes: number; mtimeMs: number }>();
		await pMap(
			await listFiles(path),
			async (file) => {
				try {
					const found = await stat(join(path, file));
					info.set(file, { bytes: found.size, mtimeMs: found.mtimeMs });
				} catch {
					// Gone since the listing; the move will find it missing and leave its photo be.
				}
			},
			{ concurrency: statsAtOnce }
		);
		const plan = planMoves(folder.items, decisionsById(decisions), names, (file) => info.get(file));
		this.#plan = { root: path, plan };
		const { summary, skipped, inPlace, undecided } = plan;
		return { summary, skipped, inPlace, undecided, folders: names };
	}

	/** Writes the ratings, then moves the photos of the last preview. */
	move(path: string): Promise<MoveResult> {
		return this.#serial(async () => {
			const pending = this.#plan;
			if (pending?.root !== path) throw new Error(moveErrors.changed);
			this.#plan = undefined;
			return this.#run(
				path,
				'move',
				async () => {
					await this.#export(path);
					const journal = await Journal.create(this.deps.journals, {
						kind: 'move',
						root: path,
						moves: pending.plan.moves
					});
					return runBatch(journal, this.#runOptions());
				},
				pending.plan.skipped
			);
		});
	}

	undoMove(path: string): Promise<MoveResult> {
		return this.#serial(async () => {
			const last = await lastMove(this.deps.journals, path);
			if (!last) throw new Error(moveErrors.noMove);
			return this.#run(
				path,
				'undo',
				() => undoBatch(this.deps.journals, last, this.#runOptions()),
				[]
			);
		});
	}

	#runOptions() {
		return { onProgress: this.deps.onMoveProgress, stepDelayMs: this.deps.moveStepDelayMs };
	}

	async #run(
		path: string,
		action: 'move' | 'undo',
		batch: () => Promise<MoveOutcome>,
		planned: { name: string; reason: string }[]
	): Promise<MoveResult> {
		const begin = performance.now();
		this.#moving = true;
		try {
			const outcome = await batch();
			await this.#rekey(path, outcome.moved);
			// Every file the move touched is looked at now, so its photos are current in the result. The
			// files go a part at a time, so neither listing nor sending them holds main for long.
			const checks: Promise<void>[] = [];
			for (let start = 0; start < outcome.moved.length; start += checkPhotos) {
				const part = outcome.moved.slice(start, start + checkPhotos);
				checks.push(
					this.deps.index.check(
						part.flatMap(({ files }) => files.flatMap(({ from, to }) => [from, to]))
					)
				);
				await setImmediate();
			}
			await Promise.all(checks);
			await this.#applying;
			const skipped = [...planned, ...outcome.collisions, ...outcome.changed, ...outcome.failed];
			emit({
				move: {
					action,
					batch: outcome.batch,
					moved: outcome.moved.length,
					collisions: outcome.collisions.length,
					changed: outcome.changed.length,
					failed: outcome.failed.length,
					ms: Math.round(performance.now() - begin)
				}
			});
			// A move that moved photos is the one to undo. Reading every journal again to find that out
			// parsed a 45,000-photo move's plan and log on main, and the garbage it left stalled main for
			// up to 46 ms as the move ended.
			const moved = action === 'move' && outcome.moved.length > 0;
			const folder = await this.#snapshot(this.current(path), true, moved || undefined);
			// From here on, changes go to the window: the result holds every one before.
			this.#moving = false;
			return { moved: outcome.moved.length, skipped, folder };
		} catch (error) {
			// The window gets a plain reason; the raw error, paths and all, stays in the log.
			emit({ move: { action, ms: Math.round(performance.now() - begin) } }, error);
			throw new Error(moveReason(error), { cause: error });
		} finally {
			this.#moving = false;
		}
	}

	/**
	 * Applies every finished move and undo under this folder to its saved decisions, oldest
	 * first. This repairs decisions a crash kept from following their photos, and does nothing
	 * otherwise.
	 */
	async #replayMoves(root: string): Promise<void> {
		for (const { journal, events } of await Journal.load(this.deps.journals)) {
			if (journal.batch.root === root)
				await this.#rekey(root, finishedMoves(journal.batch, events), true);
		}
	}

	/** Only stats read the count, so one the index process never got is only logged. */
	#setItemCount(root: string, itemCount: number): void {
		this.deps.store
			.setItemCount(root, itemCount)
			.catch((error: unknown) => emit({ store: { root, itemCount } }, error));
	}

	/** Has the store re-key moved photos' decisions, a part at a time; see `Store.rekey`. */
	async #rekey(root: string, moves: { id: string; newId: string }[], repair = false) {
		for (let from = 0; from < moves.length; from += rekeyPart) {
			const part = moves.slice(from, from + rekeyPart).map(({ id, newId }) => ({ id, newId }));
			await this.deps.store.rekey(root, part, repair);
		}
	}

	/**
	 * Takes in what the index process saw change in a folder it listed. Each rebuild of the list takes
	 * in the changes heard since the one before, folded into one, up to `foldPhotos` photos: a move of
	 * 45,000 photos is heard as dozens of changes, and rebuilding the list of 50,000 for each one
	 * allocated gigabytes on main. A move's own changes go out with its result instead.
	 */
	#changed(folder: Folder, changes: ItemChanges, heardAt?: number): void {
		if (this.#heard.push({ folder, changes, heardAt }) > 1) return;
		this.#applying = this.#applying.then(() => this.#apply());
	}

	async #apply(): Promise<void> {
		for (let next = this.#heard[0]; next; next = this.#heard[0]) {
			const { folder } = next;
			const root = folder.path;
			const its: Heard[] = [];
			let taken = 0;
			for (let each = this.#heard[0]; each?.folder === folder; each = this.#heard[0]) {
				const { added, removed, changed } = each.changes;
				const size = added.length + removed.length + changed.length;
				if (its.length > 0 && taken + size > foldPhotos) break;
				taken += size;
				its.push(each);
				this.#heard.shift();
			}
			await folder.applyChanges(
				foldChanges(
					its.map(({ changes }) => changes),
					(id) => folder.has(id)
				)
			);
			this.#setItemCount(root, folder.items.length);
			// The window rebuilds its own list for each, in order.
			for (const { changes, heardAt } of its) {
				const { added, removed, changed } = changes;
				emit({
					watch: {
						root,
						added: added.length,
						removed: removed.length,
						changed: changed.length,
						heardAt
					}
				});
				if (!this.#moving) this.deps.onChanged({ path: root, ...changes });
			}
		}
	}

	/** Settles everything under way, then the store, which ends with the index process. */
	async close(): Promise<void> {
		this.#release();
		await this.idle();
		await this.deps.store.close();
		this.deps.index.stop();
	}
}
