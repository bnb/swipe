import { EventEmitter } from 'node:events';
import type { StartWatch } from '../src/main/index/watch.ts';

/**
 * Stands in for `fs.watch`. A test changes the disk, then says what FSEvents would report with
 * `report`, and every open watch hears it at once instead of whenever a busy Mac gets to it.
 */
export class ManualWatch {
	readonly #open = new Set<{ heard: (path: string) => void; watcher: EventEmitter }>();

	readonly start: StartWatch = (_root, _options, listener) => {
		const watch = {
			heard: (path: string) => listener('rename', path),
			watcher: new EventEmitter()
		};
		this.#open.add(watch);
		return Object.assign(watch.watcher, { close: () => this.#open.delete(watch) });
	};

	/** Reports `paths`, relative to the watched folder, as changed. */
	report(...paths: string[]): void {
		for (const { heard } of this.#open) for (const path of paths) heard(path);
	}

	/** Fails every open watch, as fs.watch does when it runs out of file handles. */
	fail(error: Error): void {
		for (const { watcher } of this.#open) watcher.emit('error', error);
	}
}
