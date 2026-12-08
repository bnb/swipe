import { createLogger, initLogger } from 'evlog';
import { createFsDrain } from 'evlog/fs';

/** Wide events go to NDJSON files under `dir`, one per day, a week kept. */
export function initLog(dir: string, packaged: boolean): void {
	initLogger({
		env: { service: 'swipe', environment: packaged ? 'production' : 'development' },
		pretty: !packaged,
		drain: createFsDrain({ dir, maxFiles: 7 })
	});
}

/** Emits one wide event. Callers group fields by subject: `{ folder: { items: 12 } }`. */
export function emit(fields: Record<string, unknown>, error?: unknown): void {
	const log = createLogger(fields);
	if (error !== undefined) log.error(error instanceof Error ? error : new Error(String(error)));
	log.emit();
}
