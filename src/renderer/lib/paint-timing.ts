import type { EventTiming, FrameTiming, PaintTimings, ScriptTiming } from '../../shared/harness.ts';

/** How many entries of each kind to keep; the harness asks after every step, so a few hundred is plenty. */
const kept = 200;
/** Scripts kept per frame, longest first; past these they rarely explain the frame. */
const topScripts = 3;

/** The fields read from a Long Animation Frame entry, which TypeScript's DOM types don't have yet. */
export type LongAnimationFrame = Omit<FrameTiming, 'scripts'> & {
	scripts: readonly ScriptTiming[];
};

const overlaps = (entry: { startTime: number; duration: number }, start: number, end: number) =>
	entry.startTime <= end && entry.startTime + entry.duration >= start;

/** The latest Event Timing and Long Animation Frame entries, so a slow paint can show what ran during it. */
export class TimingBuffer {
	#events: EventTiming[] = [];
	#frames: FrameTiming[] = [];

	addEvents(entries: readonly EventTiming[]): void {
		const trimmed = entries.map(
			({ name, startTime, duration, processingStart, processingEnd, interactionId }) => ({
				name,
				startTime,
				duration,
				processingStart,
				processingEnd,
				interactionId
			})
		);
		this.#events = [...this.#events, ...trimmed].slice(-kept);
	}

	addFrames(entries: readonly LongAnimationFrame[]): void {
		const trimmed = entries.map((entry) => ({
			startTime: entry.startTime,
			duration: entry.duration,
			blockingDuration: entry.blockingDuration,
			renderStart: entry.renderStart,
			styleAndLayoutStart: entry.styleAndLayoutStart,
			scripts: entry.scripts
				.toSorted((a, b) => b.duration - a.duration)
				.slice(0, topScripts)
				.map(({ sourceURL, sourceFunctionName, invoker, duration }) => ({
					sourceURL,
					sourceFunctionName,
					invoker,
					duration
				}))
		}));
		this.#frames = [...this.#frames, ...trimmed].slice(-kept);
	}

	/** Entries that were running at any moment from `start` to `end`. */
	during(start: number, end: number): PaintTimings {
		return {
			events: this.#events.filter((entry) => overlaps(entry, start, end)),
			frames: this.#frames.filter((entry) => overlaps(entry, start, end))
		};
	}
}
