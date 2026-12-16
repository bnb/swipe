// pnpm harness perf [photos] [--layout paired,jpeg,raw] [--sources <dir>]
// Opens card-sized folders in each layout and holds the app to harness/budgets.ts: first paint
// cold, warm and with 90% decided, decisions at 10/s and 25/s, memory, the watcher, stats,
// export, the move plan and the move.
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import {
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile
} from 'node:fs/promises';
import { cpus, loadavg, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Decision, DecisionRecord } from '../src/shared/types.ts';
import { PreviewCache } from '../src/main/cache.ts';
import { listFiles } from '../src/main/index/list.ts';
import { storeVersion } from '../src/main/store.ts';
import { elementAt } from '../src/shared/element-at.ts';
import { pairFiles } from '../src/shared/pairing.ts';
import { defaultPrefetch } from '../src/shared/prefetch.ts';
import { cloneFile } from '../test/fixtures/clone.ts';
import type { CardLayout } from '../test/fixtures/generate.ts';
import { checkBudgets, failures, percentile, type Measured } from './budgets.ts';
import { cleanupRun, prepareRun } from './scenario.ts';
import { AppSession, ensureBuilt, root, writeJson } from './session.ts';

type Mode = 'cold' | 'warm' | 'decided';

interface Burst {
	p50?: number;
	p95?: number;
	max?: number;
	/** Keys that painted; a key pressed before the last one painted never does. */
	painted: number;
	notReady: number;
	/** Ready photos whose frame had to draw them, instead of swapping in one drawn ahead. */
	frameDraws: number;
	longFrames: number;
	longFrameMaxMs: number;
	mainLagMs: number;
}

const layouts: CardLayout[] = ['paired', 'jpeg', 'raw'];
const mb = (bytes: number) => Math.round(bytes / 2 ** 20);

/**
 * Decides the last 90% of the folder, so a run starts on undecided photos with a full store, saved
 * the way the app leaves it on quit: a snapshot with no log, and the totals.
 */
async function seed(
	folder: string,
	userData: string
): Promise<{ decided: number; photos: number }> {
	const items = pairFiles(await listFiles(folder));
	const kinds: Decision[] = ['hot', 'not', 'not', 'super'];
	const from = items.length - Math.floor(items.length * 0.9);
	const meta = {
		camera: 'SONY ILCE-7M4',
		lens: 'FE 24-70mm F2.8 GM II',
		focalLength: 35,
		aperture: 2.8,
		shutter: '1/500',
		iso: 400,
		capturedAt: '2026-11-01T10:00:00.000Z',
		width: 7008,
		height: 4672
	};
	const decisions: Record<string, DecisionRecord> = {};
	const counts: Record<Decision, number> = { hot: 0, not: 0, super: 0 };
	for (const [index, item] of items.slice(from).entries()) {
		const decision = elementAt(kinds, index % kinds.length);
		counts[decision]++;
		decisions[item.id] = {
			decision,
			at: 1796000000000 + index * 900,
			ms: 700,
			meta
		};
	}
	await mkdir(join(userData, 'folders'), { recursive: true });
	const file = `${createHash('sha1').update(folder).digest('hex')}.json`;
	await writeFile(
		join(userData, 'folders', file),
		JSON.stringify({
			version: storeVersion,
			seq: 0,
			path: folder,
			itemCount: items.length,
			decisions,
			exported: {}
		})
	);
	await writeFile(
		join(userData, 'totals.json'),
		JSON.stringify({
			version: storeVersion,
			folders: [{ path: folder, itemCount: items.length, counts }]
		})
	);
	return { decided: items.length - from, photos: items.length };
}

/** One launch of the app on `folder`, with helpers that read numbers out of it. */
class Probe {
	readonly session: AppSession;
	/** Peaks over the run. The GPU process isn't budgeted, but it holds bitmaps drawn on canvases. */
	readonly peaks = { mainRssMB: 0, rendererMB: 0, gpuMB: 0, exiftoolMB: 0 };

	constructor(userData: string) {
		this.session = new AppSession({ userData });
	}

