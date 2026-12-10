export type Decision = 'hot' | 'not' | 'super';

/** Subfolder of the open folder that each decision's photos move into. */
export type MoveFolders = Record<Decision, string>;

/** One photo as the photographer sees it: a JPEG, a RAW, or a pair sharing a basename. */
export interface Item {
	/** Lowercased path without extension, relative to the open folder, like `dcim/100msdcf/dsc_0001`. */
	id: string;
	/** Basename as it appears on disk, for display. */
	name: string;
	/** Paths relative to the open folder, `/`-separated. */
	jpeg?: string;
	raw?: string;
	/** Other files of this photo, like its .xmp or .THM, which move with it. */
	sidecars?: string[];
}

/** What the overlay shows and the stats break down by. Every field is optional: files lie. */
export interface ItemMeta {
	camera?: string;
	lens?: string;
	focalLength?: number;
	aperture?: number;
	shutter?: string;
	iso?: number;
	capturedAt?: string;
	width?: number;
	height?: number;
	jpegBytes?: number;
	rawBytes?: number;
}

export interface ImageSource {
	url: string;
	/** Display size after EXIF orientation, when known. */
	width?: number;
	height?: number;
	/** An EXIF orientation to turn the picture by when drawing it, one it doesn't carry itself. */
	orientation?: number;
}

/** What the window needs to show an item's JPEG, worked out without exiftool. */
export interface Prepared {
	id: string;
	jpeg?: ImageSource;
	/** Why there's no JPEG to show, when there should be. */
	error?: string;
}

export interface DecisionRecord {
	decision: Decision;
	/** Epoch ms when decided. */
	at: number;
	/** Time spent looking at the photo before deciding. */
	ms: number;
	meta: ItemMeta;
}

export type Decisions = Record<string, DecisionRecord>;

export interface FolderSnapshot {
	path: string;
	items: Item[];
	decisions: Decisions;
	/** Sidecars written by earlier exports, which a later export may need to reset. */
	exported: number;
	/** Whether the last move into decision folders can be undone. */
	canUndoMove: boolean;
	/** Set when the saved decisions couldn't be read and were put aside. */
	setAside?: boolean;
	/** Whether every photo is in `items`; the rest arrive as `FolderItems` while it's listed. */
	complete: boolean;
}

/** Photos from the next part of a folder being listed, to merge in with `mergeItems`. */
export interface FolderItems {
	path: string;
	items: Item[];
	/** Set on the last part, once the whole folder is listed. */
	complete: boolean;
}

export type OpenResult =
	| { ok: true; folder: FolderSnapshot }
	| { ok: false; path: string; reason: string };

export interface PrefetchSettings {
	ahead: number;
	behind: number;
	/** RAW previews decoded in memory within this distance; the rest stay on disk until needed. */
	rawAhead: number;
	rawBehind: number;
}

export interface Settings {
	hintSeen: boolean;
	lastFolder?: string;
	prefetch: PrefetchSettings;
	/** Achievement id to the ISO date it unlocked. */
	achievements: Record<string, string>;
	/** Subfolder each decision's photos move into. */
	moveFolders: MoveFolders;
}

export interface ExportResult {
	written: number;
	cleared: number;
	failed: { name: string; reason: string }[];
}

/** What moving photos into decision folders would do, shown before anything moves. */
export interface MovePreview {
	summary: Record<Decision, { photos: number; bytes: number }>;
	skipped: { name: string; reason: string }[];
	inPlace: number;
	undecided: number;
}

export interface MoveResult {
	moved: number;
	/** Photos left where they were, each with why. */
	skipped: { name: string; reason: string }[];
	folder: FolderSnapshot;
}

/** Something to tell the user once, like a move a crash cut off being finished. */
export interface Notice {
	message: string;
}

export interface FolderRecords {
	path: string;
	itemCount: number;
	decisions: Decisions;
}

/** A folder's decision counts, without the records, for achievements. */
export interface FolderTotals {
	path: string;
	itemCount: number;
	counts: Record<Decision, number>;
}

export type MenuAction =
	| 'open'
	| 'export'
	| 'move'
	| 'undo-move'
	| 'stats'
	| 'undo'
	| `filter:${Filter}`;

export type Filter = 'all' | 'undecided' | Decision;

/** The bridge the preload script exposes as `window.swipe`. */
export interface SwipeApi {
	pickFolder(): Promise<string | undefined>;
	openFolder(path: string): Promise<OpenResult>;
	prepare(folder: string, id: string): Promise<Prepared>;
	/** An item's RAW preview; null when the RAW has none. */
	rawPreview(folder: string, id: string): Promise<ImageSource | null>;
	meta(folder: string, id: string): Promise<ItemMeta>;
	/** Which items exiftool should read first: the prefetch window, from the cursor out. */
	focus(folder: string, ids: string[]): void;
	decide(folder: string, id: string, record: Omit<DecisionRecord, 'meta'> | null): Promise<void>;
	exportRatings(folder: string): Promise<ExportResult>;
	previewMove(folder: string, folders: MoveFolders): Promise<MovePreview>;
	move(folder: string): Promise<MoveResult>;
	undoMove(folder: string): Promise<MoveResult>;
	notices(): Promise<Notice[]>;
	/** Every folder's records but `except`'s. Reads every decision ever made, so only stats asks. */
	allRecords(except?: string): Promise<FolderRecords[]>;
	folderTotals(): Promise<FolderTotals[]>;
	settings(): Promise<Settings>;
	saveSettings(patch: Partial<Settings>): Promise<Settings>;
	log(event: Record<string, unknown>): void;
	pathForFile(file: File): string;
	onMenu(listener: (action: MenuAction) => void): () => void;
	onOpenPath(listener: (path: string) => void): () => void;
	onFolderChanged(listener: (items: Item[]) => void): () => void;
	onFolderItems(listener: (batch: FolderItems) => void): () => void;
	onMoveProgress(listener: (done: number, total: number) => void): () => void;
	harness: boolean;
}
