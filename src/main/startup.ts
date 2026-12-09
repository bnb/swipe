import { emit } from './log.ts';

export interface StartupSteps {
	/** Whether this copy holds the single-instance lock for its data directory. */
	primary: boolean;
	/** Finishes or rolls back moves a crash cut off. */
	recover: () => Promise<void>;
	ready: () => Promise<unknown>;
	start: () => void;
	quit: () => void;
}

/**
 * Runs the app in the copy that holds the lock. Any other copy only quits: `app.quit()` doesn't
 * stop the code after it, and a second copy recovering moves would settle the first one's move
 * while it's still running.
 */
export async function startup({
	primary,
	recover,
	ready,
	start,
	quit
}: StartupSteps): Promise<void> {
	if (!primary) {
		quit();
		return;
	}
	// Moves a crash cut off are settled before the window can show the folder they touched.
	await recover().catch((error: unknown) => emit({ move: { action: 'recover' } }, error));
	await ready();
	start();
}
