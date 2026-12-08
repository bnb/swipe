import type { AppState, Screen } from '../../shared/harness.ts';
import { own } from '../../shared/session.ts';
import type { Culler } from './culler.svelte.ts';

interface LayoutShift extends PerformanceEntry {
	value: number;
	hadRecentInput: boolean;
	sources: { node: Node | null }[];
}

declare global {
	interface Window {
		swipeHarness?: { state: () => AppState; open: (path: string) => Promise<void> };
	}
}

function screenOf(culler: Culler): Screen {
	const { status } = culler;
	if (status.kind !== 'ready') return status.kind;
	if (culler.items.length === 0) return 'empty';
	if (culler.list.length === 0) return 'filtered-empty';
	return culler.done ? 'done' : 'viewer';
}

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

	window.swipeHarness = {
		open: (path) => culler.open(path),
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
				files: culler.items.reduce(
					(sum, photo) =>
						sum +
						Number(Boolean(photo.jpeg)) +
						Number(Boolean(photo.raw)) +
						(photo.sidecars?.length ?? 0),
					0
				),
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
							drawn: canvas.querySelector('canvas')?.dataset.drawn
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
