import type { Decision, Filter } from '../../shared/types.ts';

export const decisionLabel: Record<Decision, string> = { super: 'Super', hot: 'Hot', not: 'Not' };

export const filterLabel: Record<Filter, string> = {
	all: 'All',
	undecided: 'Undecided',
	...decisionLabel
};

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
