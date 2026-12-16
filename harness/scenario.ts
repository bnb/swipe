// Scenarios are JSON files in harness/scenarios: a fixture folder to generate and steps to take.
// Adding a scenario means adding a file; this module runs one and writes its report.
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { ExifTool } from 'exiftool-vendored';
import { listFiles } from '../src/main/index/list.ts';
import type { AppState } from '../src/shared/harness.ts';
import { elementAt } from '../src/shared/element-at.ts';
import { own } from '../src/shared/own.ts';
import { itemId } from '../src/shared/pairing.ts';
import type { Decision } from '../src/shared/types.ts';
import { writeFixture, type FixtureFile, type FixtureSpec } from '../test/fixtures/generate.ts';
import {
	corruptDecisions,
	exists,
	intactProblems,
	onOtherVolume,
	photoHashes,
	setReadOnly
} from './files.ts';
import { AppSession, root, writeJson, type Violation } from './session.ts';

export interface Expectation {
	screen?: AppState['screen'];
	cursor?: number;
	total?: number;
	/** Id of the photo at the cursor. */
	current?: string;
	/** Decision of the photo at the cursor; null for undecided. */
	decision?: Decision | null;
	/** Decisions by id; null means undecided. Ids not listed aren't checked. */
	decisions?: Record<string, Decision | null>;
	/** How many photos have a decision. */
	decided?: number;
	variant?: 'jpeg' | 'raw';
	displayState?: 'ready' | 'error' | 'missing';
	info?: boolean;
	raw?: boolean;
	hint?: boolean;
	stats?: boolean;
	filter?: AppState['filter'];
	/** Strings the visible text must contain. */
	text?: string[];
	notText?: string[];
	/** Strings the ARIA snapshot (roles and accessible names, as Playwright writes them) must contain. */
	aria?: string[];
	/** The window title. */
	title?: string;
	/** Sidecar file name to the XMP rating it must hold. */
	sidecars?: Record<string, number>;
	/** Achievement ids that must be unlocked. */
	unlocked?: string[];
	/** For open steps: the first photo must be drawn within this many ms. */
	openWithinMs?: number;
	/** Paths under the fixture folder that must exist (true) or not (false). */
	files?: Record<string, boolean>;
	/** The step's last paint, the photo left on screen, must take at most this many ms. */
	lastPaintMs?: number;
}

type Action =
	| { open: true | string }
	| { key: string; times?: number; delayMs?: number }
	| { hold: string }
	| { release: string }
	| { export: true }
	/** "folder" relaunches with the fixture folder on the command line. */
	| { relaunch: true | 'folder' }
	| { wait: number }
	/** Plan a move into decision folders and confirm it. */
	| { move: true }
	/** Undo the last move from the move result dialog. */
	| { undoMove: true }
	/** Start a move, kill the app once its journal has logged this many steps, and start it again. */
	| { killDuringMove: number }
	/** Kill the folder index process, as a crash would. Photos keep coming from the one replacing it. */
	| { killIndex: true }
	/** Put this decision folder on another volume (a small disk image), before opening. */
	| { otherVolume: string }
	/** Make the fixture folder read-only (true) or writable again (false). */
	| { readOnly: boolean }
	/** Make the app's saved decisions read-only (true), so saving one fails, or writable again. */
	| { readOnlyData: boolean }
	/** Quit, garble every saved folder's decisions, and start again. */
	| { corruptDecisions: true }
	/** Add files to the open folder from outside the app, then wait for it to notice. */
	| { addFiles: FixtureFile[] }
	/** Delete files from the open folder from outside the app, then wait for it to notice. */
	| { removeFiles: string[] }
	/**
	 * Rename files or folders from outside the app, `[from, to]` relative to the open folder, then
	 * wait for it to notice. `../` reaches out of the folder, to drag things in and out.
	 */
	| { moveFiles: [string, string][] }
	/** Click an app menu item by its labels, like ["Photo", "Keep"]. */
	| { menu: string[] };

export type Step = Action & { label?: string; expect?: Expectation };

export interface Scenario {
	description: string;
	fixture: FixtureSpec;
	paintBudgetMs?: number;
	/** Pause after each step of a move, so `killDuringMove` lands in the middle of one. */
	moveStepDelayMs?: number;
	steps: Step[];
}

export interface StepResult {
	index: number;
	label: string;
	ms: number;
	failures: string[];
	violations: Violation[];
	paints: AppState['paints'];
	screenshot: string;
	state: AppState;
}

