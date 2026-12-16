import { toast } from 'svelte-sonner';
import { newlyUnlocked, type Achievement, type Metrics } from '../../shared/achievements.ts';
import { fromColumns } from '../../shared/decision-columns.ts';
import { moveFailure } from '../../shared/move-errors.ts';
import { defaultMoveFolders, validFolderName } from '../../shared/move-plan.ts';
import type { Paint } from '../../shared/harness.ts';
import { filterItems, resumeCursor, Session } from '../../shared/session.ts';
import { applyChanges, mergeItems } from '../../shared/pairing.ts';
import { computeStats, pace, StatsTally, type Stats } from '../../shared/stats.ts';
import {
	filesPortMessage,
	type Decision,
	type DecisionRecord,
	type ExportResult,
	type Filter,
	type FolderChanges,
	type FolderItems,
	type FolderView,
	type Item,
	type ItemMeta,
	type MoveFolders,
	type MovePreview,
	type MoveResult,
	type Settings,
	type SwipeApi
} from '../../shared/types.ts';
import { decoderPool } from './decoders.ts';
import { ImageCache, primaryVariant, type Variant } from './images.ts';

export type Status =
	| { kind: 'start' }
	| { kind: 'loading'; path: string }
	| { kind: 'error'; path: string; reason: string }
	| { kind: 'ready'; path: string };

interface PendingPaint {
	start: number;
	id: string;
	preloaded: boolean;
	isolated: boolean;
	drew?: boolean;
}

/** Other folders before their counts arrive. */
const noOthers = { decided: 0, supers: 0, finished: 0 };

/** Decisions per minute are measured over this many recent decisions. */
const paceWindow = 20;

/** One pool for the window's life, so opening a folder doesn't start new workers. */
const decoders = decoderPool(4, (port) => window.postMessage(filesPortMessage, '*', [port]));
/** About six screen-size camera JPEGs at 2880 x 1920, or eighteen RAW previews. */
const maxBytes = 128 * 2 ** 20;

const folderName = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? path;

/** Everything the culling screen knows, and every action a key can take. */
export class Culler {
	status = $state<Status>({ kind: 'start' });
	settings: Settings;
	items = $state.raw<Item[]>([]);
	list = $state.raw<Item[]>([]);
	filter = $state<Filter>('all');
	session = $state.raw(new Session());
	cursor = $state(0);
	showRaw = $state(false);
	showInfo = $state(false);
	showStats = $state(false);
	confirmExport = $state(false);
	/** Sidecars earlier exports wrote, which another export may reset. */
	exported = $state(0);
	canUndoMove = $state(false);
	/** The move dialog's state: a plan to confirm, progress, or what happened. */
	move = $state.raw<
		| { step: 'plan'; preview: MovePreview }
		| { step: 'moving'; done: number; total: number; undo: boolean }
		| { step: 'result'; result: MoveResult; undo: boolean }
		| undefined
	>();
	/** The folder names the move dialog shows: main's pick for this folder, then any edits. */
	moveFolders = $state.raw<MoveFolders>(defaultMoveFolders);
	streak = $state(0);
	/** Supers this session, which the view marks with a brief glow. */
	supers = $state(0);
	sessionCulls = $state(0);
	sessionUndos = $state(0);
	recent = $state.raw<number[]>([]);
	lastActive = $state(0);
	/** Bumped whenever a picture finishes loading, so the view redraws. */
	version = $state(0);
	/** Bumped whenever a photo's metadata arrives, apart from `version` so the view doesn't redraw. */
	metaVersion = $state(0);
	/** The latest paint timings, newest last. */
	paints = $state.raw<Paint[]>([]);
	#paintCount = 0;
	/** How long each recent achievements check took, in ms, newest last. Read by the perf runner. */
	readonly achievementMs: number[] = [];
	/** Frames where the photo at the cursor had been decoded yet nothing was drawn. */
	blankFrames = $state(0);
	cache: ImageCache | undefined;
	/** Whether every photo of the folder is in `items`; the rest arrive while it's listed. */
	complete = $state(true);
	/** Parts of a folder, and changes to it, that arrived before the folder itself was shown. */
	#early: (FolderItems | FolderChanges)[] = [];
	#othersLoading: Promise<void> | undefined;
	/** Whether the loaded folder's first photo is on screen, or it has none to show. */
	#firstShown = false;
	/** The open folder's decisions' metadata, read once per load after the first photo paints. */
	#metaLoading: Promise<void> | undefined;
	/** Every other folder's counts, read once per open instead of on every key. */
	#others = noOthers;
	/** Every other folder's decisions, read once per open when stats first show. */
	#otherStats: Promise<StatsTally> | undefined;
	#shownAt = 0;
	#pendingPaint: PendingPaint | undefined;
	/** The paint being timed, from key down until its frame is out. */
	#timing: PendingPaint | undefined;
	#afterPaint: (() => void)[] = [];

