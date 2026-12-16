// Lists and watches folders in a utility process, so a card's files never hold up the main event
// loop that answers the window. It also keeps the decision store, so main never holds or parses a
// folder's decisions. Both ends of the conversation live here: `answerer` in the process,
// `Indexer` in main.
import { on, type EventEmitter } from 'node:events';
import type { MessagePortMain } from 'electron';
import { inParts, Pairer } from '../../shared/pairing.ts';
import type { Item, ItemChanges } from '../../shared/types.ts';
import { Store } from '../store.ts';
import { serveFiles, type FilesPort, type Served } from './files.ts';
import { walk } from './list.ts';
import { FolderWatch, type WatchSeams } from './watch.ts';

export type IndexRequest =
	/**
	 * List a folder, then watch it. A newer folder stops the one before. With `hold`, the listing
	 * waits after its first part until a `resume`.
	 */
	| { id: number; root: string; hold?: boolean }
	/** Look at these paths of the watched folder now; see `FolderWatch.check`. */
	| { id: number; check: string[] }
	/** Let the listing `id` go on past its first part: the window has its first photo on screen. */
	| { id: number; resume: true }
	| { id: number; stop: true }
	/** What file requests may read from now on; see `serveFiles`. */
	| { id: number; serve: Served }
	/** Serve file requests on the port sent with this. */
	| { id: number; port: true }
	/** Keep the decision store in `dir`; see `Store`. */
	| { id: number; store: StoreOptions }
	/** Call the decision store; see `StoreApi`. */
	| { id: number; call: StoreCall; args: unknown[] };

export type IndexReply =
	| { id: number; items: Item[] }
	| { id: number; done: true }
	| { id: number; error: { message: string; code?: string } }
	/** The folder's watcher is running; sent under the id of its listing, as is all that follows. */
	| { id: number; watching: true }
	/** The watched folder changed; `heardAt` is when the watcher first heard of it, if it did. */
	| { id: number; changes: ItemChanges; heardAt?: number }
	| { id: number; failed: string }
	/** What a store call came to. A call that failed gets an `error` under its id instead. */
	| { id: number; result: unknown }
	/** The store couldn't read or write `file`; it carries on, see `Store.onError`. */
	| { id: number; storeError: { message: string; file: string } };

export interface StoreOptions {
	dir: string;
	writeDelayMs?: number;
}

/** What main may ask of the decision store. */
export const storeCalls = [
	'settings',
	'saveSettings',
	'setDecision',
	'addMeta',
	'setItemCount',
	'setExported',
	'rekey',
	'view',
	'decisionMeta',
	'exported',
	'allRecords',
	'totals',
	'flush',
	'close'
] as const;

export type StoreCall = (typeof storeCalls)[number];

