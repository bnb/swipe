// Moves photos between folders so that a crash, a full disk or a name clash never loses or
// overwrites a file. Every move is planned into a journal first, each step is logged and
// synced before the next one, and sources are only removed once their copies are in place.
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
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
	| { move: number; placing: number }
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

async function hash(path: string): Promise<string> {
	const digest = createHash('sha256');
	for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
	return digest.digest('hex');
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

/** The journal of one batch: its plan as JSON, and an append-only log of synced steps. */
export class Journal {
	readonly dir: string;
	readonly batch: MoveBatch;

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
		await writeFileAtomic(join(dir, `${full.id}.json`), JSON.stringify(full), { fsync: true });
		return journal;
	}

	static async load(dir: string): Promise<{ journal: Journal; events: JournalEvent[] }[]> {
		const files = await readdir(dir).catch(() => []);
		const loaded = await Promise.all(
			files
				.filter((file) => file.endsWith('.json'))
				.map(async (file) => {
					let batch: MoveBatch;
					try {
						batch = JSON.parse(await readFile(join(dir, file), 'utf8')) as MoveBatch;
					} catch (error) {
						// One unreadable plan must not stop recovery, undo and every folder from opening.
						emit({ move: { action: 'load', journal: file } }, error);
						return [];
					}
					const journal = new Journal(dir, batch);
					return [{ journal, events: await journal.events() }];
				})
		);
		return loaded.flat().toSorted((a, b) => a.journal.batch.id.localeCompare(b.journal.batch.id));
	}

	async events(): Promise<JournalEvent[]> {
		const text = await readFile(this.#log, 'utf8').catch(() => '');
		// A crash can cut the last line short; everything before it was synced whole.
		return text
			.split('\n')
			.filter(Boolean)
			.flatMap((line) => {
				try {
					return [JSON.parse(line) as JournalEvent];
				} catch {
					return [];
				}
			});
	}

	/** Appends one step and syncs it to disk before returning. */
	async write(event: JournalEvent): Promise<void> {
		const handle = await open(this.#log, 'a');
		try {
			await handle.appendFile(`${JSON.stringify(event)}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
}

export interface RunOptions {
	fs?: MoveFs;
	/** Called after each photo, for progress. */
	onProgress?: (done: number, total: number) => void;
	/** Pause after every journal step. The harness uses it to cut a move off midway. */
	stepDelayMs?: number;
}

/**
 * Runs a batch: each photo's files are placed at their targets (a hard link, or a verified copy
 * across volumes), the commit is logged, then the sources go. A target that already exists
 * means the photo stays where it is, whole.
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

	for (const [index, move] of moves.entries()) {
		const skip = async (kind: 'collision' | 'changed' | 'failed', reason: string) => {
			await journal.write({ move: index, skipped: reason, kind });
			const list =
				kind === 'collision'
					? outcome.collisions
					: kind === 'changed'
						? outcome.changed
						: outcome.failed;
			list.push({ name: move.name, reason });
		};
		const escapes = await outsideFile(rootReal, root, move);
		if (escapes) {
			await skip('failed', `${escapes} is outside the folder`);
			continue;
		}
		const changed = await changedFile(root, move);
		if (changed) {
			await skip('changed', changed);
			continue;
		}
		// On exFAT, macOS writes a photo's AppleDouble file itself as the photo lands. So whether one is
		// there is settled before anything is placed, and one that turns up after is replaced.
		const appleDoubles = new Set<string>();
		for (const file of move.files) {
			if (basename(file.to).startsWith('._') && !(await lstat(at(file.to)).catch(() => undefined)))
				appleDoubles.add(file.to);
		}
		const placed: string[] = [];
		let problem: { kind: 'collision' | 'failed'; reason: string } | undefined;
		for (const [fileIndex, file] of move.files.entries()) {
			const exists = await lstat(at(file.from)).catch(() => undefined);
			// Sidecars are optional; a photo file that vanished is caught by the check above.
			if (!exists) continue;
			try {
				// A source its folder won't let go of would leave the photo in two places.
				await access(dirname(at(file.from)), constants.W_OK);
				await mkdir(dirname(at(file.to)), { recursive: true });
				// Checked before the intent is logged, so recovery knows a target it finds was ours.
				if (appleDoubles.has(file.to)) await rm(at(file.to), { force: true });
				else if (await lstat(at(file.to)).catch(() => undefined)) {
					problem = {
						kind: 'collision',
						reason: `There's already a ${basename(file.to)} in ${dirname(file.to)}`
					};
					break;
				}
				await journal.write({ move: index, placing: fileIndex });
				const how = await place(fs, at(file.from), at(file.to));
				placed.push(file.to);
				await journal.write({ move: index, placed: fileIndex, how });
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
			}
			await skip(problem.kind, problem.reason);
			continue;
		}
		await journal.write({ move: index, commit: true });
		await pause();
		await repoint(links, root, move);
		for (const file of move.files) {
			if (await sameFile(at(file.from), at(file.to))) await unlink(at(file.from));
		}
		await journal.write({ move: index, done: true });
		outcome.moved.push(move);
		options.onProgress?.(index + 1, moves.length);
	}
	await journal.write({ finished: true });
	return outcome;
}

