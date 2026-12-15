import { EventEmitter } from 'node:events';
import type { FilesPort } from '../src/main/index/files.ts';
import type { FileReply, FileRequest } from '../src/shared/types.ts';

/** Stands in for Electron's MessagePortMain on the index process's side of a decode worker's channel. */
export class FakeFilesPort extends EventEmitter implements FilesPort {
	started = false;
	readonly #replies: FileReply[] = [];
	#waiting: ((reply: FileReply) => void) | undefined;

	/** Sends a request, as the decode worker would. */
	ask(data: FileRequest): void {
		this.emit('message', { data });
	}

	postMessage(reply: FileReply): void {
		const waiting = this.#waiting;
		this.#waiting = undefined;
		if (waiting) waiting(reply);
		else this.#replies.push(reply);
	}

	start(): void {
		this.started = true;
	}

	/** The next reply, as the decode worker would get it. */
	reply(): Promise<FileReply> {
		const ready = this.#replies.shift();
		return ready ? Promise.resolve(ready) : new Promise((resolve) => (this.#waiting = resolve));
	}
}
