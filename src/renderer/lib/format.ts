import type { Decision, Filter } from '../../shared/types.ts';

// The stored decisions keep their first names (hot, not); people see Keep and Reject.
export const decisionLabel: Record<Decision, string> = {
	super: 'Super',
	hot: 'Keep',
	not: 'Reject'
};

export const filterLabel: Record<Filter, string> = {
	all: 'All Photos',
	undecided: 'Undecided',
	...decisionLabel
};

/** What an empty filtered list says. */
export const emptyFilterTitle = (filter: Filter): string =>
	filter === 'undecided' ? 'No undecided photos' : `No photos marked ${filterLabel[filter]}`;

/**
 * What the move dialog says about photos that won't move, or undefined when there are none. A
 * zero count says nothing, so it's left out.
 */
export function stayPutText(undecided: number, inPlace: number): string | undefined {
	const parts = [
		undecided > 0 && `${undecided} undecided photo${undecided === 1 ? '' : 's'}`,
		inPlace > 0 && `${inPlace} already in place`
	].filter(Boolean);
	if (parts.length === 0) return undefined;
	return `${parts.join(' and ')} ${undecided + inPlace === 1 ? 'stays' : 'stay'} put.`;
}

const macSymbols = { Control: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };

/**
 * A shortcut as the platform shows it, from its aria-keyshortcuts form like "Meta+Shift+M":
 * ⇧⌘M on a Mac, with the modifiers in Apple's order, and Ctrl+Shift+M elsewhere.
 */
export function shortcutLabel(shortcut: string, mac: boolean): string {
	const keys = shortcut.split('+');
	if (!mac) return keys.map((key) => (key === 'Control' ? 'Ctrl' : key)).join('+');
	const symbols = Object.entries(macSymbols)
		.filter(([name]) => keys.includes(name))
		.map(([, symbol]) => symbol);
	return [...symbols, keys.at(-1)].join('');
}

/** What the move dialog calls a move or undo under way: its title and its progress bar's name. */
export const movingLabels = (undo: boolean) =>
	undo
		? { title: 'Putting photos back', progress: 'Photos put back' }
		: { title: 'Moving photos', progress: 'Photos moved' };

/** The window title, which screen readers and the Window menu read: the open folder's name first. */
export const windowTitle = (folder: string | undefined): string =>
	folder ? `${folder} - swipe` : 'swipe';

const units = ['B', 'KB', 'MB', 'GB', 'TB'];

/** File sizes the way Finder shows them: powers of 1000, one decimal past MB. */
export function formatBytes(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	const digits = unit >= 2 && value < 100 ? 1 : 0;
	return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatPercent(share: number): string {
	return `${Math.round(share * 100)}%`;
}

export function formatDuration(ms: number): string {
	return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

/** Capture time in the viewer's locale, from exiftool's ISO string (which may lack a zone). */
export function formatCaptured(iso: string): string {
	// Date() reads exiftool's "0000:00:00" (a camera with no clock set) as the year 2000.
	const date = /^\d{4}-\d{2}-\d{2}T/.test(iso) ? new Date(iso) : undefined;
	if (!date || Number.isNaN(date.getTime())) return iso;
	return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