	readonly api: SwipeApi;
	readonly achievements: Achievement[];
	readonly box: () => { width: number; height: number };

	constructor(
		api: SwipeApi,
		achievements: Achievement[],
		settings: Settings,
		box: () => { width: number; height: number }
	) {
		this.api = api;
		this.achievements = achievements;
		this.settings = $state.raw(settings);
		this.box = box;
	}

	/** The folder index process started again: every decode worker needs a new port to it. */
	reconnectFiles(): void {
		decoders.reconnect();
	}

	get folderPath(): string | undefined {
		return this.status.kind === 'ready' ? this.status.path : undefined;
	}

	get folderName(): string {
		return this.status.kind === 'start' ? '' : folderName(this.status.path);
	}

	get current(): Item | undefined {
		return this.list[this.cursor];
	}

	get decisions(): ReadonlyMap<string, DecisionRecord> {
		return this.session.decisions;
	}

	get done(): boolean {
		return this.complete && this.list.length > 0 && this.cursor >= this.list.length;
	}

	/** Metadata for the photo at the cursor, once it has been read. */
	get currentMeta(): ItemMeta | undefined {
		void this.metaVersion;
		const item = this.current;
		return item && this.cache?.meta(item.id);
	}

	get pace(): number {
		return pace(this.recent);
	}

	/** Which picture of the current item is on screen. */
	get variant(): Variant | undefined {
		const item = this.current;
		if (!item) return undefined;
		return this.showRaw && item.raw ? 'raw' : primaryVariant(item);
	}

	async pick(): Promise<void> {
		const path = await this.api.pickFolder();
		if (path) await this.open(path);
	}

	async open(path: string): Promise<void> {
		this.cache?.dispose();
		this.cache = undefined;
		this.status = { kind: 'loading', path };
		this.showStats = false;
		const [result, settings] = await Promise.all([this.api.openFolder(path), this.api.settings()]);
		if (!result.ok) {
			this.#early = [];
			this.status = { kind: 'error', path: result.path, reason: result.reason };
			return;
		}
		const { folder } = result;
		if (folder.setAside) {
			toast("Couldn't read this folder's saved decisions, so it's starting fresh.");
		}
		this.#others = noOthers;
		this.#otherStats = undefined;
		this.streak = 0;
		this.sessionCulls = 0;
		this.sessionUndos = 0;
		this.recent = [];
		this.settings = settings;
		this.#othersLoading = undefined;
		this.#load(folder);
	}

