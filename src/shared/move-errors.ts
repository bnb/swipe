// What a move or undo tells the user when something stops it. Main logs the raw error, paths and
// all, and sends only one of these, so the window never shows an internal message.

/** Why a whole move or undo couldn't start. */
export const moveErrors = {
	changed: 'The folder changed. Open Move into Folders again.',
	noMove: "There's no move to undo."
} as const;

/** What the move dialog says for a file that couldn't move, by error code. */
export const moveReasons = new Map([
	['EACCES', "swipe isn't allowed to change this folder"],
	['EPERM', "swipe isn't allowed to change this folder"],
	['EROFS', 'The disk is read-only'],
	['ENOSPC', 'The disk is full'],
	['EDQUOT', 'The disk is full'],
	['EXDEV', "Couldn't move it to the other disk"],
	['EEXIST', 'A file with that name is already there'],
	['ENOTDIR', "A file is using the folder's name"],
	['ENOENT', 'A file is missing'],
	['ENAMETOOLONG', 'The name is too long'],
	['EBUSY', 'A file is in use'],
	['EIO', 'The disk had an error'],
	['EMISMATCH', "The copy didn't match the original"]
]);

const known: string[] = [...Object.values(moveErrors), ...moveReasons.values()];

/**
 * The plain message in an error a move or undo failed with, as it reaches the window (wrapped in
 * Electron's "Error invoking remote method" text), or undefined when it's none of the fixed set.
 */
export function moveFailure(error: unknown): string | undefined {
	const message = error instanceof Error ? error.message : String(error);
	return known.find((text) => message.endsWith(text));
}
