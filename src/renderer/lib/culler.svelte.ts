import { toast } from 'svelte-sonner';
import { newlyUnlocked, type Achievement, type Metrics } from '../../shared/achievements.ts';
import type { Paint } from '../../shared/harness.ts';
import {
	decide,
	filterItems,
	own,
	resumeCursor,
	takeBack,
	undo,
	type Session
} from '../../shared/session.ts';
import { mergeItems } from '../../shared/pairing.ts';
import { pace } from '../../shared/stats.ts';
import type {
	Decision,
	DecisionRecord,
	Decisions,
	ExportResult,
	Filter,
	FolderItems,
	FolderRecords,
	FolderSnapshot,
	Item,
	ItemMeta,
	MovePreview,
	MoveResult,
	Settings,
	SwipeApi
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

/** Decisions per minute are measured over this many recent decisions. */
const paceWindow = 20;

/** One pool for the window's life, so opening a folder doesn't start new workers. */
const decode = decoderPool(4);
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
	session = $state.raw<Session>({ decisions: {}, undo: [], cursor: 0 });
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
		| { step: 'moving'; done: number; total: number }
		| { step: 'result'; result: MoveResult; undo: boolean }
		| undefined
	>();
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
	/** Frames where the photo at the cursor had been decoded yet nothing was drawn. */
	blankFrames = $state(0);
	cache: ImageCache | undefined;
	/** Whether every photo of the folder is in `items`; the rest arrive while it's listed. */
	complete = $state(true);
	/** Parts of a folder that arrived before the folder itself was shown. */
	#early: FolderItems[] = [];
	#others: FolderRecords[] = [];
	#othersLoading: Promise<void> | undefined;
	/** Totals from every other folder, counted once per open instead of on every key. */
	#otherTotals = { culls: 0, supers: 0, finished: 0 };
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

	get folderPath(): string | undefined {
		return this.status.kind === 'ready' ? this.status.path : undefined;
	}

	get folderName(): string {
		return this.status.kind === 'start' ? '' : folderName(this.status.path);
	}

	get cursor(): number {
		return this.session.cursor;
	}

	get current(): Item | undefined {
		return this.list[this.session.cursor];
	}

	get decisions(): Decisions {
		return this.session.decisions;
	}

	get done(): boolean {
		return this.complete && this.list.length > 0 && this.session.cursor >= this.list.length;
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
			toast("This folder's saved decisions couldn't be read, so they were set aside.");
		}
		this.#others = [];
		this.#otherTotals = { culls: 0, supers: 0, finished: 0 };
		this.streak = 0;
		this.sessionCulls = 0;
		this.sessionUndos = 0;
		this.recent = [];
		this.settings = settings;
		this.#othersLoading = undefined;
		this.#load(folder);
	}

	/**
	 * Reads every other folder's decisions, once per open. They only feed stats and achievements,
	 * so this waits for the first photo to paint, or for stats to open.
	 */
	#loadOthers(): Promise<void> {
		this.#othersLoading ??= this.#readOthers(this.folderPath);
		return this.#othersLoading;
	}

	async #readOthers(path: string | undefined): Promise<void> {
		const records = await this.api.allRecords();
		if (this.folderPath !== path) return;
		this.#others = records.filter((record) => record.path !== path);
		for (const other of this.#others) {
			const decisions = Object.values(other.decisions);
			this.#otherTotals.culls += decisions.length;
			this.#otherTotals.supers += decisions.filter((record) => record.decision === 'super').length;
			if (other.itemCount > 0 && decisions.length >= other.itemCount) this.#otherTotals.finished++;
		}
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
		this.items = mergeItems(this.items, batch.items);
		this.list =
			this.filter === 'all'
				? this.items
				: mergeItems(this.list, filterItems(batch.items, this.session.decisions, this.filter));
		const index = here === undefined ? -1 : this.list.findIndex((item) => item.id === here);
		const cursor = index === -1 ? resumeCursor(this.list, this.session.decisions) : index;
		this.session = { ...this.session, cursor };
		this.#refocus();
	}

	/** Shows a folder's photos and decisions, starting at the first undecided photo. */
	#load(folder: FolderSnapshot): void {
		this.cache?.dispose();
		this.complete = folder.complete;
		this.items = folder.items;
		this.filter = 'all';
		this.list = folder.items;
		this.session = {
			decisions: folder.decisions,
			undo: [],
			cursor: resumeCursor(folder.items, folder.decisions)
		};
		this.exported = folder.exported;
		this.canUndoMove = folder.canUndoMove;
		this.cache = new ImageCache({
			api: this.api,
			folder: folder.path,
			settings: this.settings.prefetch,
			onChange: () => this.version++,
			onMeta: () => this.metaVersion++,
			box: this.box,
			concurrency: 4,
			decode,
			maxBytes
		});
		this.status = { kind: 'ready', path: folder.path };
		this.#refocus();
		for (const batch of this.#early.splice(0)) this.folderItems(batch);
	}

	/**
	 * Takes in files added to or removed from the folder outside the app. The photo on screen
	 * stays on screen; a filtered list keeps its order, drops what's gone and gains new matches.
	 */
	folderChanged(items: Item[]): void {
		if (!this.folderPath) return;
		const here = this.current?.id;
		const byId = new Map(items.map((item) => [item.id, item]));
		const known = new Set(this.items.map((item) => item.id));
		const added = items.filter((item) => !known.has(item.id));
		this.items = items;
		this.list =
			this.filter === 'all'
				? items
				: [
						...this.list.flatMap((item) => byId.get(item.id) ?? []),
						...filterItems(added, this.session.decisions, this.filter)
					];
		const index = here === undefined ? -1 : this.list.findIndex((item) => item.id === here);
		const cursor = index === -1 ? Math.min(this.session.cursor, this.list.length) : index;
		this.session = { ...this.session, cursor };
		this.cache?.forget(items);
		this.#refocus();
	}

	choose(decision: Decision, keyTime: number): void {
		const item = this.current;
		const path = this.folderPath;
		if (!item || !path || this.showStats) return;
		const now = Date.now();
		const record = { decision, at: now, ms: Math.round(performance.now() - this.#shownAt) };
		const meta = this.cache?.meta(item.id) ?? {};
		const before = own(this.session.decisions, item.id);
		this.session = decide(this.session, item.id, { ...record, meta });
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
			this.#checkAchievements();
		});
	}

	undo(keyTime: number): void {
		const path = this.folderPath;
		if (!path || this.showStats) return;
		const { session, reverted } = undo(this.session);
		if (!reverted) return;
		const before = own(this.session.decisions, reverted.id);
		this.session = session;
		const restored = own(session.decisions, reverted.id);
		this.#save(
			path,
			reverted.id,
			restored ? { decision: restored.decision, at: restored.at, ms: restored.ms } : null,
			before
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
		const unsaved = own(this.session.decisions, id);
		this.api.decide(path, id, record).catch(() => {
			if (this.folderPath !== path) return;
			const session = takeBack(this.session, id, unsaved, before);
			if (session === this.session) return;
			this.session = session;
			toast.error("Couldn't save a decision, so it was taken back");
		});
	}

	setFilter(filter: Filter): void {
		if (!this.folderPath) return;
		this.filter = filter;
		this.list = filterItems(this.items, this.session.decisions, filter);
		this.session = { ...this.session, undo: [], cursor: 0 };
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
		const result = await this.api.exportRatings(path);
		this.exported = result.written;
		const total = result.written + result.cleared;
		if (result.failed.length > 0) {
			toast.error(
				`Couldn't write ${result.failed.length} of ${total + result.failed.length} sidecars`
			);
		} else {
			toast.success(`Wrote ${total} sidecar${total === 1 ? '' : 's'}`);
		}
		return result;
	}

	/** Plans moving decided photos into their folders and opens the dialog to confirm it. */
	async previewMove(): Promise<void> {
		const path = this.folderPath;
		if (!path) return;
		const preview = await this.api.previewMove(path, this.settings.moveFolders);
		this.move = { step: 'plan', preview };
	}

	/** Moves the planned photos (or, with `back`, puts the last move back) and shows the outcome. */
	async runMove(back = false): Promise<void> {
		const path = this.folderPath;
		if (!path) return;
		this.move = { step: 'moving', done: 0, total: 0 };
		const off = this.api.onMoveProgress((done, total) => {
			if (this.move?.step === 'moving') this.move = { step: 'moving', done, total };
		});
		try {
			const result = await (back ? this.api.undoMove(path) : this.api.move(path));
			this.#load(result.folder);
			this.move = { step: 'result', result, undo: back };
			this.api.log({ move: { undo: back, moved: result.moved, skipped: result.skipped.length } });
		} catch (error) {
			this.move = undefined;
			toast.error(back ? "Couldn't undo the move" : "Couldn't move the photos", {
				description: error instanceof Error ? error.message : String(error)
			});
		} finally {
			off();
		}
	}

	/** Saves new names for the decision folders. */
	setMoveFolder(decision: Decision, name: string): void {
		void this.#saveSettings({ moveFolders: { ...this.settings.moveFolders, [decision]: name } });
	}

	/**
	 * Called by the view once whatever is at the cursor is on screen. `drew` says whether the
	 * picture was drawn in this frame, rather than drawn ahead and swapped in.
	 */
	painted(id: string, drewPicture: boolean, drew = false): void {
		const pending = this.#pendingPaint;
		if (!drewPicture && pending?.preloaded && pending.id === id) this.blankFrames++;
		if (drewPicture && !this.#othersLoading) this.whenPainted(() => void this.#loadOthers());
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

	async allRecords(): Promise<FolderRecords[]> {
		const path = this.folderPath;
		if (!path) return this.#others;
		await this.#loadOthers();
		// A photo decided before its metadata was read gets it now that it's known.
		const decisions = Object.fromEntries(
			Object.entries(this.session.decisions).map(([id, record]) => {
				const meta = Object.keys(record.meta).length > 0 ? record.meta : this.cache?.meta(id);
				return [id, meta ? { ...record, meta } : record];
			})
		);
		return [...this.#others, { path, itemCount: this.items.length, decisions }];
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
		this.cache?.focus(this.list, this.session.cursor, this.showRaw);
		if (!this.#pendingPaint) this.#shownAt = performance.now();
	}

	async #saveSettings(patch: Partial<Settings>): Promise<void> {
		// Applied locally first so a second check before the save lands sees it.
		this.settings = { ...this.settings, ...patch };
		await this.api.saveSettings(patch);
	}

	#metrics(): Metrics {
		const decisions = Object.values(this.session.decisions);
		const finishedHere = this.items.length > 0 && decisions.length >= this.items.length;
		return {
			totalCulls: this.#otherTotals.culls + decisions.length,
			totalSupers:
				this.#otherTotals.supers + decisions.filter((record) => record.decision === 'super').length,
			foldersFinished: this.#otherTotals.finished + Number(finishedHere),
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