	async launch(): Promise<void> {
		await this.session.launch();
		await this.session.app.evaluate(() => {
			const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks');
			const histogram = monitorEventLoopDelay({ resolution: 5 });
			histogram.enable();
			Object.assign(globalThis, { swipePerfLag: histogram });
		});
	}

	/** The main event loop's longest delay since the last call, in ms. */
	mainLag(): Promise<number> {
		return this.session.app.evaluate(() => {
			const { swipePerfLag } = globalThis as unknown as {
				swipePerfLag: ReturnType<typeof import('node:perf_hooks').monitorEventLoopDelay>;
			};
			const max = Math.round(swipePerfLag.max / 1e6);
			swipePerfLag.reset();
			return max;
		});
	}

	/** Memory now, also kept as peaks. */
	async sample(): Promise<Probe['peaks']> {
		const { app } = this.session;
		const [rss, renderer, gpu] = await app.evaluate(({ app: electron }) => {
			const metrics = electron.getAppMetrics();
			const workingSet = (type: string) =>
				metrics.find((metric) => metric.type === type)?.memory.workingSetSize ?? 0;
			return [process.memoryUsage().rss, workingSet('Tab'), workingSet('GPU')];
		});
		const pid = app.process().pid;
		const children = execFileSync('ps', ['-A', '-o', 'ppid=,rss=,comm='], { encoding: 'utf8' })
			.trim()
			.split('\n')
			.map((line) => line.trim().split(/\s+/))
			.filter(
				([ppid, , ...command]) => Number(ppid) === pid && /perl|exiftool/.test(command.join(' '))
			);
		const now = {
			mainRssMB: mb(rss),
			rendererMB: mb(renderer * 1024),
			gpuMB: mb(gpu * 1024),
			exiftoolMB: mb(children.reduce((sum, [, kb]) => sum + Number(kb), 0) * 1024)
		};
		for (const key of Object.keys(now) as (keyof typeof now)[]) {
			this.peaks[key] = Math.max(this.peaks[key], now[key]);
		}
		return now;
	}

	/** Opens `folder`, and returns when the list arrived and when the first photo was drawn. */
	async open(folder: string): Promise<{ listReadyMs: number; firstPaintMs: number }> {
		const result = await this.session.page.evaluate(async (path) => {
			const harness = window.swipeHarness!;
			const start = performance.now();
			let ready = 0;
			const opened = harness.open(path).then(() => (ready = performance.now() - start));
			await new Promise<void>((resolve, reject) => {
				const stop = setTimeout(() => reject(new Error('nothing painted in 120 s')), 120_000);
				const tick = () => {
					if (!harness.perf().drawn) return requestAnimationFrame(tick);
					clearTimeout(stop);
					resolve();
				};
				tick();
			});
			const firstPaintMs = performance.now() - start;
			await opened;
			return { listReadyMs: ready, firstPaintMs };
		}, folder);
		return {
			listReadyMs: Math.round(result.listReadyMs),
			firstPaintMs: Math.round(result.firstPaintMs)
		};
	}

	/** Two hundred decisions, one every `delayMs`. */
	async burst(delayMs: number): Promise<Burst> {
		const { page } = this.session;
		await this.mainLag();
		const start = await page.evaluate(() => performance.now());
		for (let index = 0; index < 200; index++) {
			await page.keyboard.press('ArrowRight');
			await page.waitForTimeout(delayMs);
		}
		await page.waitForTimeout(1000);
		const end = await page.evaluate(() => performance.now());
		const { paints, frames } = await page.evaluate(
			({ from, to }) => ({
				paints: window.swipeHarness!.perf().paints.filter((paint) => paint.start >= from),
				frames: window.swipeHarness!.timings(from, to).frames
			}),
			{ from: start, to: end }
		);
		const times = paints.map((paint) => paint.ms);
		return {
			p50: percentile(times, 0.5),
			p95: percentile(times, 0.95),
			max: percentile(times, 1),
			painted: paints.length,
			// A key that came before the last one's frame never paints, so count only what painted ready.
			notReady: 200 - paints.filter((paint) => paint.preloaded).length,
			frameDraws: paints.filter((paint) => paint.preloaded && paint.drew).length,
			longFrames: frames.length,
			longFrameMaxMs: Math.round(Math.max(0, ...frames.map((frame) => frame.duration))),
			mainLagMs: await this.mainLag()
		};
	}

