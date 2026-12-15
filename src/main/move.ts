// Moves photos between folders so that a crash, a full disk or a name clash never loses or
// overwrites a file. Every move is planned into a journal first. Photos move in groups: the
// intent to move each one is synced before any of its files is placed, and its sources are
// only removed once its copies are in place and its commit is synced.
import { createHash, randomUUID } from 'node:crypto';
import { close, constants, createReadStream, fsync, open as openFile, write } from 'node:fs';
import {
	access,
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
	statfs,
	symlink,
	unlink,
	utimes
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import writeFileAtomic from 'write-file-atomic';
import type { PlannedMove } from '../shared/move-plan.ts';
import { confined } from './confine.ts';
import { listFiles } from './index/list.ts';
import { emit } from './log.ts';

export interface MoveBatch {
	id: string;
	kind: 'move' | 'undo';
	root: string;
	createdAt: string;
	/** For an undo, the batch it reverses. */
	undoes?: string;
	moves: PlannedMove[];
}

type JournalEvent =
	// The intent to place a photo's files. Older journals named one file; either way, every file of
	// the photo not logged as placed may have been cut off.
	| { move: number; placing: true | number }
	| { move: number; placed: number; how: 'link' | 'copy' | 'symlink' }
	| { move: number; commit: true }
	| { move: number; done: true }
	| { move: number; skipped: string; kind: 'collision' | 'changed' | 'failed' }
	| { finished: true; recovered?: { forward: number; back: number } };

export interface MoveOutcome {
	batch: string;
	moved: PlannedMove[];
	collisions: { name: string; reason: string }[];
	changed: { name: string; reason: string }[];
	failed: { name: string; reason: string }[];
}

/** File system calls the move makes, so tests can stand in a second volume. */
export interface MoveFs {
	link: (from: string, to: string) => Promise<void>;
	copyFile: (from: string, to: string, mode: number) => Promise<void>;
	/** The real statfs unless a test stands in a volume of another kind. */
	statfs?: (path: string) => Promise<{ type: number }>;
}

const defaultFs: MoveFs = { link, copyFile };

/**
 * Linux's magic numbers for FAT and exFAT volumes, which refuse hard links with EPERM, the same
 * error a locked file gives. Only on these is EPERM a reason to copy instead.
 */
const fatVolumes = new Set([0x4d44, 0x2011bab0]);

// The journal's log is a plain descriptor, not a FileHandle: one a crash test leaves open is
// just left open, as a killed app's is, where a FileHandle throws once it's collected.
const openLog = promisify(openFile);
const writeLog = promisify(write);
const syncLog = promisify(fsync);
const closeLog = promisify(close);

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** What the move dialog says for a file that couldn't move. The raw error, paths and all, is logged. */
const reasons = new Map([
	['EACCES', 'No permission to move it'],
	['EPERM', 'No permission to move it'],
	['EROFS', 'The disk is read-only'],
	['ENOSPC', 'The disk is full'],
	['EDQUOT', 'The disk is full'],
	['EXDEV', "Couldn't move it to the other disk"],
	['EEXIST', 'Something with that name is already there'],
	['ENOTDIR', 'A file is in the way of its folder'],
	['ENOENT', 'A file went missing'],
	['ENAMETOOLONG', 'The name is too long'],
	['EBUSY', 'A file is in use'],
	['EIO', "The disk couldn't be read"],
	['EMISMATCH', "The copy didn't match the original"]
]);
const reasonFor = (error: unknown) => reasons.get(errorCode(error) ?? '') ?? "Couldn't move it";

/** Lines of a plan or log written or read per slice, between which other work gets in. */
const sliceLines = 1000;

/** Photos whose steps share one sync, at most. */
const groupPhotos = 100;
/** How long a group places photos before it commits them, in ms, so a slow copy commits soon. */
const groupMs = 50;

/** SHA-256 of a file, or of its first `bytes`. */
async function hash(path: string, bytes = Infinity): Promise<string> {
	const digest = createHash('sha256');
	if (bytes > 0)
		for await (const chunk of createReadStream(path, { end: bytes - 1 }))
			digest.update(chunk as Buffer);
	return digest.digest('hex');
}

/** Whether `part` is the start of `whole`, byte for byte, as a copy cut off midway is. */
async function startOf(part: string, whole: string): Promise<boolean> {
	const [left, right] = await Promise.all([
		stat(part).catch(() => undefined),
		stat(whole).catch(() => undefined)
	]);
	if (!left?.isFile() || !right || left.size > right.size) return false;
	return (await hash(part)) === (await hash(whole, left.size));
}

/**
 * Whether two paths hold the same file: one link, one symlink target, or byte for byte the
 * same. Only then is it safe to remove one of them.
 */
export async function sameFile(a: string, b: string): Promise<boolean> {
	const [left, right] = await Promise.all([
		stat(a).catch(() => undefined),
		stat(b).catch(() => undefined)
	]);
	if (!left || !right) return false;
	// Hard links share an inode, and so do two symlinks to one file (stat follows them).
	if (left.dev === right.dev && left.ino === right.ino) return true;
	if (left.size !== right.size) return false;
	return (await hash(a)) === (await hash(b));
}

/**
 * Each line of a file, with `pause` after every slice of lines, so parsing a big journal never
 * holds the event loop for long. Pausing per chunk read isn't enough: readline hands over every
 * line of a buffered chunk before anything else runs.
 */
async function* lines(path: string, pause: () => Promise<unknown>): AsyncGenerator<string> {
	let count = 0;
	for await (const line of createInterface({
		input: createReadStream(path),
		crlfDelay: Infinity
	})) {
		yield line;
		if (++count % sliceLines === 0) await pause();
	}
}

/**
 * A batch's plan from its file: the batch on the first line, then one move per line. Journals from
 * before plans were written a line at a time are one JSON object. Anything else isn't a plan.
 */
async function readPlan(
	path: string,
	pause: () => Promise<unknown>
): Promise<MoveBatch | undefined> {
	if (path.endsWith('.json')) return JSON.parse(await readFile(path, 'utf8')) as MoveBatch;
	if (!path.endsWith('.plan')) return undefined;
	let head: Omit<MoveBatch, 'moves'> | undefined;
	const moves: PlannedMove[] = [];
	for await (const line of lines(path, pause)) {
		if (head) moves.push(JSON.parse(line) as PlannedMove);
		else head = JSON.parse(line) as Omit<MoveBatch, 'moves'>;
	}
	if (!head) throw new Error(`${basename(path)} is empty`);
	return { ...head, moves };
}

/** The journal of one batch: its plan, and an append-only log of synced steps. */
export class Journal {
	readonly dir: string;
	readonly batch: MoveBatch;
	#fd: Promise<number> | undefined;
	/** Whether a step was appended since the last sync. */
	#unsynced = false;

	constructor(dir: string, batch: MoveBatch) {
		this.dir = dir;
		this.batch = batch;
	}

	get #log(): string {
		return join(this.dir, `${this.batch.id}.log`);
	}

	static async create(dir: string, batch: Omit<MoveBatch, 'id' | 'createdAt'>): Promise<Journal> {
		await mkdir(dir, { recursive: true });
		const createdAt = new Date().toISOString();
		const full: MoveBatch = {
			...batch,
			id: `${createdAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`,
			createdAt
		};
		const journal = new Journal(dir, full);
		// A plan of 45,000 photos is megabytes of JSON, so it's written a move per line, a slice at a
		// time with other work let in between, and read back the same way.
		const { moves, ...head } = full;
		const slices = [JSON.stringify(head)];
		for (let from = 0; from < moves.length; from += sliceLines) {
			slices.push(
				moves
					.slice(from, from + sliceLines)
					.map((move) => JSON.stringify(move))
					.join('\n')
			);
			await setImmediate();
		}
		await writeFileAtomic(join(dir, `${full.id}.plan`), `${slices.join('\n')}\n`, {
			fsync: true
		});
		return journal;
	}

	/** Every journal in `dir`, with `pause` between slices of lines read. */
	static async load(
		dir: string,
		pause: () => Promise<unknown> = setImmediate
	): Promise<{ journal: Journal; events: JournalEvent[] }[]> {
		const files = await readdir(dir).catch(() => []);
		const loaded = await Promise.all(
			files.map(async (file) => {
				let batch: MoveBatch | undefined;
				try {
					batch = await readPlan(join(dir, file), pause);
				} catch (error) {
					// One unreadable plan must not stop recovery, undo and every folder from opening.
					emit({ move: { action: 'load', journal: file } }, error);
				}
				if (!batch) return [];
				const journal = new Journal(dir, batch);
				return [{ journal, events: await journal.events(pause) }];
			})
		);
		return loaded.flat().toSorted((a, b) => a.journal.batch.id.localeCompare(b.journal.batch.id));
	}

	async events(pause: () => Promise<unknown> = setImmediate): Promise<JournalEvent[]> {
		const events: JournalEvent[] = [];
		try {
			for await (const line of lines(this.#log, pause)) {
				// A crash can cut the last line short; everything before it was synced whole.
				try {
					events.push(JSON.parse(line) as JournalEvent);
				} catch {
					// The torn line.
				}
			}
		} catch {
			// No log yet: nothing was logged.
			return [];
		}
		return events;
	}

	/**
	 * Appends one step to the log, kept open, without waiting for the disk: `sync` makes every
	 * step so far durable at once. A crash can lose unsynced steps, never reorder them.
	 */
	async append(event: JournalEvent): Promise<void> {
		this.#fd ??= openLog(this.#log, 'a');
		await writeLog(await this.#fd, `${JSON.stringify(event)}\n`);
		this.#unsynced = true;
	}

	async sync(): Promise<void> {
		if (!this.#unsynced || !this.#fd) return;
		this.#unsynced = false;
		await syncLog(await this.#fd);
	}

	/** Syncs what's left and closes the log. */
	async close(): Promise<void> {
		await this.sync();
		const fd = this.#fd;
		this.#fd = undefined;
		if (fd) await closeLog(await fd);
	}
}

/** A photo checked and ready to place, with its intent logged. */
interface Ready {
	index: number;
	move: PlannedMove;
	/** AppleDouble targets that weren't there when it was checked; one that turns up is replaced. */
	appleDoubles: Set<string>;
}

export interface RunOptions {
	fs?: MoveFs;
	/** Called after each photo, for progress. */
	onProgress?: (done: number, total: number) => void;
	/** Pause after every file placed and every commit. The harness uses it to cut a move off midway. */
	stepDelayMs?: number;
}

/**
 * Runs a batch: each photo's files are placed at their targets (a hard link, or a verified copy
 * across volumes), the commit is logged, then the sources go. A target that already exists
 * means the photo stays where it is, whole. Photos go in groups, so the journal syncs twice per
 * group instead of at every step: once for the intents before anything is placed, and once
 * for the commits before any source goes.
 */
export async function runBatch(journal: Journal, options: RunOptions = {}): Promise<MoveOutcome> {
	const { root, moves, id } = journal.batch;
	const fs = options.fs ?? defaultFs;
	const pause = () =>
		options.stepDelayMs ? new Promise((done) => setTimeout(done, options.stepDelayMs)) : undefined;
	const outcome: MoveOutcome = { batch: id, moved: [], collisions: [], changed: [], failed: [] };
	const at = (path: string) => join(root, path);
	const rootReal = await realpath(root);
	const links = await linksIn(root);

	const skip = async (
		index: number,
		move: PlannedMove,
		kind: 'collision' | 'changed' | 'failed',
		reason: string
	): Promise<void> => {
		await journal.append({ move: index, skipped: reason, kind });
		const list =
			kind === 'collision'
				? outcome.collisions
				: kind === 'changed'
					? outcome.changed
					: outcome.failed;
		list.push({ name: move.name, reason });
	};

	/** Checks a photo can move, and logs the intent to; undefined when it stays. */
	const check = async (index: number, move: PlannedMove): Promise<Ready | undefined> => {
		const escapes = await outsideFile(rootReal, root, move);
		if (escapes)
			return void (await skip(index, move, 'failed', `${escapes} is outside the folder`));
		const changed = await changedFile(root, move);
		if (changed) return void (await skip(index, move, 'changed', changed));
		// On exFAT, macOS writes a photo's AppleDouble file itself as the photo lands. So whether one is
		// there is settled before anything is placed, and one that turns up after is replaced.
		const appleDoubles = new Set<string>();
		for (const file of move.files) {
			// Sidecars are optional; a photo file that vanished is caught by the check above.
			if (!(await lstat(at(file.from)).catch(() => undefined))) continue;
			const there = await lstat(at(file.to)).catch(() => undefined);
			if (basename(file.to).startsWith('._') && !there) appleDoubles.add(file.to);
			// Checked before the intent is logged, so recovery knows a target it finds was ours.
			else if (there) {
				const reason = `There's already a ${basename(file.to)} in ${dirname(file.to)}`;
				return void (await skip(index, move, 'collision', reason));
			}
		}
		await journal.append({ move: index, placing: true });
		return { index, move, appleDoubles };
	};

	/** Places a photo's files and logs its commit; false, with everything taken back, if it can't. */
	const place = async ({ index, move, appleDoubles }: Ready): Promise<boolean> => {
		const placed: string[] = [];
		let problem: { kind: 'collision' | 'failed'; reason: string } | undefined;
		for (const [fileIndex, file] of move.files.entries()) {
			if (!(await lstat(at(file.from)).catch(() => undefined))) continue;
			try {
				// A source its folder won't let go of would leave the photo in two places.
				await access(dirname(at(file.from)), constants.W_OK);
				await mkdir(dirname(at(file.to)), { recursive: true });
				if (appleDoubles.has(file.to)) await rm(at(file.to), { force: true });
				const how = await placeFile(fs, at(file.from), at(file.to));
				placed.push(file.to);
				// A link placed now is repointed with the old one, if its photo moves in this group.
				if (how === 'symlink') links.set(at(file.to), await realpath(at(file.to)));
				await journal.append({ move: index, placed: fileIndex, how });
				await pause();
			} catch (error) {
				emit({ move: { action: 'place', batch: id, from: file.from, to: file.to } }, error);
				const kind = errorCode(error) === 'EEXIST' ? 'collision' : 'failed';
				problem = { kind, reason: reasonFor(error) };
				break;
			}
		}
		if (problem) {
			// Take back what this photo placed; its sources were never touched.
			for (const to of placed) {
				const file = move.files.find((candidate) => candidate.to === to);
				if (file && (await sameFile(at(file.from), at(to)))) await unlink(at(to));
				links.delete(at(to));
			}
			await skip(index, move, problem.kind, problem.reason);
			return false;
		}
		await journal.append({ move: index, commit: true });
		await pause();
		return true;
	};

	try {
		const unchecked = moves.entries();
		let next = unchecked.next();
		// Photos whose intent is synced, waiting to be placed.
		const ready: Ready[] = [];
		while (!next.done || ready.length > 0) {
			for (; !next.done && ready.length < groupPhotos; next = unchecked.next()) {
				const checked = await check(...next.value);
				if (checked) ready.push(checked);
			}
			await journal.sync();
			const committed: Ready[] = [];
			const started = performance.now();
			for (let tried = 0; ready.length > 0; tried++) {
				// A group that ran out of time commits what it placed; the rest keep their intent.
				if (tried > 0 && performance.now() - started >= groupMs) break;
				const photo = ready.shift()!;
				if (await place(photo)) committed.push(photo);
			}
			// A source goes only once its commit is on disk.
			await journal.sync();
			for (const { index, move } of committed) {
				await repoint(links, root, move);
				for (const file of move.files) {
					if (await sameFile(at(file.from), at(file.to))) await unlink(at(file.from));
				}
				await journal.append({ move: index, done: true });
				outcome.moved.push(move);
				options.onProgress?.(index + 1, moves.length);
			}
		}
		await journal.append({ finished: true });
	} finally {
		await journal.close();
	}
	return outcome;
}

/** Every symlinked file in the folder, with the real path of the file it reaches. */
async function linksIn(root: string): Promise<Map<string, string>> {
	const found: string[] = [];
	await listFiles(root, found);
	const links = new Map<string, string>();
	// listFiles only lists a link whose file it could reach.
	for (const file of found) links.set(join(root, file), await realpath(join(root, file)));
	return links;
}

/**
 * Points every link in the folder that reached one of a committed photo's files at the file's new
 * place, before the old one goes, so moving a photo never leaves another one dangling. A link the
 * batch moves is tracked to its new place, whichever of the two moves first.
 */
async function repoint(links: Map<string, string>, root: string, move: PlannedMove): Promise<void> {
	if (links.size === 0) return;
	for (const file of move.files) {
		const from = join(root, file.from);
		const to = join(root, file.to);
		const reaches = links.get(from);
		if (reaches !== undefined) {
			links.delete(from);
			links.set(to, reaches);
			continue;
		}
		const real = await realpath(from).catch(() => undefined);
		for (const [linkPath, target] of links) {
			if (target !== real) continue;
			const old = await readlink(linkPath);
			// Swapped in with a rename, so the link is never missing; a relative one stays relative.
			const temp = `${linkPath}.${randomUUID().slice(0, 8)}`;
			await symlink(isAbsolute(old) ? to : relative(dirname(linkPath), to), temp);
			await rename(temp, linkPath);
			links.set(linkPath, await realpath(to));
		}
	}
}

/**
 * A file of the move, source or target, whose folder resolves outside the root once symlinks
 * are followed. Only files inside the folder that was opened may be moved, and only within it.
 */
async function outsideFile(
	rootReal: string,
	root: string,
	move: PlannedMove
): Promise<string | undefined> {
	for (const file of move.files) {
		for (const path of [file.from, file.to]) {
			if (!(await confined(rootReal, join(root, path)))) return path;
		}
	}
	return undefined;
}

/** Why a photo can't move, if one of its files changed or went since the plan was made. */
async function changedFile(root: string, move: PlannedMove): Promise<string | undefined> {
	for (const file of move.files) {
		if (file.optional && file.bytes === undefined) continue;
		let info;
		try {
			info = await stat(join(root, file.from));
		} catch {
			if (file.optional) continue;
			return `${file.from} is gone`;
		}
		if (file.bytes === undefined) continue;
		if (info.size !== file.bytes || info.mtimeMs !== file.mtimeMs)
			return `${file.from} changed since the move was planned`;
	}
	return undefined;
}

/** Puts a file at `to` without ever replacing what's there. */
async function placeFile(
	fs: MoveFs,
	from: string,
	to: string
): Promise<'link' | 'copy' | 'symlink'> {
	if ((await lstat(from)).isSymbolicLink()) {
		// Moving a symlink moves the link, pointing at the same file from its new place. A relative
		// one stays relative, so it still works when the whole folder moves or mounts elsewhere.
		const target = await readlink(from);
		await symlink(
			isAbsolute(target) ? target : relative(dirname(to), resolve(dirname(from), target)),
			to
		);
		return 'symlink';
	}
	// macOS refuses to link an AppleDouble file on exFAT with EPERM, not ENOTSUP, and it's small,
	// so it's always copied.
	if (!basename(from).startsWith('._')) {
		try {
			await fs.link(from, to);
			return 'link';
		} catch (error) {
			// Another volume, or one without hard links (exFAT and FAT cards) gets a copy instead.
			const code = errorCode(error);
			const noLinks =
				code === 'EXDEV' ||
				code === 'ENOTSUP' ||
				(code === 'EPERM' && fatVolumes.has((await (fs.statfs ?? statfs)(from)).type));
			if (!noLinks) throw error;
		}
	}
	// Copy without overwriting, flush it to disk, and check every byte.
	await fs.copyFile(from, to, constants.COPYFILE_EXCL);
	try {
		const handle = await open(to, 'r');
		await handle.sync();
		await handle.close();
		const source = await stat(from);
		await utimes(to, source.atime, source.mtime);
		if ((await hash(from)) !== (await hash(to)))
			throw Object.assign(new Error(`copy of ${from} doesn't match`), { code: 'EMISMATCH' });
	} catch (error) {
		await unlink(to);
		throw error;
	}
	return 'copy';
}

/** Each photo's steps, by its index in the batch, in one pass over a log of any length. */
function byMove(events: readonly JournalEvent[]): Map<number, JournalEvent[]> {
	const steps = new Map<number, JournalEvent[]>();
	for (const event of events.filter((step) => 'move' in step)) {
		const mine = steps.get(event.move);
		if (mine) mine.push(event);
		else steps.set(event.move, [event]);
	}
	return steps;
}

/**
 * The photos of a batch whose move finished. Only the done steps are kept, in a flag per photo,
 * since this runs on main right after a move of 45,000.
 */
export function finishedMoves(batch: MoveBatch, events: readonly JournalEvent[]): PlannedMove[] {
	const done = new Uint8Array(batch.moves.length);
	for (const event of events) if ('done' in event) done[event.move] = 1;
	return batch.moves.filter((_, index) => done[index] === 1);
}

/**
 * Finishes or rolls back batches a crash cut off. A photo whose commit was logged moves
 * forward; one that wasn't goes back. Files are only removed when an identical copy remains.
 */
export async function recover(
	dir: string
): Promise<{ batch: MoveBatch; forward: PlannedMove[]; back: PlannedMove[] }[]> {
	const recovered = [];
	for (const { journal, events } of await Journal.load(dir)) {
		if (events.some((event) => 'finished' in event)) continue;
		const { root, moves } = journal.batch;
		const at = (path: string) => join(root, path);
		const rootReal = await realpath(root).catch(() => undefined);
		// A folder that's gone can't be settled now; the batch waits for the next start.
		if (rootReal === undefined) continue;
		const forward: PlannedMove[] = [];
		const back: PlannedMove[] = [];
		const steps = byMove(events);
		for (const [index, move] of moves.entries()) {
			const mine = steps.get(index) ?? [];
			if (mine.some((event) => 'done' in event || 'skipped' in event)) continue;
			if (mine.length === 0) continue;
			const committed = mine.some((event) => 'commit' in event);
			const intended = mine.some((event) => 'placing' in event);
			for (const [fileIndex, file] of move.files.entries()) {
				const [from, to] = committed ? [at(file.from), at(file.to)] : [at(file.to), at(file.from)];
				const inside = (await confined(rootReal, from)) && (await confined(rootReal, to));
				const cutOff =
					!committed &&
					intended &&
					!mine.some((event) => 'placed' in event && event.placed === fileIndex);
				if (!inside) continue;
				if (await sameFile(from, to)) await unlink(from);
				// A copy the crash cut short is ours: it holds the start of its source, which is still
				// whole. Anything else there, like a file that took the name after the intent was logged,
				// stays.
				else if (cutOff && (await startOf(at(file.to), at(file.from))))
					await rm(at(file.to), { force: true });
			}
			await journal.append(
				committed
					? { move: index, done: true }
					: { move: index, skipped: 'rolled back', kind: 'failed' }
			);
			(committed ? forward : back).push(move);
		}
		await journal.append({
			finished: true,
			recovered: { forward: forward.length, back: back.length }
		});
		await journal.close();
		recovered.push({ batch: journal.batch, forward, back });
	}
	return recovered;
}

/** The latest finished move under `root` that hasn't been undone, with the photos it moved. */
export async function lastMove(
	dir: string,
	root: string
): Promise<{ journal: Journal; moved: PlannedMove[] } | undefined> {
	const batches = await Journal.load(dir);
	const done = ({ journal, events }: (typeof batches)[number]) =>
		finishedMoves(journal.batch, events);
	// The ids photos had before each batch an undo put them back from. An undo cut off or blocked
	// partway leaves the rest of its batch to undo again.
	const putBack = new Map<string, Set<string>>();
	for (const loaded of batches) {
		const { undoes } = loaded.journal.batch;
		if (!undoes) continue;
		const ids = putBack.get(undoes) ?? new Set<string>();
		for (const move of done(loaded)) ids.add(move.newId);
		putBack.set(undoes, ids);
	}
	for (const loaded of batches.toReversed()) {
		const { journal } = loaded;
		const { batch } = journal;
		if (batch.root !== root || batch.kind !== 'move') continue;
		const undone = putBack.get(batch.id);
		const moved = done(loaded).filter((move) => !undone?.has(move.id));
		if (moved.length === 0) continue;
		return { journal, moved };
	}
	return undefined;
}

/** Puts back every photo the given batch moved, through a batch of its own. */
export async function undoBatch(
	dir: string,
	last: { journal: Journal; moved: PlannedMove[] },
	options: RunOptions = {}
): Promise<MoveOutcome> {
	const reverse = last.moved.map((move) => ({
		...move,
		id: move.newId,
		newId: move.id,
		files: move.files.map((file) => ({ from: file.to, to: file.from, optional: file.optional }))
	}));
	const journal = await Journal.create(dir, {
		kind: 'undo',
		root: last.journal.batch.root,
		undoes: last.journal.batch.id,
		moves: reverse
	});
	const outcome = await runBatch(journal, options);
	// Folders the move made and the undo emptied go too, deepest first, up to the decision folder;
	// rmdir refuses any that still hold a file.
	const folders = new Set<string>();
	for (const move of reverse) {
		for (const file of move.files) {
			for (let folder = dirname(file.from); folder !== '.'; folder = dirname(folder))
				folders.add(folder);
		}
	}
	for (const folder of [...folders].toSorted((a, b) => b.length - a.length)) {
		try {
			await rmdir(join(last.journal.batch.root, folder));
		} catch {
			// Not empty: something else lives there, so it stays.
		}
	}
	return outcome;
}
