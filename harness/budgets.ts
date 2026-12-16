// What `pnpm harness perf` holds swipe to, the same for paired, JPEG-only and RAW-only cards.
// A budget starts as a report and is enforced by the change that meets it, on the layouts it meets.
import type { CardLayout } from '../test/fixtures/generate.ts';

export interface Budget {
	/** The highest passing value. */
	limit: number;
	/** Whether going over fails the run, or is only reported; a list enforces it on those layouts. */
	enforce: boolean | readonly CardLayout[];
	what: string;
}

export const budgets = {
	firstPaintColdMs: {
		limit: 250,
		enforce: true,
		what: 'open to first photo painted, empty preview cache'
	},
	firstPaintWarmMs: {
		limit: 150,
		enforce: true,
		what: 'open to first photo painted, preview cache from the cold run'
	},
	firstPaintDecidedMs: {
		limit: 250,
		enforce: true,
		what: 'open to first photo painted, 90% decided'
	},
	listReadyMs: { limit: 1000, enforce: false, what: 'whole folder listed and in the window' },
	openMainLagMs: { limit: 16, enforce: true, what: 'main event-loop delay during open, max' },
	burstP95Ms: { limit: 16.7, enforce: true, what: '200 decisions at 10/s, key to paint p95' },
	burstMaxMs: { limit: 33, enforce: true, what: '200 decisions at 10/s, key to paint max' },
	burstLongFrames: {
		limit: 0,
		enforce: true,
		what: '200 decisions at 10/s, long animation frames'
	},
	burstFrameDraws: {
		// A neighbour that finishes decoding within a frame of the key can't be drawn ahead in time.
		limit: 4,
		enforce: true,
		what: '200 decisions at 10/s, ready photos drawn in their own frame instead of ahead'
	},
	fastBurstNotReady: {
		limit: 4,
		enforce: false,
		what: '200 decisions at 25/s, photos not decoded in time'
	},
	fastBurstP95Ms: { limit: 16.7, enforce: false, what: '200 decisions at 25/s, key to paint p95' },
	decidedBurstP95Ms: {
		limit: 16.7,
		enforce: true,
		what: '200 decisions at 10/s with 90% decided, p95'
	},
	decidedBurstMaxMs: {
		limit: 33,
		enforce: true,
		what: '200 decisions at 10/s with 90% decided, max'
	},
	decidedBurstLongFrames: {
		limit: 0,
		enforce: true,
		what: '200 decisions at 10/s with 90% decided, long animation frames'
	},
	burstMainLagMs: {
		limit: 16,
		enforce: true,
		what: '200 decisions at 10/s, main event-loop delay, max'
	},
	decidedBurstMainLagMs: {
		limit: 16,
		enforce: true,
		what: '200 decisions at 10/s with 90% decided, main event-loop delay, max'
	},
	mainRssMB: {
		limit: 300,
		enforce: true,
		what: 'main process RSS, peak from launch through 200 decisions and stats'
	},
	moveMainRssMB: {
		// Export, the move plan and the move itself all run on main, and their garbage and buffers keep
		// main at 420 to 440 MB once a move of 45,000 is done. Moving them into the index process is
		// what would bring it down.
		limit: 300,
		enforce: false,
		what: 'main process RSS after exporting, planning and moving every decision'
	},
	rendererMB: { limit: 400, enforce: true, what: 'renderer working set, peak' },
	rendererGrowthMB: {
		limit: 25,
		enforce: false,
		what: 'renderer working set, after the bursts against settled after open'
	},
	exiftoolMB: { limit: 200, enforce: false, what: 'exiftool processes RSS, peak' },
	watchSetupMs: {
		limit: 20,
		enforce: true,
		what: 'main thread CPU from asking for the watcher to it running'
	},
	watchIdleCpuPct: {
		limit: 0.1,
		enforce: true,
		what: 'CPU of the index process holding the watcher, 5 s idle after open, %'
	},
	watchMs: { limit: 500, enforce: true, what: 'a new file lands to the window counting it' },
	watchMainLagMs: {
		limit: 16,
		enforce: true,
		what: 'main event-loop delay while a new file comes in, max'
	},
	statsOpenMs: { limit: 50, enforce: true, what: 'stats open with 90% decided' },
	achievementsP95Ms: {
		limit: 1,
		enforce: true,
		what: 'achievements check after each of 200 decisions with 90% decided, p95'
	},
	exportMsPerSidecar: {
		limit: 30_000 / 45_000,
		enforce: true,
		what: 'export, per sidecar (30 s for 45,000)'
	},
	exportMainLagMs: { limit: 16, enforce: true, what: 'main event-loop delay during export, max' },
	previewsBeyondWindow: {
		limit: 0,
		enforce: true,
		what: 'RAW previews extracted beyond the photos shown and the RAW window, cold'
	},
	previewIndexLoadMs: {
		limit: 20,
		enforce: true,
		what: 'preview cache with 50,000 previews, open to first preview served'
	},
	movedPreviewsExtracted: {
		limit: 0,
		enforce: true,
		what: 'RAW previews extracted again after the folder moved, warm'
	},
	movePlanMsPerPhoto: {
		limit: 2000 / 50_000,
		enforce: true,
		what: 'move plan, per photo (2 s for 50,000)'
	},
	moveMsPerPhoto: {
		limit: 120_000 / 45_000,
		enforce: true,
		what: 'move of every decision on one volume, after its export, per photo (2 min for 45,000)'
	},
	moveMainLagMs: {
		// Paired still reaches about 20 ms at 50,000, in the snapshot after the move, where 45,000
		// decisions come out of the store's object in one task. Enforced on paired too once the store
		// keeps decisions in a Map, in the follow-up to this change.
		limit: 16,
		enforce: ['jpeg', 'raw'],
		what: 'main event-loop delay from confirming a move to its result, max'
	}
} satisfies Record<string, Budget>;

export type Metric = keyof typeof budgets;

export type Measured = Partial<Record<Metric, number>>;

export interface BudgetRow {
	metric: Metric;
	/** Each layout's value; missing where a layout doesn't measure it, like a warm JPEG-only cache. */
	values: Record<string, number | undefined>;
	limit: number;
	enforce: Budget['enforce'];
	/** Layouts over the limit. */
	over: string[];
	/** Layouts over the limit where it's enforced. */
	failing: string[];
}

/** Value at quantile `q` (0 to 1) of `values`, nearest rank; undefined when there are none. */
export function percentile(values: readonly number[], q: number): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = values.toSorted((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

/** Every budget against every layout's numbers, in the order the budgets are listed. */
export function checkBudgets(byLayout: Record<string, Measured>): BudgetRow[] {
	return (Object.entries(budgets) as [Metric, Budget][]).map(([metric, budget]) => {
		const values = Object.fromEntries(
			Object.entries(byLayout).map(([layout, measured]) => [layout, measured[metric]])
		);
		const over = Object.entries(values)
			.filter(([, value]) => value !== undefined && value > budget.limit)
			.map(([layout]) => layout);
		const { enforce } = budget;
		const failing = over.filter(
			(layout) => enforce === true || (enforce !== false && enforce.some((on) => on === layout))
		);
		return { metric, values, limit: budget.limit, enforce, over, failing };
	});
}

/** Rows that fail the run: budgets some layout went over where they're enforced. */
export const failures = (rows: readonly BudgetRow[]): BudgetRow[] =>
	rows.filter((row) => row.failing.length > 0);
