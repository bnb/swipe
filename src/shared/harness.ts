import type { Decision, Filter } from './types.ts';

export type Screen = 'start' | 'loading' | 'error' | 'empty' | 'filtered-empty' | 'done' | 'viewer';

/** What the app shows and holds at one moment, as the harness reads it. */
export interface AppState {
	screen: Screen;
	stats: boolean;
	exportDialog: boolean;
	/** Which step the move dialog is on, if it's open. */
	moveDialog?: 'plan' | 'moving' | 'result';
	folder?: string;
	error?: string;
	filter: Filter;
	cursor: number;
	total: number;
	/** Files across every photo in the folder, sidecars included, so a test sees a RAW join its JPEG. */
	files: number;
	current?: { id: string; jpeg?: string; raw?: string; decision?: Decision };
	/** Read from the canvas, so it reflects what was last drawn rather than what should be. */
	displayed?: {
		id?: string;
		variant?: string;
		state?: string;
		label?: string;
		/** `id:variant` of the picture the last draw call put on the canvas, if any. */
		drawn?: string;
	};
	info: boolean;
	raw: boolean;
	hint: boolean;
	decisions: Record<string, Decision>;
	undoDepth: number;
	streak: number;
	pace: number;
	prefetch: Record<string, string>;
	paints: { seq: number; id: string; ms: number; preloaded: boolean; isolated: boolean }[];
	blankFrames: number;
	layoutShift: number;
	/** The last elements that moved, for tracking a layout shift down. */
	shiftSources: string[];
	unlocked: string[];
}
