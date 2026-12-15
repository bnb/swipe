// Lists and watches folders in a utility process, so a card's files never hold up the main event
// loop that answers the window. Both ends of the conversation live here: `answerer` in the
// process, `Indexer` in main.
import { on, type EventEmitter } from 'node:events';
import { inParts, Pairer } from '../../shared/pairing.ts';
import type { Item, ItemChanges } from '../../shared/types.ts';
import { walk } from './list.ts';
import { FolderWatch, type WatchSeams } from './watch.ts';

export type IndexRequest =
	/** List a folder, then watch it. A newer folder stops the one before. */
	| { id: number; root: string }
	/** Look at these paths of the watched folder now; see `FolderWatch.check`. */
	| { id: number; check: string[] }
	| { id: number; stop: true };

export type IndexReply =
	| { id: number; items: Item[] }
	| { id: number; done: true }
	| { id: number; error: { message: string; code?: string } }
	/** The folder's watcher is running; sent under the id of its listing, as is all that follows. */
	| { id: number; watching: true }
	/** The watched folder changed; `heardAt` is when the watcher first heard of it, if it did. */
	| { id: number; changes: ItemChanges; heardAt?: number }
	| { id: number; failed: string };

/**
 * Photos per list in one message of changes: main takes each message in at once, and a move of
 * 45,000 changes all of them.
 */
const changesPart = 2000;

/**
 * The process side: lists each requested folder, posting one reply per part, then watches it.
 * Only one folder is open at a time, so a newer request stops the one before it.
 */
export function answerer(
	post: (reply: IndexReply) => void,
	seams?: WatchSeams
): (request: IndexRequest) => Promise<void> {
	let latest = 0;
	let watching: FolderWatch | undefined;
	return async (request) => {
		const { id } = request;
		if ('check' in request) {
			await watching?.check(request.check);
			return post({ id, done: true });
		}
		latest = id;
		watching?.close();
		watching = undefined;
		if ('stop' in request) return;
		let watch: FolderWatch | undefined;
		try {
			const pairer = new Pairer();
			// Watching starts first, so a file that changes while the folder is listed isn't missed.
			watch = new FolderWatch(
				request.root,
				pairer,
				(changes, heardAt) => {
					for (const part of inParts(changes, changesPart)) post({ id, changes: part, heardAt });
				},
				(error) => post({ id, failed: error.message }),
				seams
			);
			watching = watch;
			post({ id, watching: true });
			for await (const files of walk(request.root)) {
				if (latest !== id) return;
				pairer.add(files);
				const { added } = pairer.changes();
				if (added.length > 0) post({ id, items: added });
			}
			post({ id, done: true });
			watch.start();
		} catch (error) {
			watch?.close();
			if (watching === watch) watching = undefined;
			const { message, code } = error as NodeJS.ErrnoException;
			post({ id, error: { message, code } });
		}
	};
}

/** What main needs of the utility process: Electron's `UtilityProcess` fits. */
export interface IndexProcess extends EventEmitter {
	postMessage(request: IndexRequest): void;
}

/** Where a watched folder's news goes. */
export interface IndexWatch {
	started(): void;
	/** `heardAt` is when the watcher first heard of the change, in ms since the epoch. */
	changed(changes: ItemChanges, heardAt?: number): void;
	failed(error: Error): void;
}

/** The main side. A process that dies is started again for the next folder. */
export class Indexer {
	readonly #spawn: () => IndexProcess;
	#process: IndexProcess | undefined;
	#id = 0;
	#watch: { id: number; to: IndexWatch } | undefined;

	constructor(spawn: () => IndexProcess) {
		this.#spawn = spawn;
	}

	/** Starts the process ahead of the first folder, so opening one doesn't wait for it. */
	start(): void {
		this.#process ??= this.#fork();
	}

	#fork(): IndexProcess {
		const child = this.#spawn();
		child.on('message', (reply: IndexReply) => {
			const watch = this.#watch;
			if (reply.id !== watch?.id) return;
			if ('watching' in reply) watch.to.started();
			else if ('changes' in reply) watch.to.changed(reply.changes, reply.heardAt);
			else if ('failed' in reply) watch.to.failed(new Error(reply.failed));
		});
		child.once('exit', () => {
			this.#process = undefined;
			this.#watch?.to.failed(new Error('The folder index stopped'));
			this.#watch = undefined;
		});
		return child;
	}

	/**
	 * A folder's photos, one subfolder's worth at a time; see `walk`. Once it's all listed, what
	 * changes in it goes to `watch`, until another folder is listed or `stop`.
	 */
	async *list(root: string, watch: IndexWatch): AsyncGenerator<Item[]> {
		const id = ++this.#id;
		const child = (this.#process ??= this.#fork());
		this.#watch = { id, to: watch };
		// Listening starts before asking, and replies queue until they're read.
		const replies = on(child, 'message', { close: ['exit'] });
		child.postMessage({ id, root });
		for await (const [reply] of replies as AsyncIterable<[IndexReply]>) {
			if (reply.id !== id) continue;
			if ('done' in reply) return;
			if ('error' in reply) {
				throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
			}
			if ('items' in reply) yield reply.items;
		}
		throw new Error('The folder listing stopped');
	}

	/**
	 * Has the watched folder look at `paths` now. Resolves once whatever that changed has gone to
	 * its `IndexWatch`.
	 */
	async check(paths: string[]): Promise<void> {
		const child = this.#process;
		if (!child || !this.#watch) return;
		const id = ++this.#id;
		const replies = on(child, 'message', { close: ['exit'] });
		child.postMessage({ id, check: paths });
		for await (const [reply] of replies as AsyncIterable<[IndexReply]>) if (reply.id === id) return;
	}

	/** Stops watching. */
	stop(): void {
		this.#watch = undefined;
		this.#process?.postMessage({ id: ++this.#id, stop: true });
	}
}
