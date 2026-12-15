import { EventEmitter } from 'node:events';
import { answerer, type IndexProcess, type IndexRequest } from '../src/main/index/indexer.ts';
import type { StartWatch } from '../src/main/index/watch.ts';
import { ManualWatch } from './manual-watch.ts';

/**
 * The index process's side, run in this one. One that doesn't answer hangs until it dies. Dying
 * stops its watcher, as the real process ending would. Its watcher hears only what `watch`
 * reports, never FSEvents, which can take seconds on a busy Mac.
 */
export class LocalIndexProcess extends EventEmitter implements IndexProcess {
	readonly #answer: ReturnType<typeof answerer>;
	readonly #answers: boolean;
	readonly requests: IndexRequest[] = [];

	constructor({
		answers = true,
		watch = new ManualWatch().start
	}: { answers?: boolean; watch?: StartWatch } = {}) {
		super();
		this.#answers = answers;
		this.#answer = answerer((reply) => this.emit('message', reply), { startWatch: watch });
	}

	postMessage(request: IndexRequest): void {
		this.requests.push(request);
		if (this.#answers) void this.#answer(request);
	}

	die(): void {
		void this.#answer({ id: Number.MAX_SAFE_INTEGER, stop: true });
		this.emit('exit', 1);
	}
}