	/** How long each recent achievements check took, in ms. */
	achievementMs(): Promise<number[]> {
		return this.session.page.evaluate(() => window.swipeHarness!.perf().achievementMs);
	}

	async statsOpenMs(): Promise<number> {
		const { page } = this.session;
		const start = await page.evaluate(() => performance.now());
		await page.keyboard.press('s');
		const ms = await page.evaluate(async (from) => {
			while (!document.getElementById('stats-title'))
				await new Promise((resolve) => requestAnimationFrame(resolve));
			return performance.now() - from;
		}, start);
		await page.keyboard.press('Escape');
		return Math.round(ms);
	}

	/**
	 * CPU of the folder index process, which holds the watcher, over `ms` of nothing happening, in
	 * percent of one core. Main's own idle CPU (about 1% with the harness attached) isn't the
	 * watcher's.
	 */
	async watcherIdleCpu(ms: number): Promise<number> {
		const cpuSeconds = () =>
			this.session.app.evaluate(
				({ app }) =>
					app.getAppMetrics().find((metric) => metric.name === 'swipe folder index')?.cpu
						.cumulativeCPUUsage ?? 0
			);
		const before = await cpuSeconds();
		await this.session.page.waitForTimeout(ms);
		return (((await cpuSeconds()) - before) * 1000 * 100) / ms;
	}

	/**
	 * The last event in the app's log whose line holds `text`, waiting up to 5 s for it, since the
	 * log is written a moment after the event.
	 */
	async logged<T>(text: string): Promise<(T & { timestamp: string }) | undefined> {
		const logs = join(this.session.options.userData, 'logs');
		for (let tries = 0; tries < 50; tries++) {
			const files = (await readdir(logs).catch(() => [])).filter((file) => file.endsWith('.jsonl'));
			const lines = (await Promise.all(files.map((file) => readFile(join(logs, file), 'utf8'))))
				.join('\n')
				.split('\n')
				.filter((line) => line.includes(text));
			const last = lines.at(-1);
			if (last) return JSON.parse(last) as T & { timestamp: string };
			await this.session.page.waitForTimeout(100);
		}
		return undefined;
	}

	/** Main thread CPU while the last folder's watcher started, from the app's log. */
	async watchSetupMs(): Promise<number | undefined> {
		return (await this.logged<{ watch: { mainMs: number } }>('"action":"start"'))?.watch.mainMs;
	}

	/**
	 * Clones a photo into the folder and times how long the window takes to count it, and how long
	 * main took to hear of it. The Mac's idle CPU and load over the same time say whether a slow
	 * one was the machine.
	 */
	async watchMs(folder: string): Promise<WatchTiming> {
		const dir = join(folder, 'DCIM', '100MSDCF');
		const [first] = (await readdir(dir)).toSorted();
		if (!first) throw new Error(`${dir} has no photos to clone`);
		const added = join(dir, `ZZZ99999${first.slice(first.lastIndexOf('.'))}`);
		const { page } = this.session;
		const before = await page.evaluate(() => window.swipeHarness!.perf().files);
		await this.mainLag();
		const cpuBefore = idleAndTotal();
		const started = Date.now();
		await cloneFile(join(dir, first), added);
		await page.waitForFunction((files) => window.swipeHarness!.perf().files > files, before, {
			timeout: 30_000,
			polling: 10
		});
		const ms = Date.now() - started;
		const after = idleAndTotal();
		const idlePct =
			Math.round(((after.idle - cpuBefore.idle) / (after.total - cpuBefore.total)) * 1000) / 10;
		const event = await this.logged<{ watch: { heardAt?: number } }>('"added":1');
		const heardAt = event?.watch.heardAt;
		await rm(added);
		return {
			ms,
			heardMs: heardAt === undefined ? undefined : heardAt - started,
			mainMs: event && Date.parse(event.timestamp) - started,
			idlePct,
			load: elementAt(loadavg(), 0)
		};
	}