export interface ScenarioResult {
	name: string;
	passed: boolean;
	failures: string[];
	steps: number;
	openMs: number[];
	paints: { count: number; preloaded: number; p50?: number; p95?: number; max?: number };
	/** Paints over budget with what ran during them, so summary.json explains each miss. */
	slowPaints: (Violation & { step: number })[];
	report: string;
}

export const scenarioDir = join(root, 'harness', 'scenarios');

export async function loadScenarios(names: string[] = []): Promise<[string, Scenario][]> {
	const files = (await readdir(scenarioDir)).filter((file) => file.endsWith('.json')).toSorted();
	const wanted =
		names.length === 0 ? files : files.filter((file) => names.includes(basename(file, '.json')));
	return Promise.all(
		wanted.map(
			async (file) =>
				[
					basename(file, '.json'),
					JSON.parse(await readFile(join(scenarioDir, file), 'utf8')) as Scenario
				] as [string, Scenario]
		)
	);
}

function describeStep(step: Step): string {
	if ('open' in step) return step.open === true ? 'open' : `open ${step.open}`;
	if ('key' in step) return `key ${step.key}${step.times ? ` x${step.times}` : ''}`;
	if ('hold' in step) return `hold ${step.hold}`;
	if ('release' in step) return `release ${step.release}`;
	if ('export' in step) return 'export';
	if ('relaunch' in step) return step.relaunch === true ? 'relaunch' : 'relaunch with folder';
	if ('wait' in step) return `wait ${step.wait}`;
	if ('killDuringMove' in step) return 'kill during move';
	if ('killIndex' in step) return 'kill the folder index';
	if ('otherVolume' in step) return `${step.otherVolume} on another volume`;
	if ('readOnly' in step) return step.readOnly ? 'read-only' : 'writable';
	if ('readOnlyData' in step) return step.readOnlyData ? 'read-only data' : 'writable data';
	if ('addFiles' in step) return 'add files';
	if ('removeFiles' in step) return 'remove files';
	if ('moveFiles' in step) return 'move files';
	if ('menu' in step) return `menu ${step.menu.join(' > ')}`;
	if ('undoMove' in step) return 'undo move';
	if ('corruptDecisions' in step) return 'corrupt decisions';
	return 'move';
}

const percentile = (sorted: number[], share: number) =>
	sorted.length === 0
		? undefined
		: sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];

export async function readSidecars(dir: string): Promise<Record<string, number | undefined>> {
	const exiftool = new ExifTool();
	try {
		const names = (await readdir(dir)).filter((name) => name.endsWith('.xmp'));
		const tags = await Promise.all(names.map((name) => exiftool.read(join(dir, name))));
		return Object.fromEntries(names.map((name, index) => [name, elementAt(tags, index).Rating]));
	} finally {
		await exiftool.end();
	}
}

async function check(
	expect: Expectation,
	session: AppSession,
	state: AppState,
	photos: string,
	openMs: number,
	paints: AppState['paints']
): Promise<string[]> {
	const failures: string[] = [];
	const same = (label: string, actual: unknown, wanted: unknown) => {
		if (wanted !== undefined && JSON.stringify(actual) !== JSON.stringify(wanted)) {
			failures.push(`${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`);
		}
	};
	same('screen', state.screen, expect.screen);
	same('cursor', state.cursor, expect.cursor);
	same('total', state.total, expect.total);
	same('current', state.current?.id, expect.current);
	if (expect.decision !== undefined)
		same('decision', state.current?.decision ?? null, expect.decision);
	for (const [id, decision] of Object.entries(expect.decisions ?? {}))
		same(`decisions.${id}`, own(state.decisions, id) ?? null, decision);
	same('decided', Object.keys(state.decisions).length, expect.decided);
	same('variant', state.displayed?.variant, expect.variant);
	same('displayState', state.displayed?.state, expect.displayState);
	same('info', state.info, expect.info);
	same('raw', state.raw, expect.raw);
	same('hint', state.hint, expect.hint);
	same('stats', state.stats, expect.stats);
	same('filter', state.filter, expect.filter);
	if (expect.text || expect.notText) {
		const text = await session.text();
		for (const wanted of expect.text ?? [])
			if (!text.includes(wanted)) failures.push(`text: missing "${wanted}"`);
		for (const unwanted of expect.notText ?? [])
			if (text.includes(unwanted)) failures.push(`text: unexpected "${unwanted}"`);
	}
	if (expect.aria) {
		const aria = await session.aria();
		for (const wanted of expect.aria)
			if (!aria.includes(wanted)) failures.push(`aria: missing "${wanted}"`);
	}
	if (expect.title !== undefined) same('title', await session.title(), expect.title);
	if (expect.sidecars) same('sidecars', await readSidecars(photos), expect.sidecars);
	for (const id of expect.unlocked ?? [])
		if (!state.unlocked.includes(id)) failures.push(`unlocked: missing ${id}`);
	if (expect.openWithinMs !== undefined && openMs > expect.openWithinMs) {
		failures.push(`open took ${openMs} ms, over ${expect.openWithinMs} ms`);
	}
	for (const [path, wanted] of Object.entries(expect.files ?? {})) {
		if ((await exists(join(photos, path))) !== wanted)
			failures.push(`files: ${path} should${wanted ? '' : "n't"} exist`);
	}
	const last = paints.at(-1);
	if (expect.lastPaintMs !== undefined && (!last || last.ms > expect.lastPaintMs)) {
		failures.push(`last paint took ${last?.ms ?? 'no'} ms, over ${expect.lastPaintMs} ms`);
	}
	return failures;
}

