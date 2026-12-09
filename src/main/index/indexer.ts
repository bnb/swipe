// Lists folders in a utility process, so walking a card never holds up the main event loop that
// answers the window. Both ends of the conversation live here: `answerer` in the process,
// `Indexer` in main.
import { on, type EventEmitter } from 'node:events';
import type { Item } from '../../shared/types.ts';
import { indexFolder } from './list.ts';

export interface ListRequest {
	id: number;
	root: string;
}

export type ListReply =
	| { id: number; items: Item[] }
	| { id: number; done: true }
	| { id: number; error: { message: string; code?: string } };

/**
 * The process side: lists each requested folder, posting one reply per part. A newer request
 * stops the one before it, since only one folder is open at a time.
 */
export function answerer(
	post: (reply: ListReply) => void
): (request: ListRequest) => Promise<void> {
	let latest = 0;
	return async ({ id, root }) => {
		latest = id;
		try {
			for await (const items of indexFolder(root)) {
				if (latest !== id) return;
				post({ id, items });
			}
			post({ id, done: true });
		} catch (error) {
			const { message, code } = error as NodeJS.ErrnoException;
			post({ id, error: { message, code } });
		}
	};
}

/** What main needs of the utility process: Electron's `UtilityProcess` fits. */
export interface IndexProcess extends EventEmitter {
	postMessage(request: ListRequest): void;
}

/** The main side. A process that dies is started again for the next folder. */
export class Indexer {
	readonly #spawn: () => IndexProcess;
	#process: IndexProcess | undefined;
	#id = 0;

	constructor(spawn: () => IndexProcess) {
		this.#spawn = spawn;
	}

	/** Starts the process ahead of the first folder, so opening one doesn't wait for it. */
	start(): void {
		this.#process ??= this.#fork();
	}

	#fork(): IndexProcess {
		const child = this.#spawn();
		child.once('exit', () => {
			this.#process = undefined;
		});
		return child;
	}

	/** A folder's photos, one subfolder's worth at a time; see `indexFolder`. */
	async *list(root: string): AsyncGenerator<Item[]> {
		const id = ++this.#id;
		const child = (this.#process ??= this.#fork());
		// Listening starts before asking, and replies queue until they're read.
		const replies = on(child, 'message', { close: ['exit'] });
		child.postMessage({ id, root });
		for await (const [reply] of replies as AsyncIterable<[ListReply]>) {
			if (reply.id !== id) continue;
			if ('done' in reply) return;
			if ('error' in reply) {
				throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
			}
			yield reply.items;
		}
		throw new Error('The folder listing stopped');
	}
}