	async exportMs(): Promise<number> {
		const started = Date.now();
		await this.session.exportRatings(600_000);
		return Date.now() - started;
	}

	/** Plans a move of every decision, and leaves the plan open for `move`. */
	async movePlanMs(): Promise<number> {
		const { page } = this.session;
		const started = Date.now();
		await page.keyboard.press('Meta+Shift+m');
		await page.getByRole('button', { name: /^Move \d+ photos?$/ }).waitFor({ timeout: 600_000 });
		return Date.now() - started;
	}

	/**
	 * Confirms the open plan and waits for the result. A move writes every rating first, so
	 * `exportMs` is that export, and `moveMs` the rest: the move itself, from the app's log.
	 */
	async move(): Promise<{
		moved: number;
		moveMs: number;
		exportMs: number;
		wallMs: number;
		mainLagMs: number;
		/** Main's stalls over 16 ms, as [ms from the click, ms of delay], to tell which part stalled. */
		stalls: [number, number][];
	}> {
		const { page } = this.session;
		await this.mainLag();
		const started = Date.now();
		await page.getByRole('button', { name: /^Move \d+ photos?$/ }).click();
		const result = this.session.moveResult(undefined, 3_600_000).then(() => true);
		const stalls: [number, number][] = [];
		let mainLagMs = 0;
		for (let done = false; !done;) {
			done = await Promise.race([result, page.waitForTimeout(250).then(() => false)]);
			const lag = await this.mainLag();
			mainLagMs = Math.max(mainLagMs, lag);
			if (lag > 16) stalls.push([Date.now() - started, lag]);
		}
		const wallMs = Date.now() - started;
		const move = await this.logged<{ move: { moved: number; ms: number } }>('"action":"move"');
		const exported = await this.logged<{ export: { ms: number } }>('"export":{"written"');
		const exportMs = exported?.export.ms ?? 0;
		return {
			moved: move?.move.moved ?? 0,
			moveMs: (move?.move.ms ?? wallMs) - exportMs,
			exportMs,
			wallMs,
			mainLagMs,
			stalls
		};
	}

	close(): Promise<void> {
		return this.session.close();
	}
}

/**
 * What the watcher probe saw, in ms from the clone: `heardMs` is when the index process heard of
 * the file, and `mainMs` when main applied the change, both from main's log.
 */
interface WatchTiming {
	ms: number;
	heardMs?: number;
	mainMs?: number;
	/** The Mac's idle CPU, all cores, from clone to the window counting the file. */
	idlePct: number;
	/** One-minute load average when the window counted it. */
	load: number;
}

/** Every core's idle and total CPU time so far. */
function idleAndTotal(): { idle: number; total: number } {
	const times = cpus().map((cpu) => cpu.times);
	const sum = (pick: (time: (typeof times)[number]) => number) =>
		times.reduce((total, time) => total + pick(time), 0);
	return {
		idle: sum((time) => time.idle),
		total: sum((time) => time.user + time.nice + time.sys + time.idle + time.irq)
	};
}

