import { EventEmitter } from 'node:events';
import { answerer, type IndexProcess, type IndexRequest } from '../src/main/index/indexer.ts';

/**
 * The index process's side, run in this one. One that doesn't answer hangs until it dies. Dying
 * stops its watcher, as the real process ending would.
 */
export class LocalIndexProcess extends EventEmitter implements IndexProcess {
	readonly #answer = answerer((reply) => this.emit('message', reply));
	readonly #answers: boolean;
	readonly requests: IndexRequest[] = [];

	constructor({ answers = true } = {}) {
		super();
		this.#answers = answers;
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
