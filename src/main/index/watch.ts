// Watching the open folder from the index process: one recursive `fs.watch` (FSEvents on macOS,
// ReadDirectoryChangesW on Windows), which needs no walk of its own. Each path it reports is
// looked at once, fed to the pairer, and only the photos that changed go out.
import { watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pairer } from '../../shared/pairing.ts';
import type { ItemChanges } from '../../shared/types.ts';
import { packageExtensions, walk } from './list.ts';

/** How long events gather before they're looked at, so a copy of many files goes out at once. */
export const gatherMs = 50;
/** How long a new file's size and time must hold, so a copy under way isn't read half done. */
export const settleMs = 150;

/**
 * Node's `fs.watch` as FolderWatch calls it. Tests pass one they drive instead: on a busy Mac,
 * FSEvents can take seconds to start listening and seconds more to deliver each change.
 */
export type StartWatch = (
	root: string,
	options: { recursive: true },
	listener: (event: string, name: string | null) => void
) => { close(): void; on(event: 'error', listener: (error: Error) => void): unknown };

/** What FolderWatch uses to hear changes and to wait for new files to settle; tests drive both. */
export interface WatchSeams {
	startWatch?: StartWatch;
	/** Waits between a new file's two size checks: `settleMs` in the app. */
	settle?: () => Promise<unknown>;
}

/**
 * Skipped as the listing skips them: hidden files and folders, and app libraries. A rename out of
 * the folder is reported as `../name`, so it's skipped too.
 */
const skipped = (path: string) =>
	path.split('/').some((part, index, parts) => {
		const folder = index < parts.length - 1;
		return part.startsWith('.') || (folder && packageExtensions.test(part));
	});

/** What one reported path holds now: its files, a folder to look under, or a file that went. */
interface Look {
	files: string[];
	folder: string | undefined;
	gone: string | undefined;
}

/**
 * A look with every field set, so all of a check's looks share one shape: after a move the index
 * process looks at every moved file, and looks of three shapes kept deoptimizing `#look` on a
 * wrong map.
 */
const newLook = (files: string[], folder?: string, gone?: string): Look => ({
	files,
	folder,
	gone
});

export class FolderWatch {
	readonly #root: string;
	readonly #pairer: Pairer;
	readonly #post: (changes: ItemChanges, heardAt?: number) => void;
	readonly #watcher: ReturnType<StartWatch>;
	readonly #settle: () => Promise<unknown>;
	/** Paths reported since they were last looked at, with when each was first heard of. */
	#reported = new Map<string, number>();
	#gathering: ReturnType<typeof setTimeout> | undefined;
	#started = false;
	/** One look at a time, so the pairer sees changes in order. */
	#work: Promise<void> = Promise.resolve();

	/**
	 * Starts watching `root` at once, but holds what it hears until `start`, so files that change
	 * while the folder is listed are looked at again after.
	 */
	constructor(
		root: string,
		pairer: Pairer,
		post: (changes: ItemChanges, heardAt?: number) => void,
		failed: (error: Error) => void,
		{ startWatch = watch, settle = () => sleep(settleMs) }: WatchSeams = {}
	) {
		this.#root = root;
		this.#settle = settle;
		this.#pairer = pairer;
		this.#post = post;
		this.#watcher = startWatch(root, { recursive: true }, (_event, name) => {
			const path = name?.replaceAll(sep, '/');
			if (path === undefined || skipped(path)) return;
			if (!this.#reported.has(path)) this.#reported.set(path, Date.now());
			this.#gather();
		});
		this.#watcher.on('error', failed);
	}

	/** The pairer holds the whole listing: changes go out from now on. */
	start(): void {
		this.#started = true;
		this.#gather();
	}

	/**
	 * Looks at `paths` now, without waiting for new files to settle: the app's own moves, which
	 * it knows are done.
	 */
	check(paths: string[]): Promise<void> {
		return this.#queue(() => this.#look(paths));
	}

	close(): void {
		clearTimeout(this.#gathering);
		this.#watcher.close();
	}

	#gather(): void {
		if (!this.#started || this.#gathering || this.#reported.size === 0) return;
		this.#gathering = setTimeout(() => {
			this.#gathering = undefined;
			const paths = [...this.#reported.keys()];
			const heardAt = [...this.#reported.values()].reduce((first, at) => Math.min(first, at));
			this.#reported = new Map();
			void this.#queue(() => this.#look(paths, heardAt));
		}, gatherMs);
	}

	#queue(work: () => Promise<void>): Promise<void> {
		this.#work = this.#work.then(work);
		return this.#work;
	}

	/**
	 * Looks at `paths` and passes on what changed. Reported ones carry `heardAt`, when the first was
	 * heard of, and new files among them wait to settle; a check has neither.
	 */
	async #look(paths: string[], heardAt?: number): Promise<void> {
		// The folder itself going away isn't news: what was listed stays.
		if (!(await exists(this.#root))) return;
		const looked = await Promise.all(paths.map((path) => this.#lookAt(path)));
		const found = new Set(looked.flatMap((look) => look.files));
		const folders = new Set(looked.flatMap((look) => look.folder ?? []));
		const gone = looked.flatMap((look) => look.gone ?? []);
		// A folder that went or changed: whatever was listed under it and isn't there now is gone.
		if (folders.size > 0)
			for (const file of this.#pairer.files())
				if (!found.has(file) && [file, ...ancestors(file)].some((folder) => folders.has(folder)))
					gone.push(file);
		this.#pairer.remove(gone);
		const fresh = [...found].filter((path) => !this.#pairer.has(path));
		this.#pairer.add(heardAt === undefined ? fresh : await this.#settled(fresh, heardAt));
		const changes = this.#pairer.changes();
		if (changes.added.length + changes.removed.length + changes.changed.length > 0)
			this.#post(changes, heardAt);
	}

	/** What's at one reported path now: a file, a folder's files, or nothing. */
	async #lookAt(path: string): Promise<Look> {
		const info = await stat(join(this.#root, path)).catch(() => undefined);
		if (info?.isFile()) return newLook([path]);
		if (!info) return this.#pairer.has(path) ? newLook([], undefined, path) : newLook([], path);
		if (packageExtensions.test(path)) return newLook([], path);
		const files: string[] = [];
		try {
			for await (const part of walk(join(this.#root, path)))
				for (const file of part) if (!skipped(file)) files.push(`${path}/${file}`);
		} catch {
			// Gone while it was walked, or not a folder: it counts as gone.
		}
		return newLook(files, path);
	}

	/**
	 * New files whose size and time held for `settleMs`. The rest are still being written, and are
	 * looked at again shortly.
	 */
	async #settled(paths: string[], heardAt: number): Promise<string[]> {
		if (paths.length === 0) return paths;
		const sizes = () =>
			Promise.all(
				paths.map((path) =>
					stat(join(this.#root, path)).then(
						({ size, mtimeMs }) => `${size}:${mtimeMs}`,
						() => undefined
					)
				)
			);
		const before = await sizes();
		await this.#settle();
		const after = await sizes();
		const writing = paths.filter((_, index) => after[index] !== before[index]);
		for (const path of writing)
			this.#reported.set(path, Math.min(this.#reported.get(path) ?? heardAt, heardAt));
		this.#gather();
		return paths.filter((_, index) => after[index] !== undefined && after[index] === before[index]);
	}
}

/** The folders a path sits in, nearest first: `a/b/c.jpg` gives `a/b` and `a`. */
function ancestors(path: string): string[] {
	const folders: string[] = [];
	for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1))
		folders.push(path.slice(0, slash));
	return folders;
}

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false
	);
