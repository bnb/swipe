import type { Decision, Filter } from './types.ts';

/** One photo's paint, timed from key down until its frame is out. */
export interface Paint {
	/** Counts up from 1, so readers can tell new paints from ones they've seen. */
	seq: number;
	id: string;
	/** When the key went down, on the page's performance clock. */
	start: number;
	ms: number;
	/** Whether the picture was decoded before the key went down. */
	preloaded: boolean;
	/** Whether no other key came before this one's frame, so its time is its own. */
	isolated: boolean;
	/** Whether the frame drew the picture, rather than showing one drawn ahead. */
	drew: boolean;
}

/** An Event Timing entry, cut down to what explains a slow paint. */
export interface EventTiming {
	name: string;
	startTime: number;
	duration: number;
	processingStart: number;
	processingEnd: number;
	interactionId: number;
}

/** A script that ran in a long animation frame. */
export interface ScriptTiming {
	sourceURL: string;
	sourceFunctionName: string;
	invoker: string;
	duration: number;
}

/** A Long Animation Frame entry, cut down to its timings and its longest scripts. */
export interface FrameTiming {
	startTime: number;
	duration: number;
	blockingDuration: number;
	renderStart: number;
	styleAndLayoutStart: number;
	scripts: ScriptTiming[];
}

/** What the renderer recorded while a paint was in flight. */
export interface PaintTimings {
	events: EventTiming[];
	frames: FrameTiming[];
}

/** The few numbers the perf runner polls, cheap at any folder size, unlike `AppState`. */
export interface PerfProbe {
	total: number;
	/** Files the window knows of, so a watcher test can see a new one arrive. */
	files: number;
	/** What the canvas on screen holds, `id:variant`, once a photo is drawn. */
	drawn?: string;
	paints: Paint[];
	/** How long each recent achievements check took, in ms, newest last. */
	achievementMs: number[];
}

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
	paints: Paint[];
	blankFrames: number;
	layoutShift: number;
	/** The last elements that moved, for tracking a layout shift down. */
	shiftSources: string[];
	unlocked: string[];
}