export type StoreApi = Pick<Store, StoreCall>;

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
	let store: Store | undefined;
	/**
	 * Lets the listing under way go on past its first part. Until then it waits, so this process,
	 * which also serves the first photo's bytes, isn't busy pairing the rest of a big card.
	 */
	let goOn: (() => void) | undefined;
	return async (request, ports = []) => {
		const { id } = request;
		if ('resume' in request) {
			if (id === latest) goOn?.();
			return;
		}
		if ('serve' in request) {
			served = request.serve;
			return;
		}
		if ('port' in request) {
			for (const port of ports) serveFiles(port, () => served);
			return;
		}
		if ('store' in request) {
			const { dir, writeDelayMs } = request.store;
			store = new Store(
				dir,
				(error, file) => post({ id, storeError: { message: (error as Error).message, file } }),
				writeDelayMs
			);
			return;
		}
		if ('call' in request) {
			try {
				if (!store || !storeCalls.includes(request.call)) throw new Error('No store to call');
				const method = store[request.call] as (...args: unknown[]) => Promise<unknown>;
				post({ id, result: await method.apply(store, request.args) });
			} catch (error) {
				const { message, code } = error as NodeJS.ErrnoException;
				post({ id, error: { message, code } });
			}
			return;
		}
		if ('check' in request) {
			await watching?.check(request.check);
			return post({ id, done: true });
		}
		latest = id;
		goOn?.();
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
			const resumed = new Promise<void>((resolve) => (goOn = resolve));
			let first = true;
			for await (const files of walk(request.root)) {
				if (latest !== id) return;
				pairer.add(files);
				const { added } = pairer.changes();
				if (added.length === 0) continue;
				post({ id, items: added });
				if (first && request.hold) await resumed;
				first = false;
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
	/** Where the decision store keeps its files. Without it, store calls fail. */
	store?: StoreOptions;
	/** Gets the files the store couldn't read or write. */
	storeError?: (error: Error, file: string) => void;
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
 * photos through it; its watch is lost until the next folder. Store calls it hadn't answered go to
 * the new one: each is safe to run twice, and the new store starts from what reached the disk.
 */
export class Indexer {
	readonly #spawn: () => IndexProcess;
	readonly #options: IndexerOptions;
	/** Store calls not yet answered, by request id, in the order they were made. */
	readonly #calls = new Map<
		number,
		{ request: IndexRequest; answered: PromiseWithResolvers<unknown> }
	>();
	#process: IndexProcess | undefined;
	#forks = 0;
	#id = 0;
	#watch: { id: number; to: IndexWatch } | undefined;
	#served: Served;
	#stopped = false;

	/** The decision store in the process; see `Store`. */
	readonly store = Object.fromEntries(
		storeCalls.map((call) => [call, (...args: unknown[]) => this.#call(call, args)])
	) as unknown as StoreApi;

	constructor(spawn: () => IndexProcess, options: IndexerOptions = {}) {
		this.#spawn = spawn;
		this.#options = options;
		this.#served = { cacheDir: options.cacheDir };
	}

	/** Starts the process ahead of the first folder, so opening one doesn't wait for it. */
	start(): void {
		this.#process ??= this.#fork();
	}

	#fork(): IndexProcess {
		const child = this.#spawn();
		const startedAt = performance.now();
		child.on('message', (reply: IndexReply) => {
			if ('storeError' in reply) {
				const { message, file } = reply.storeError;
				return this.#options.storeError?.(new Error(message), file);
			}
			const call = this.#calls.get(reply.id);
			if (call && ('result' in reply || 'error' in reply)) {
				this.#calls.delete(reply.id);
				if ('result' in reply) call.answered.resolve(reply.result);
				else
					call.answered.reject(
						Object.assign(new Error(reply.error.message), { code: reply.error.code })
					);
				return;
			}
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
			else this.#dropCalls();
		});
		child.postMessage({ id: ++this.#id, serve: this.#served });
		const { store, restarted } = this.#options;
		if (store) child.postMessage({ id: ++this.#id, store });
		for (const { request } of this.#calls.values()) child.postMessage(request);
		if (this.#forks++ > 0) restarted?.();
		return child;
	}

	/** Fails every unanswered store call: no process is left to answer it. */
	#dropCalls(): void {
		for (const { answered } of this.#calls.values())
			answered.reject(new Error('The folder index stopped'));
		this.#calls.clear();
	}

	#call(call: StoreCall, args: unknown[]): Promise<unknown> {
		const request: IndexRequest = { id: ++this.#id, call, args };
		const answered = Promise.withResolvers<unknown>();
		// A process forked for this call would already have been sent every call waiting.
		const child = (this.#process ??= this.#fork());
		this.#calls.set(request.id, { request, answered });
		child.postMessage(request);
		return answered.promise;
	}

	/** Has the process serve photo bytes on `port`; see `serveFiles`. */
	connect(port: MessagePortMain): void {
		const child = (this.#process ??= this.#fork());
		child.postMessage({ id: ++this.#id, port: true }, [port]);
	}

	/**
	 * A folder's photos, one subfolder's worth at a time; see `walk`. Once it's all listed, what
	 * changes in it goes to `watch`, until another folder is listed or `stop`. With `hold`, the
	 * process lists the first part and waits for `resume` to go on.
	 */
	async *list(root: string, watch: IndexWatch, hold = false): AsyncGenerator<Item[]> {
		const id = ++this.#id;
		const child = (this.#process ??= this.#fork());
		this.#watch = { id, to: watch };
		this.#served = { ...this.#served, root };
		child.postMessage({ id: ++this.#id, serve: this.#served });
		// Listening starts before asking, and replies queue until they're read.
		const replies = on(child, 'message', { close: ['exit'] });
		child.postMessage({ id, root, hold });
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

	/** Lets the folder being listed go on past its first part; the index process holds it until then. */
	resume(): void {
		const listing = this.#watch;
		if (listing) this.#process?.postMessage({ id: listing.id, resume: true });
	}

	/** Stops watching, as the app quits: a process that ends after this isn't replaced. */
	stop(): void {
		this.#stopped = true;
		this.#watch = undefined;
		this.#process?.postMessage({ id: ++this.#id, stop: true });
	}
}
