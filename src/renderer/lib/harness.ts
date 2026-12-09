import type { AppState, PaintTimings, PerfProbe, Screen } from '../../shared/harness.ts';
import { own } from '../../shared/session.ts';
import type { Culler } from './culler.svelte.ts';
import { TimingBuffer, type LongAnimationFrame } from './paint-timing.ts';

interface LayoutShift extends PerformanceEntry {
	value: number;
	hadRecentInput: boolean;
	sources: { node: Node | null }[];
}

declare global {
	interface Window {
		swipeHarness?: {
			state: () => AppState;
			open: (path: string) => Promise<void>;
			/** Event Timing and Long Animation Frame entries that overlap `start` to `end`. */
			timings: (start: number, end: number) => PaintTimings;
			perf: () => PerfProbe;
		};
	}
}

function screenOf(culler: Culler): Screen {
	const { status } = culler;
	if (status.kind !== 'ready') return status.kind;
	if (culler.items.length === 0) return 'empty';
	if (culler.list.length === 0) return 'filtered-empty';
	return culler.done ? 'done' : 'viewer';
}

const fileCount = (culler: Culler) =>
	culler.items.reduce(
		(sum, photo) =>
			sum +
			Number(Boolean(photo.jpeg)) +
			Number(Boolean(photo.raw)) +
			(photo.sidecars?.length ?? 0),
		0
	);

/** What the canvas on screen holds, set by the draw call itself. */
const drawn = () =>
	document.querySelector<HTMLCanvasElement>('[data-viewer] canvas[data-shown]')?.dataset.drawn;

/** Lets the harness read state and open folders. Only wired up when launched by the harness. */
export function exposeHarness(culler: Culler): void {
	let layoutShift = 0;
	const shiftSources: string[] = [];
	new PerformanceObserver((list) => {
		for (const entry of list.getEntries() as LayoutShift[]) {
			// Like CLS, shifts right after a key press are the expected answer to it.
			if (entry.hadRecentInput) continue;
			layoutShift += entry.value;
			for (const source of entry.sources) {
				const node = source.node instanceof Element ? source.node : source.node?.parentElement;
				shiftSources.push(
					node
						? `<${node.tagName.toLowerCase()} class="${node.className}">${node.textContent?.slice(0, 40) ?? ''}`
						: 'unknown'
				);
			}
		}
	}).observe({ type: 'layout-shift', buffered: true });

	const timings = new TimingBuffer();
	const events = new PerformanceObserver((list) =>
		timings.addEvents(list.getEntries() as PerformanceEventTiming[])
	);
	// 16 ms is the lowest threshold allowed, and anything shorter fits in a frame anyway.
	events.observe({
		type: 'event',
		buffered: true,
		durationThreshold: 16
	} as PerformanceObserverInit);
	const frames = new PerformanceObserver((list) =>
		timings.addFrames(list.getEntries() as unknown as LongAnimationFrame[])
	);
	frames.observe({ type: 'long-animation-frame', buffered: true });

	window.swipeHarness = {
		open: (path) => culler.open(path),
		timings: (start, end) => {
			// Entries can be queued without their callback having run yet.
			timings.addEvents(events.takeRecords() as PerformanceEventTiming[]);
			timings.addFrames(frames.takeRecords() as unknown as LongAnimationFrame[]);
			return timings.during(start, end);
		},
		perf: () => ({
			total: culler.list.length,
			files: fileCount(culler),
			drawn: drawn(),
			paints: culler.paints
		}),
		state: () => {
			const canvas = document.querySelector<HTMLElement>('[data-viewer]');
			const item = culler.current;
			return {
				screen: screenOf(culler),
				stats: culler.showStats,
				exportDialog: culler.confirmExport,
				moveDialog: culler.move?.step,
				folder: culler.folderPath,
				error: culler.status.kind === 'error' ? culler.status.reason : undefined,
				filter: culler.filter,
				cursor: culler.cursor,
				total: culler.list.length,
				files: fileCount(culler),
				current: item && {
					id: item.id,
					jpeg: item.jpeg,
					raw: item.raw,
					decision: own(culler.decisions, item.id)?.decision
				},
				displayed: canvas
					? {
							id: canvas.dataset.id,
							variant: canvas.dataset.variant,
							state: canvas.dataset.state,
							label: canvas.getAttribute('aria-label') ?? undefined,
							drawn: drawn()
						}
					: undefined,
				info: culler.showInfo,
				raw: culler.showRaw,
				hint: culler.settings?.hintSeen === false,
				decisions: Object.fromEntries(
					Object.entries(culler.decisions).map(([id, record]) => [id, record.decision])
				),
				undoDepth: culler.session.undo.length,
				streak: culler.streak,
				pace: culler.pace,
				prefetch: culler.cache?.describe() ?? {},
				paints: culler.paints,
				blankFrames: culler.blankFrames,
				layoutShift,
				shiftSources: shiftSources.slice(-10),
				unlocked: Object.keys(culler.settings?.achievements ?? {})
			};
		}
	};
}
