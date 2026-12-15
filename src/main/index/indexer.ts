// Lists and watches folders in a utility process, so a card's files never hold up the main event
// loop that answers the window. Both ends of the conversation live here: `answerer` in the
// process, `Indexer` in main.
import { on, type EventEmitter } from 'node:events';
import type { MessagePortMain } from 'electron';
import { inParts, Pairer } from '../../shared/pairing.ts';
import type { Item, ItemChanges } from '../../shared/types.ts';
import { serveFiles, type FilesPort, type Served } from './files.ts';
import { walk } from './list.ts';
import { FolderWatch, type WatchSeams } from './watch.ts';

export type IndexRequest =
	/** List a folder, then watch it. A newer folder stops the one before. */
	| { id: number; root: string }
	/** Look at these paths of the watched folder now; see `FolderWatch.check`. */
	| { id: number; check: string[] }
	| { id: number; stop: true }
	/** What file requests may read from now on; see `serveFiles`. */
	| { id: number; serve: Served }
	/** Serve file requests on the port sent with this. */
	| { id: number; port: true };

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
 * Only one folder is open at a time, so a newer request stops the one before it. It also serves
 * photo bytes, on each port it's sent with a request.
 */
export function answerer(
	post: (reply: IndexReply) => void,
	seams?: WatchSeams
): (request: IndexRequest, ports?: FilesPort[]) => Promise<void> {
	let latest = 0;
	let watching: FolderWatch | undefined;
	let served: Served = {};
	return async (request, ports = []) => {
		const { id } = request;
		if ('serve' in request) {
			served = request.serve;
			return;
		}
		if ('port' in request) {
			for (const port of ports) serveFiles(port, () => served);
			return;
		}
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
	postMessage(request: IndexRequest, transfer?: MessagePortMain[]): void;
}

export interface IndexerOptions {
	/** The preview cache, whose files the process may serve. */
	cacheDir?: string;
	/** Called when a new process replaces one that died, so the ports to the old one are asked again. */
	restarted?: () => void;
}

/**
 * A process that dies within this many ms of starting isn't replaced at once, since a new one would
 * likely die the same way; the next folder starts one.
 */
const restartAfterMs = 1000;

/** Where a watched folder's news goes. */
export interface IndexWatch {
	started(): void;
	/** `heardAt` is when the watcher first heard of the change, in ms since the epoch. */
	changed(changes: ItemChanges, heardAt?: number): void;
	failed(error: Error): void;
}

/**
 * The main side. A process that dies is replaced at once, since the window's decode workers read
 * photos through it; its watch is lost until the next folder.
 */
export class Indexer {
	readonly #spawn: () => IndexProcess;
	readonly #restarted: (() => void) | undefined;
	#process: IndexProcess | undefined;
	#forks = 0;
	#id = 0;
	#watch: { id: number; to: IndexWatch } | undefined;
	#served: Served;
	#stopped = false;

	constructor(spawn: () => IndexProcess, { cacheDir, restarted }: IndexerOptions = {}) {
		this.#spawn = spawn;
		this.#restarted = restarted;
		this.#served = { cacheDir };
	}

	/** Starts the process ahead of the first folder, so opening one doesn't wait for it. */
	start(): void {
		this.#process ??= this.#fork();
	}

	#fork(): IndexProcess {
		const child = this.#spawn();
		const startedAt = performance.now();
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
			const lasted = performance.now() - startedAt >= restartAfterMs;
			if (lasted && !this.#stopped) this.#process = this.#fork();
		});
		child.postMessage({ id: ++this.#id, serve: this.#served });
		if (this.#forks++ > 0) this.#restarted?.();
		return child;
	}

	/** Has the process serve photo bytes on `port`; see `serveFiles`. */
	connect(port: MessagePortMain): void {
		const child = (this.#process ??= this.#fork());
		child.postMessage({ id: ++this.#id, port: true }, [port]);
	}

	/**
	 * A folder's photos, one subfolder's worth at a time; see `walk`. Once it's all listed, what
	 * changes in it goes to `watch`, until another folder is listed or `stop`.
	 */
	async *list(root: string, watch: IndexWatch): AsyncGenerator<Item[]> {
		const id = ++this.#id;
		const child = (this.#process ??= this.#fork());
		this.#watch = { id, to: watch };
		this.#served = { ...this.#served, root };
		child.postMessage({ id: ++this.#id, serve: this.#served });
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

	/** Stops watching, as the app quits: a process that ends after this isn't replaced. */
	stop(): void {
		this.#stopped = true;
		this.#watch = undefined;
		this.#process?.postMessage({ id: ++this.#id, stop: true });
	}
}
