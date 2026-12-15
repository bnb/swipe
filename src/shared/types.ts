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

/**
 * Where a picture's bytes come from: a photo in the open folder, or a RAW preview in the cache, by
 * absolute path. The folder index process serves both; see `src/main/index/files.ts`.
 */
export type PictureFile = { photo: string } | { preview: string };

/** What a decode worker asks the folder index process for, on its own port. */
export type FileRequest = { id: number } & PictureFile;

/** The answer: the file's bytes, or why not. */
export type FileReply =
	| { id: number; bytes: Uint8Array<ArrayBuffer> }
	| { id: number; error: string };

/**
 * What the page posts to its own window, with one end of a new channel, for the preload to hand to
 * main: MessagePorts can't cross the context bridge.
 */
export const filesPortMessage = 'swipe:files-port';

export interface ImageSource {
	file: PictureFile;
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

/**
 * A folder as the window gets it: decisions without metadata, so the first photo shows sooner.
 * The metadata follows through `decisionMeta`.
 */
export interface FolderView {
	path: string;
	items: Item[];
	decisions: DecisionColumns;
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

/** Photos that came, went or changed files, to take in with `applyChanges`. */
export interface ItemChanges {
	/** In list order. */
	added: Item[];
	/** Ids. */
	removed: string[];
	changed: Item[];
}

/** What changed in the open folder from outside the app. */
export interface FolderChanges extends ItemChanges {
	path: string;
}

/**
 * A folder's decisions without their metadata, as parallel arrays in no particular order. A few
 * arrays cross IPC and the context bridge as a few copies, where 45,000 records would be 45,000.
 */
export interface DecisionColumns {
	ids: string[];
	/** Each decision's index in `decisionKinds`. */
	decisions: Uint8Array;
	at: Float64Array;
	ms: Float64Array;
}

export type OpenResult =
	| { ok: true; folder: FolderView }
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
	/** The folder names this preview used, picked for the folder unless the dialog sent its own. */
	folders: MoveFolders;
	summary: Record<Decision, { photos: number; bytes: number }>;
	skipped: { name: string; reason: string }[];
	inPlace: number;
	undecided: number;
}

export interface MoveResult {
	moved: number;
	/** Photos left where they were, each with why. */
	skipped: { name: string; reason: string }[];
	folder: FolderView;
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
	| 'info'
	| `decide:${Decision}`
	| `filter:${Filter}`;

export type Filter = 'all' | 'undecided' | Decision;

/** The bridge the preload script exposes as `window.swipe`. */
export interface SwipeApi {
	pickFolder(): Promise<string | undefined>;
	openFolder(path: string): Promise<OpenResult>;
	/** Says the folder's first photo is on screen, or that it has none, so the rest can be listed. */
	shown(folder: string): void;
	/** Metadata of the open folder's decisions, as JSON `[id, meta]` pairs. */
	decisionMeta(folder: string): Promise<string>;
	prepare(folder: string, id: string): Promise<Prepared>;
	/** An item's RAW preview; null when the RAW has none. */
	rawPreview(folder: string, id: string): Promise<ImageSource | null>;
	meta(folder: string, id: string): Promise<ItemMeta>;
	/** Which items exiftool should read first: the prefetch window, from the cursor out. */
	focus(folder: string, ids: string[]): void;
	decide(folder: string, id: string, record: Omit<DecisionRecord, 'meta'> | null): Promise<void>;
	exportRatings(folder: string): Promise<ExportResult>;
	/** Without `folders`, main picks the names for this folder. */
	previewMove(folder: string, folders?: MoveFolders): Promise<MovePreview>;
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
	onFolderChanged(listener: (changes: FolderChanges) => void): () => void;
	onFolderItems(listener: (batch: FolderItems) => void): () => void;
	/** The folder index process started again: every decode worker needs a new port to it. */
	onFilesReset(listener: () => void): () => void;
	onMoveProgress(listener: (done: number, total: number) => void): () => void;
	onExportProgress(listener: (done: number, total: number) => void): () => void;
	harness: boolean;
}
