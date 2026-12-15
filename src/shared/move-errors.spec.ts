import { describe, expect, it } from 'vitest';
import { moveFailure } from './move-errors.ts';

/** A main-process error as `ipcRenderer.invoke` rejects with it. */
const fromMain = (channel: string, message: string) =>
	new Error(`Error invoking remote method '${channel}': Error: ${message}`);

describe('moveFailure', () => {
	it('should give the plain message a move or undo failed with', () => {
		// Assert
		expect(moveFailure(fromMain('move', 'The folder changed. Open Move into Folders again.'))).toBe(
			'The folder changed. Open Move into Folders again.'
		);
		expect(moveFailure(fromMain('undo-move', "There's no move to undo."))).toBe(
			"There's no move to undo."
		);
		expect(moveFailure(fromMain('move', 'The disk is full'))).toBe('The disk is full');
	});

	it('should give nothing for a raw error, so no path or code reaches the window', () => {
		// Assert
		expect(
			moveFailure(fromMain('move', "EACCES: permission denied, open '/Users/me/photos/a.json'"))
		).toBeUndefined();
		expect(moveFailure('something else')).toBeUndefined();
	});
});