/** One run of a layout's card in one mode, filling in the metrics that mode measures. */
async function measure(
	mode: Mode,
	folder: string,
	userData: string,
	into: Measured,
	raw: object[]
) {
	const { decided, photos } =
		mode === 'decided' ? await seed(folder, userData) : { decided: 0, photos: 0 };
	const probe = new Probe(userData);
	/** Main's peak before an export or move, which `moveMainRssMB` holds apart. */
	let mainRssMB: number | undefined;
	await probe.launch();
	try {
		await probe.sample();
		const opened = await probe.open(folder);
		const openMainLagMs = await probe.mainLag();
		let settled = await probe.sample();
		for (let second = 0; second < 4; second++) {
			await probe.session.page.waitForTimeout(1000);
			settled = await probe.sample();
		}
		const watchSetupMs = await probe.watchSetupMs();
		const watchIdleCpuPct = await probe.watcherIdleCpu(5000);
		const run: Record<string, unknown> = { mode, decided, ...opened, openMainLagMs, settled };
		Object.assign(run, { watchSetupMs, watchIdleCpuPct });
		raw.push(run);
		if (mode === 'warm') {
			into.firstPaintWarmMs = opened.firstPaintMs;
			return;
		}
		const burst = await probe.burst(100);
		run.burst = burst;
		run.afterBurst = await probe.sample();
		if (mode === 'cold') {
			Object.assign(into, { watchSetupMs, watchIdleCpuPct });
			Object.assign(into, {
				firstPaintColdMs: opened.firstPaintMs,
				listReadyMs: opened.listReadyMs,
				openMainLagMs,
				burstP95Ms: burst.p95,
				burstMaxMs: burst.max,
				burstLongFrames: burst.longFrames,
				burstFrameDraws: burst.frameDraws,
				burstMainLagMs: burst.mainLagMs
			});
			const fast = await probe.burst(40);
			const after = await probe.sample();
			run.fastBurst = fast;
			into.fastBurstNotReady = fast.notReady;
			into.fastBurstP95Ms = fast.p95;
			into.rendererGrowthMB = after.rendererMB - settled.rendererMB;
			const watch = await probe.watchMs(folder);
			run.watch = watch;
			into.watchMs = watch.ms;
			into.watchMainLagMs = await probe.mainLag();
		} else {
			Object.assign(into, {
				firstPaintDecidedMs: opened.firstPaintMs,
				decidedBurstP95Ms: burst.p95,
				decidedBurstMaxMs: burst.max,
				decidedBurstLongFrames: burst.longFrames,
				decidedBurstMainLagMs: burst.mainLagMs,
				achievementsP95Ms: percentile(await probe.achievementMs(), 0.95),
				statsOpenMs: await probe.statsOpenMs()
			});
			await probe.sample();
			mainRssMB = probe.peaks.mainRssMB;
			await probe.mainLag();
			into.exportMsPerSidecar = (await probe.exportMs()) / decided;
			into.exportMainLagMs = await probe.mainLag();
			into.movePlanMsPerPhoto = (await probe.movePlanMs()) / photos;
			const move = await probe.move();
			run.move = move;
			into.moveMsPerPhoto = move.moveMs / move.moved;
			into.moveMainLagMs = move.mainLagMs;
			into.moveMainRssMB = (await probe.sample()).mainRssMB;
		}
		await probe.sample();
	} finally {
		await probe.close();
		Object.assign(raw.at(-1) ?? {}, { peaks: probe.peaks });
		Object.assign(into, {
			mainRssMB: Math.max(into.mainRssMB ?? 0, mainRssMB ?? probe.peaks.mainRssMB),
			rendererMB: Math.max(into.rendererMB ?? 0, probe.peaks.rendererMB),
			exiftoolMB: Math.max(into.exiftoolMB ?? 0, probe.peaks.exiftoolMB)
		});
	}
}

/** RAW previews in a preview cache folder. */
const previewCount = (dir: string) =>
	readdir(dir).then(
		(files) => files.filter((file) => file.endsWith('.jpg')).length,
		() => 0
	);

/**
 * How long a preview cache holding 50,000 previews takes to open and serve one, the median of
 * five fresh opens. Filled through `ensure`, so it measures whatever the cache keeps on disk.
 */