/** Makes the fixture folder and the app's data directory for one scenario run. */
export async function prepareRun(
	name: string,
	fixture: FixtureSpec
): Promise<{ base: string; photos: string; userData: string }> {
	const base = await mkdtemp(join(tmpdir(), `swipe-harness-${name}-`));
	const photos = join(base, 'photos');
	await writeFixture(photos, fixture);
	return { base, photos, userData: join(base, 'data') };
}

/** Removes a run's temporary files, restoring permissions the fixture or a step took away. */
export async function cleanupRun(base: string): Promise<void> {
	await setReadOnly(join(base, 'photos'), false);
	await setReadOnly(join(base, 'data', 'folders'), false);
	await rm(base, { recursive: true, force: true });
}

/** Waits until the app has seen every file added or removed behind its back. */
/**
 * Renames each `[from, to]`, relative to `photos`, and returns how many photo files the folder
 * gained (or lost, below zero).
 */
async function moveFiles(photos: string, moves: [string, string][]): Promise<number> {
	const inside = (path: string) => !relative(photos, join(photos, path)).startsWith('..');
	let gained = 0;
	for (const [from, to] of moves) {
		const source = join(photos, from);
		const files = (await stat(source)).isDirectory() ? await listFiles(source) : [basename(from)];
		const count = files.filter((file) => itemId(file) !== undefined).length;
		gained += (inside(to) ? count : 0) - (inside(from) ? count : 0);
		await mkdir(dirname(join(photos, to)), { recursive: true });
		await rename(source, join(photos, to));
	}
	return gained;
}

async function waitForFiles(session: AppSession, files: number): Promise<void> {
	const started = Date.now();
	while ((await session.state()).files !== files && Date.now() - started < 10_000) {
		await session.page.waitForTimeout(100);
	}
}