/** Every symlinked file in the folder, with the real path of the file it reaches. */
async function linksIn(root: string): Promise<Map<string, string>> {
	const links = new Map<string, string>();
	for (const file of await listFiles(root)) {
		const path = join(root, file);
		if (!(await lstat(path)).isSymbolicLink()) continue;
		// listFiles only lists a link whose file it could reach.
		links.set(path, await realpath(path));
	}
	return links;
}

/**
 * Points every link in the folder that reached one of a committed photo's files at the file's new
 * place, before the old one goes, so moving a photo never leaves another one dangling. A link the
 * batch moves is tracked to its new place, whichever of the two moves first.
 */
async function repoint(links: Map<string, string>, root: string, move: PlannedMove): Promise<void> {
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
async function place(fs: MoveFs, from: string, to: string): Promise<'link' | 'copy' | 'symlink'> {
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
		for (const [index, move] of moves.entries()) {
			const mine = events.filter((event) => 'move' in event && event.move === index);
			if (mine.some((event) => 'done' in event || 'skipped' in event)) continue;
			if (mine.length === 0) continue;
			const committed = mine.some((event) => 'commit' in event);
			for (const [fileIndex, file] of move.files.entries()) {
				const [from, to] = committed ? [at(file.from), at(file.to)] : [at(file.to), at(file.from)];
				const inside = (await confined(rootReal, from)) && (await confined(rootReal, to));
				const cutOff =
					!committed &&
					mine.some((event) => 'placing' in event && event.placing === fileIndex) &&
					!mine.some((event) => 'placed' in event && event.placed === fileIndex);
				if (!inside) continue;
				if (await sameFile(from, to)) await unlink(from);
				// A copy the crash cut short is ours (runBatch saw nothing there before logging it), and
				// its source is still whole.
				else if (cutOff && (await lstat(at(file.from)).catch(() => undefined)))
					await rm(at(file.to), { force: true });
			}
			await journal.write(
				committed
					? { move: index, done: true }
					: { move: index, skipped: 'rolled back', kind: 'failed' }
			);
			(committed ? forward : back).push(move);
		}
		await journal.write({
			finished: true,
			recovered: { forward: forward.length, back: back.length }
		});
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
		journal.batch.moves.filter((_, index) =>
			events.some((event) => 'move' in event && event.move === index && 'done' in event)
		);
	// Each photo an undo put back, as `<batch it undid>:<id the photo had before that batch>`. An
	// undo cut off or blocked partway leaves the rest of its batch to undo again.
	const putBack = new Set(
		batches.flatMap((loaded) => {
			const { undoes } = loaded.journal.batch;
			return undoes ? done(loaded).map((move) => `${undoes}:${move.newId}`) : [];
		})
	);
	for (const loaded of batches.toReversed()) {
		const { journal } = loaded;
		const { batch } = journal;
		if (batch.root !== root || batch.kind !== 'move') continue;
		const moved = done(loaded).filter((move) => !putBack.has(`${batch.id}:${move.id}`));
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