async function indexLoadMs(): Promise<number> {
	const dir = await mkdtemp(join(tmpdir(), 'swipe-perf-cache-'));
	try {
		const filling = new PreviewCache(dir, 2 * 1024 ** 3);
		const keys = Array.from({ length: 50_000 }, (_, index) => `preview-${index}`);
		for (let from = 0; from < keys.length; from += 256) {
			await Promise.all(
				keys
					.slice(from, from + 256)
					.map((key) => filling.ensure(key, (temp) => writeFile(temp, 'jpeg')))
			);
		}
		await filling.flush();
		const times: number[] = [];
		for (let run = 0; run < 5; run++) {
			const cache = new PreviewCache(dir, 2 * 1024 ** 3);
			const started = performance.now();
			await cache.ensure(elementAt(keys, 0), () => Promise.reject(new Error('should be cached')));
			times.push(performance.now() - started);
			await cache.flush();
		}
		return elementAt(
			times.toSorted((a, b) => a - b),
			2
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const format = (value: number | undefined) =>
	value === undefined
		? ''
		: Number.isInteger(value)
			? String(value)
			: value.toFixed(value < 1 ? 3 : 1);

export async function perf(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: { layout: { type: 'string' }, sources: { type: 'string' } }
	});
	const count = Number(positionals[0] ?? 2000);
	const chosen = (values.layout?.split(',') ?? layouts) as CardLayout[];
	ensureBuilt();
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const reportDir = join(root, 'harness', 'reports', `perf-${stamp}`);
	await mkdir(reportDir, { recursive: true });
	const byLayout: Record<string, Measured> = {};
	const raw: Record<string, object[]> = {};
	const previewIndexLoadMs = await indexLoadMs();
	for (const layout of chosen) {
		const started = Date.now();
		const { base, photos } = await prepareRun(`perf-${layout}`, {
			card: { count, layout, sources: values.sources }
		});
		try {
			let folder = await realpath(photos);
			const measured: Measured = { previewIndexLoadMs };
			raw[layout] = [];
			await measure('cold', folder, join(base, 'cold'), measured, raw[layout]);
			// 400 decisions, plus the window ahead of the last: RAW-only wants every picture there.
			const window = layout === 'raw' ? defaultPrefetch.ahead : defaultPrefetch.rawAhead;
			const coldPreviews = await previewCount(join(base, 'cold', 'previews'));
			measured.previewsBeyondWindow = Math.max(0, coldPreviews - (400 + 1 + window));
			// The warm run starts from a clone of the cold run's previews, on the folder moved within
			// its volume, so every preview it needs should already be there. JPEG-only makes none.
			if (layout !== 'jpeg') {
				await mkdir(join(base, 'warm'));
				await cp(join(base, 'cold', 'previews'), join(base, 'warm', 'previews'), {
					recursive: true,
					mode: constants.COPYFILE_FICLONE
				});
				const moved = join(dirname(folder), 'moved');
				await rename(folder, moved);
				folder = moved;
				const warmPreviews = () => previewCount(join(base, 'warm', 'previews'));
				const before = await warmPreviews();
				await measure('warm', folder, join(base, 'warm'), measured, raw[layout]);
				measured.movedPreviewsExtracted = (await warmPreviews()) - before;
			}
			await rm(join(base, 'cold'), { recursive: true, force: true });
			await measure('decided', folder, join(base, 'decided'), measured, raw[layout]);
			byLayout[layout] = measured;
			console.log(`${layout}: measured in ${Math.round((Date.now() - started) / 1000)} s`);
		} finally {
			await cleanupRun(base);
		}
	}
	const rows = checkBudgets(byLayout);
	await writeJson(join(reportDir, 'perf.json'), {
		photos: count,
		sources: values.sources,
		rows,
		raw
	});
	const header = ['metric', ...chosen, 'budget', ''];
	const lines = rows.map((row) => [
		row.metric,
		...chosen.map(
			(layout) => `${format(row.values[layout])}${row.over.includes(layout) ? ' !' : ''}`
		),
		format(row.limit),
		row.enforce === true
			? 'enforced'
			: row.enforce
				? `enforced on ${row.enforce.join(', ')}`
				: 'report'
	]);
	const widths = header.map((_, column) =>
		Math.max(...[header, ...lines].map((line) => elementAt(line, column).length))
	);
	for (const line of [header, ...lines]) {
		console.log(line.map((cell, column) => cell.padEnd(elementAt(widths, column))).join('  '));
	}
	const failed = failures(rows);
	console.log(
		`\n${count} photos. ${failed.length === 0 ? 'Every enforced budget held' : `Over enforced budgets: ${failed.map((row) => `${row.metric} (${row.failing.join(', ')})`).join('; ')}`}. "!" is over budget. Report: ${reportDir}`
	);
	process.exitCode = failed.length > 0 ? 1 : 0;
}