export async function runScenario(
	name: string,
	scenario: Scenario,
	reportRoot: string
): Promise<ScenarioResult> {
	const report = join(reportRoot, name);
	await mkdir(report, { recursive: true });
	const { base, photos, userData } = await prepareRun(name, scenario.fixture);
	const session = new AppSession({
		userData,
		paintBudgetMs: scenario.paintBudgetMs,
		moveStepDelayMs: scenario.moveStepDelayMs
	});
	const failures: string[] = [];
	const cleanups: (() => Promise<void>)[] = [];
	// Moves must leave every photo file in exactly one place, byte for byte.
	const original = await photoHashes(photos);
	const openMs: number[] = [];
	const allPaints: AppState['paints'] = [];
	const slowPaints: ScenarioResult['slowPaints'] = [];
	try {
		await session.launch();
		for (const [index, step] of scenario.steps.entries()) {
			const label = step.label ?? describeStep(step);
			const started = performance.now();
			let opened = 0;
			if ('open' in step) {
				await session.open(step.open === true ? photos : join(base, step.open));
			} else if ('key' in step) await session.key(step.key, step.times, step.delayMs);
			else if ('hold' in step) await session.hold(step.hold);
			else if ('release' in step) await session.release(step.release);
			else if ('export' in step) await session.exportRatings();
			else if ('relaunch' in step)
				await session.relaunch(step.relaunch === 'folder' ? photos : undefined);
			else if ('wait' in step) await session.page.waitForTimeout(step.wait);
			else if ('menu' in step) await session.menu(step.menu);
			else if ('move' in step) await session.move();
			else if ('undoMove' in step) await session.undoMove();
			else if ('killDuringMove' in step) await session.killDuringMove(step.killDuringMove);
			else if ('killIndex' in step) await session.killIndex();
			else if ('otherVolume' in step)
				cleanups.push(await onOtherVolume(base, photos, step.otherVolume));
			else if ('readOnly' in step) await setReadOnly(photos, step.readOnly);
			else if ('readOnlyData' in step)
				await setReadOnly(join(userData, 'folders'), step.readOnlyData);
			else if ('corruptDecisions' in step) {
				await session.close();
				await corruptDecisions(userData);
				await session.launch();
			} else if ('addFiles' in step) {
				const before = (await session.state()).files;
				await writeFixture(photos, { files: step.addFiles });
				await waitForFiles(session, before + step.addFiles.length);
			} else if ('removeFiles' in step) {
				const before = (await session.state()).files;
				for (const file of step.removeFiles) await rm(join(photos, file));
				await waitForFiles(session, before - step.removeFiles.length);
			} else {
				const before = (await session.state()).files;
				await waitForFiles(session, before + (await moveFiles(photos, step.moveFiles)));
			}
			await session.settle();
			const ms = Math.round(performance.now() - started);
			if ('open' in step) {
				opened = ms;
				openMs.push(ms);
			}
			const checkpoint = await session.checkpoint();
			allPaints.push(...checkpoint.paints);
			for (const violation of checkpoint.violations)
				if (violation.invariant === 'paint-budget')
					slowPaints.push({ step: index + 1, ...violation });
			let stepFailures = step.expect
				? await check(step.expect, session, checkpoint.state, photos, opened, checkpoint.paints)
				: [];
			// Some changes land a moment after their key, like stats waiting on the store's last write,
			// so an expectation gets two seconds to come true.
			const deadline = performance.now() + 2000;
			while (step.expect && stepFailures.length > 0 && performance.now() < deadline) {
				await session.page.waitForTimeout(50);
				const state = await session.state();
				stepFailures = await check(step.expect, session, state, photos, opened, checkpoint.paints);
			}
			const touchesFiles = ['move', 'undoMove', 'killDuringMove', 'relaunch'].some(
				(key) => key in step
			);
			if (touchesFiles) {
				for (const problem of await intactProblems(photos, original))
					stepFailures.push(`files: ${problem}`);
			}
			const screenshot = join(
				report,
				`${String(index + 1).padStart(2, '0')}-${label.replace(/[^a-z0-9]+/gi, '-')}.png`
			);
			await session.screenshot(screenshot);
			const result: StepResult = {
				index: index + 1,
				label,
				ms,
				failures: stepFailures,
				violations: checkpoint.violations,
				paints: checkpoint.paints,
				screenshot,
				state: checkpoint.state
			};
			await appendFile(join(report, 'steps.ndjson'), `${JSON.stringify(result)}\n`);
			failures.push(
				...stepFailures.map((failure) => `step ${index + 1} (${label}): ${failure}`),
				...checkpoint.violations.map(
					(violation) => `step ${index + 1} (${label}): ${violation.invariant}: ${violation.detail}`
				)
			);
		}
	} catch (error) {
		failures.push(`crashed: ${error instanceof Error ? error.message : String(error)}`);
		await session.page?.screenshot({ path: join(report, 'crash.png') }).catch(() => undefined);
	} finally {
		await session.close().catch(() => undefined);
		await session.collectLogs(join(report, 'evlog'));
		for (const cleanup of cleanups) await cleanup();
		await cleanupRun(base);
	}
	const sorted = allPaints
		.filter((paint) => paint.preloaded)
		.map((paint) => paint.ms)
		.toSorted((a, b) => a - b);
	const result: ScenarioResult = {
		name,
		passed: failures.length === 0,
		failures,
		steps: scenario.steps.length,
		openMs,
		paints: {
			count: allPaints.length,
			preloaded: sorted.length,
			p50: percentile(sorted, 0.5),
			p95: percentile(sorted, 0.95),
			max: sorted.at(-1)
		},
		slowPaints,
		report
	};
	await writeJson(join(report, 'result.json'), result);
	return result;
}