	/**
	 * Reads every other folder's counts, once per open. They only feed achievements, so this
	 * waits for the first photo to paint.
	 */
	#loadOthers(): Promise<void> {
		this.#othersLoading ??= this.#readOthers(this.folderPath);
		return this.#othersLoading;
	}

	async #readOthers(path: string | undefined): Promise<void> {
		const totals = await this.api.folderTotals();
		if (this.folderPath !== path) return;
		const others = { ...noOthers };
		for (const { path: other, itemCount, counts } of totals) {
			if (other === path) continue;
			const decided = counts.hot + counts.not + counts.super;
			others.decided += decided;
			others.supers += counts.super;
			if (itemCount > 0 && decided >= itemCount) others.finished++;
		}
		this.#others = others;
	}

	/** Fills in the metadata the open left out of the decisions. Stats need it; nothing else does. */
	#loadMeta(): Promise<void> {
		this.#metaLoading ??= this.#readMeta(this.folderPath, this.session);
		return this.#metaLoading;
	}

	async #readMeta(path: string | undefined, session: Session): Promise<void> {
		if (!path) return;
		const text = await this.api.decisionMeta(path).catch((error: unknown) => {
			// Another folder opened meanwhile, and main no longer has this one.
			if (this.session === session) throw error;
		});
		if (!text || this.session !== session) return;
		session.addMetas(JSON.parse(text) as [string, ItemMeta][]);
		// Folds the stats now, after the first paint, not when stats open.
		void session.stats;
	}

	/**
	 * Takes in photos from the next part of the folder as it's listed. The photo on screen stays
	 * on screen; one whose part came first and was all decided gives way to the first undecided.
	 */
	folderItems(batch: FolderItems): void {
		if (this.status.kind === 'loading') {
			this.#early.push(batch);
			return;
		}
		if (batch.path !== this.folderPath) return;
		this.complete = batch.complete;
		if (batch.items.length === 0) return;
		const here = this.current?.id;
		const listed =
			this.filter === 'all' ? batch.items : filterItems(batch.items, this.session, this.filter);
		this.items = mergeItems(this.items, batch.items);
		this.list = this.filter === 'all' ? this.items : mergeItems(this.list, listed);
		this.session.addToList(listed);
		const index = here === undefined ? -1 : this.list.findIndex((item) => item.id === here);
		this.cursor = index === -1 ? resumeCursor(this.list, this.session) : index;
		this.#refocus();
	}

	/** Shows a folder's photos and decisions, starting at the first undecided photo. */
	#load(folder: FolderView): void {
		this.cache?.dispose();
		this.complete = folder.complete;
		this.items = folder.items;
		this.filter = 'all';
		this.list = folder.items;
		const session = new Session(fromColumns(folder.decisions));
		this.#metaLoading = undefined;
		session.setList(folder.items);
		this.session = session;
		this.cursor = resumeCursor(folder.items, session);
		this.exported = folder.exported;
		this.canUndoMove = folder.canUndoMove;
		this.cache = new ImageCache({
			api: this.api,
			folder: folder.path,
			settings: this.settings.prefetch,
			onChange: () => this.version++,
			onMeta: (id) => {
				this.metaVersion++;
				const meta = this.cache?.meta(id);
				if (meta) session.addMeta(id, meta);
			},
			box: this.box,
			concurrency: 4,
			decode: decoders.decode,
			maxBytes
		});
		this.status = { kind: 'ready', path: folder.path };
		this.#firstShown = false;
		if (!this.current) this.#shown();
		this.#refocus();
		for (const batch of this.#early.splice(0))
			if ('items' in batch) this.folderItems(batch);
			else this.folderChanged(batch);
	}

	/**
	 * Takes in photos added to, removed from or changed in the folder outside the app. The photo on
	 * screen stays on screen; a filtered list drops what's gone and gains new matches.
	 */
	folderChanged(changes: FolderChanges): void {
		if (this.status.kind === 'loading') {
			this.#early.push(changes);
			return;
		}
		if (changes.path !== this.folderPath) return;
		const here = this.current?.id;
		const listed =
			this.filter === 'all' ? changes.added : filterItems(changes.added, this.session, this.filter);
		this.items = applyChanges(this.items, changes);
		this.list =
			this.filter === 'all' ? this.items : applyChanges(this.list, { ...changes, added: listed });
		this.session.removeFromList(changes.removed);
		this.session.addToList(listed);
		const index = here === undefined ? -1 : this.list.findIndex((item) => item.id === here);
		this.cursor = index === -1 ? Math.min(this.cursor, this.list.length) : index;
		this.cache?.forget(changes);
		this.#refocus();
	}

	choose(decision: Decision, keyTime: number): void {
		const item = this.current;
		const path = this.folderPath;
		if (!item || !path || this.showStats) return;
		const now = Date.now();
		const record = { decision, at: now, ms: Math.round(performance.now() - this.#shownAt) };
		const meta = this.cache?.meta(item.id) ?? {};
		const before = this.session.peek(item.id);
		this.session.decide(item.id, { ...record, meta }, this.cursor);
		this.cursor++;
		this.#save(path, item.id, record, before);
		this.streak++;
		this.sessionCulls++;
		if (decision === 'super') this.supers++;
		this.recent = [...this.recent, now].slice(-paceWindow);
		this.lastActive = now;
		this.#expectPaint(keyTime);
		this.#refocus();
		this.api.log({
			cull: { decision, item: item.id, cursor: this.cursor, streak: this.streak, ms: record.ms }
		});
		// Hiding the hint and toasting new achievements wait until the next photo is on screen, so
		// they never slow it down.
		this.whenPainted(() => {
			if (!this.settings.hintSeen) void this.#saveSettings({ hintSeen: true });
			const started = performance.now();
			this.#checkAchievements();
			this.achievementMs.push(performance.now() - started);
			if (this.achievementMs.length > 200) this.achievementMs.shift();
		});
	}

	undo(keyTime: number): void {
		const path = this.folderPath;
		if (!path || this.showStats) return;
		const undid = this.session.undoLast();
		if (!undid) return;
		const { reverted, undone } = undid;
		this.cursor = reverted.cursor;
		const restored = reverted.previous;
		this.#save(
			path,
			reverted.id,
			restored ? { decision: restored.decision, at: restored.at, ms: restored.ms } : null,
			undone
		);
		this.streak = 0;
		this.sessionUndos++;
		this.lastActive = Date.now();
		this.#expectPaint(keyTime);
		this.#refocus();
		this.api.log({ undo: { item: reverted.id, cursor: this.cursor } });
	}

	/**
	 * Saves the decision now on screen for `id`. One that can't be saved is taken back, so the
	 * screen never shows a decision the disk doesn't have. Main logs why.
	 */
	#save(
		path: string,
		id: string,
		record: Omit<DecisionRecord, 'meta'> | null,
		before: DecisionRecord | undefined
	): void {
		const unsaved = this.session.peek(id);
		this.api.decide(path, id, record).catch(() => {
			if (this.folderPath !== path || !this.session.takeBack(id, unsaved, before)) return;
			toast.error("Couldn't save that decision. Try again.");
		});
	}

	setFilter(filter: Filter): void {
		if (!this.folderPath) return;
		this.filter = filter;
		this.list = filterItems(this.items, this.session, filter);
		this.session.setList(this.list);
		// Undo would land on photos that may not be in the new list.
		this.session.undo.length = 0;
		this.cursor = 0;
		this.showStats = false;
		this.#refocus();
	}

	holdRaw(down: boolean, keyTime: number): void {
		if (this.showRaw === down) return;
		this.showRaw = down;
		if (this.current?.raw) this.#expectPaint(keyTime);
		this.#refocus();
	}

	async exportRatings(): Promise<ExportResult | undefined> {
		const path = this.folderPath;
		if (!path) return undefined;
		this.confirmExport = false;
		const id = toast.loading('Exporting ratings');
		const off = this.api.onExportProgress((done, total) =>
			toast.loading(`Exporting ratings: ${done} of ${total}`, { id })
		);
		let result: ExportResult;
		try {
			result = await this.api.exportRatings(path);
		} catch (error) {
			toast.dismiss(id);
			throw error;
		} finally {
			off();
		}
		this.exported = result.written;
		const total = result.written + result.cleared;
		if (result.failed.length > 0) {
			toast.error(
				`Couldn't export ratings for ${result.failed.length} of ${total + result.failed.length} photos. Check that the folder isn't read-only.`,
				{ id }
			);
		} else {
			toast.success(`Exported ratings for ${total} photo${total === 1 ? '' : 's'}`, { id });
		}
		return result;
	}

	/**
	 * Plans moving decided photos into their folders and opens the dialog to confirm it. Without
	 * `folders`, main picks this folder's names.
	 */
	async previewMove(folders?: MoveFolders): Promise<void> {
		const path = this.folderPath;
		if (!path) return;
		const preview = await this.api.previewMove(path, folders);
		this.moveFolders = preview.folders;
		this.move = { step: 'plan', preview };
	}

	/** Moves the planned photos (or, with `back`, puts the last move back) and shows the outcome. */
	async runMove(back = false): Promise<void> {
		const path = this.folderPath;
		if (!path) return;
		this.move = { step: 'moving', done: 0, total: 0, undo: back };
		const off = this.api.onMoveProgress((done, total) => {
			if (this.move?.step === 'moving') this.move = { step: 'moving', done, total, undo: back };
		});
		try {
			const result = await (back ? this.api.undoMove(path) : this.api.move(path));
			this.#load(result.folder);
			this.move = { step: 'result', result, undo: back };
			this.api.log({ move: { undo: back, moved: result.moved, skipped: result.skipped.length } });
		} catch (error) {
			this.move = undefined;
			toast.error(back ? "Couldn't undo the move" : "Couldn't move the photos", {
				description: moveFailure(error)
			});
		} finally {
			off();
		}
	}

	/**
	 * Renames one decision folder in the dialog. A name that will do is saved for later moves and
	 * planned with at once.
	 */
	setMoveFolder(decision: Decision, name: string): void {
		this.moveFolders = { ...this.moveFolders, [decision]: name };
		if (!validFolderName(name)) return;
		void this.#saveSettings({ moveFolders: { ...this.settings.moveFolders, [decision]: name } });
		if (Object.values(this.moveFolders).every(validFolderName))
			void this.previewMove(this.moveFolders);
	}

	/**
	 * Once a folder's first photo is on screen, or it has none: what waited for it can come.
	 * Main lists the rest of the folder, and the work here waits for the frame to go out.
	 */
	#shown(): void {
		this.#firstShown = true;
		if (this.folderPath) this.api.shown(this.folderPath);
		this.whenPainted(() => void Promise.all([this.#loadOthers(), this.#loadMeta()]));
	}

	/**
	 * Called by the view once whatever is at the cursor is on screen. `drew` says whether the
	 * picture was drawn in this frame, rather than drawn ahead and swapped in.
	 */
	painted(id: string, drewPicture: boolean, drew = false): void {
		const pending = this.#pendingPaint;
		if (!drewPicture && pending?.preloaded && pending.id === id) this.blankFrames++;
		if (drewPicture && !this.#firstShown) this.#shown();
		if (!pending || pending.id !== id || !drewPicture) return;
		this.#pendingPaint = undefined;
		pending.drew = drew;
		this.#shownAt = performance.now();
		// The frame with this draw goes out right after the next animation frame callback; a
		// message posted from that callback runs once it has.
		requestAnimationFrame(() => {
			const channel = new MessageChannel();
			channel.port1.addEventListener('message', () => this.#recordPaint(pending), { once: true });
			channel.port1.start();
			channel.port2.postMessage(undefined);
		});
	}

	/**
	 * Runs `work` once the photo a key press asked for is on screen and timed, or after the next
	 * frame when nothing is waiting to paint. Anything that changes the screen besides the photo
	 * goes through here, so it never lands in the photo's frame.
	 */
	whenPainted(work: () => void): void {
		if (this.#pendingPaint || this.#timing) {
			this.#afterPaint.push(work);
			return;
		}
		requestAnimationFrame(() => setTimeout(work, 0));
	}

	#recordPaint(pending: PendingPaint): void {
		if (this.#timing === pending) this.#timing = undefined;
		const { id, start, preloaded, isolated, drew = false } = pending;
		const ms = Math.round((performance.now() - start) * 10) / 10;
		this.paints = [
			...this.paints,
			{ seq: ++this.#paintCount, id, start, ms, preloaded, isolated, drew }
		].slice(-200);
		this.api.log({ paint: { item: id, ms, preloaded, isolated, drew } });
		if (this.#timing || this.#pendingPaint) return;
		for (const work of this.#afterPaint.splice(0)) setTimeout(work, 0);
	}

	/** Stats for the open folder, if any, and for every folder. */
	async stats(): Promise<{ folder?: Stats; all: Stats }> {
		if (!this.folderPath) {
			const records = await this.api.allRecords();
			return { all: computeStats(records.flatMap((other) => Object.values(other.decisions))) };
		}
		this.#otherStats ??= this.api.allRecords(this.folderPath).then((records) => {
			const tally = new StatsTally();
			for (const other of records)
				for (const record of Object.values(other.decisions)) tally.add(record);
			return tally;
		});
		const [others] = await Promise.all([this.#otherStats, this.#loadMeta()]);
		const { stats } = this.session;
		return { folder: stats.stats(), all: stats.stats([others]) };
	}

	#expectPaint(keyTime: number): void {
		const item = this.current;
		const variant = this.variant;
		if (!item || !variant) {
			this.#pendingPaint = undefined;
			this.#timing = undefined;
			return;
		}
		const preloaded = this.cache?.get(item.id, variant)?.state === 'ready';
		// A key landing before the last one's frame is out shares that frame's work, so neither is
		// isolated. A paint that was never drawn isn't waiting on a frame and doesn't count.
		const sharing = this.#timing !== undefined && this.#timing !== this.#pendingPaint;
		if (sharing && this.#timing) this.#timing.isolated = false;
		this.#pendingPaint = { start: keyTime, id: item.id, preloaded, isolated: !sharing };
		this.#timing = this.#pendingPaint;
	}

	#refocus(): void {
		this.cache?.focus(this.list, this.cursor, this.showRaw);
		if (!this.#pendingPaint) this.#shownAt = performance.now();
	}

	async #saveSettings(patch: Partial<Settings>): Promise<void> {
		// Applied locally first so a second check before the save lands sees it.
		this.settings = { ...this.settings, ...patch };
		await this.api.saveSettings(patch);
	}

	#metrics(): Metrics {
		const { size } = this.session.decisions;
		const finishedHere = this.items.length > 0 && size >= this.items.length;
		return {
			totalCulls: this.#others.decided + size,
			totalSupers: this.#others.supers + this.session.count('super'),
			foldersFinished: this.#others.finished + Number(finishedHere),
			sessionCulls: this.sessionCulls,
			sessionUndos: this.sessionUndos,
			sessionUndoRate: this.sessionCulls === 0 ? 0 : this.sessionUndos / this.sessionCulls,
			sessionPace: this.pace
		};
	}

	#checkAchievements(): void {
		const unlocked = this.settings.achievements ?? {};
		const fresh = newlyUnlocked(this.achievements, this.#metrics(), unlocked);
		if (fresh.length === 0) return;
		const today = new Date().toISOString();
		const achievements = {
			...unlocked,
			...Object.fromEntries(fresh.map((item) => [item.id, today]))
		};
		void this.#saveSettings({ achievements });
		for (const achievement of fresh) {
			toast(achievement.title, { description: achievement.description, duration: 2500 });
			this.api.log({ achievement: { id: achievement.id } });
		}
	}
}
