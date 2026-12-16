// Drives one running copy of the app through Playwright's Electron support, and checks the
// invariants every step must keep. Both the scripted runner and drive mode sit on top of this.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { _electron, type ElectronApplication, type Page } from '@playwright/test';
import type { AppState, PaintTimings } from '../src/shared/harness.ts';

export const root = join(import.meta.dirname, '..');

/** Newest modification time of any file under `dir`. */
function newest(dir: string): number {
	return Math.max(
		0,
		...readdirSync(dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => statSync(join(entry.parentPath, entry.name)).mtimeMs)
	);
}

/** Builds the production bundles the harness runs, when sources are newer than the last build. */
export function ensureBuilt(force = false): void {
	const built = join(root, '.vite', 'build', 'main.cjs');
	const stale = force || !existsSync(built) || newest(join(root, 'src')) > statSync(built).mtimeMs;
	if (!stale) return;
	// Build output goes to stderr so drive mode's stdout stays one JSON object per line.
	const result = spawnSync('pnpm', ['exec', 'electron-forge', 'package'], {
		cwd: root,
		stdio: ['ignore', 2, 2]
	});
	if (result.status !== 0) throw new Error('electron-forge package failed');
}

export interface Violation {
	invariant: 'console' | 'displayed' | 'paint-budget' | 'layout-shift' | 'blank-frame' | 'a11y';
	detail: string;
	/** For a paint over budget: what the renderer was doing between key down and the frame. */
	timings?: PaintTimings;
}

export interface Checkpoint {
	state: AppState;
	violations: Violation[];
	paints: AppState['paints'];
	console: string[];
}

export interface SessionOptions {
	userData: string;
	/** Paint budget in ms for photos that were decoded before the key went down. */
	paintBudgetMs?: number;
	/** Slows each step of a move down, so a test can kill the app in the middle of one. */
	moveStepDelayMs?: number;
}

export class AppSession {
	app!: ElectronApplication;
	page!: Page;
	#console: string[] = [];
	#seenPaints = 0;
	#blankFrames = 0;
	#layoutShift = 0;
	#auditedScreens = new Set<string>();

	readonly options: SessionOptions;

	constructor(options: SessionOptions) {
		this.options = options;
	}

	/** Starts the app; `folder` is passed on the command line, as `swipe <folder>` would. */
	async launch(folder?: string): Promise<void> {
		this.app = await _electron.launch({
			args: folder ? ['.', folder] : ['.'],
			cwd: root,
			env: {
				...process.env,
				SWIPE_USER_DATA: this.options.userData,
				SWIPE_HARNESS: '1',
				SWIPE_MOVE_STEP_DELAY_MS: String(this.options.moveStepDelayMs ?? 0)
			}
		});
		this.page = await this.app.firstWindow();
		this.page.on('console', (message) => {
			if (message.type() === 'error' || message.type() === 'warning') {
				this.#console.push(`${message.type()}: ${message.text()}`);
			}
		});
		this.page.on('pageerror', (error) => this.#console.push(`pageerror: ${error.message}`));
		await this.page.waitForFunction(() => window.swipeHarness !== undefined);
		// A window with keyboard focus gets whatever is typed on the desktop mid-run, and an app in
		// the Dock can become the active one in front of it; Playwright's keys need neither.
		const { focused, inDock } = await this.app.evaluate(async ({ app, BrowserWindow }) => {
			const [shown] = BrowserWindow.getAllWindows();
			if (!shown) throw new Error('the app has no window');
			while (!shown.isVisible()) await new Promise((resolve) => setTimeout(resolve, 10));
			return { focused: shown.isFocused(), inDock: app.dock?.isVisible() ?? false };
		});
		if (focused) throw new Error('the app window took keyboard focus');
		if (inDock) throw new Error('the app shows in the Dock, so it can come to the front');
		this.#seenPaints = 0;
		this.#blankFrames = 0;
		this.#layoutShift = 0;
	}

	async close(): Promise<void> {
		// A killed app has nothing left to close.
		await this.app.close().catch(() => undefined);
	}

	async relaunch(folder?: string): Promise<void> {
		await this.close();
		await this.launch(folder);
	}

	async state(): Promise<AppState> {
		// As JSON, because Playwright rebuilds objects by assignment, which turns a photo id like
		// `__proto__` into a prototype instead of a key.
		const json = await this.page.evaluate(() => {
			if (!window.swipeHarness) throw new Error('harness hooks missing');
			return JSON.stringify(window.swipeHarness.state());
		});
		return JSON.parse(json) as AppState;
	}

	async open(path: string): Promise<void> {
		await this.page.evaluate((folder) => window.swipeHarness?.open(folder), path);
	}

	async key(name: string, times = 1, delayMs = 0): Promise<void> {
		for (let index = 0; index < times; index++) {
			await this.page.keyboard.press(name);
			if (delayMs > 0) await this.page.waitForTimeout(delayMs);
		}
	}

	async hold(name: string): Promise<void> {
		await this.page.keyboard.down(name);
	}

	async release(name: string): Promise<void> {
		await this.page.keyboard.up(name);
	}

	/** Plans a move into decision folders, confirms it, and returns the result's heading. */
	async move(): Promise<string> {
		await this.startMove();
		return this.moveResult();
	}

	async startMove(): Promise<void> {
		await this.page.keyboard.press('Meta+Shift+m');
		await this.page.getByRole('button', { name: /^Move \d+ photos?$/ }).click();
	}

	/** Undoes the last move from the open move dialog, and returns the new result's heading. */
	async undoMove(): Promise<string> {
		await this.page.getByRole('button', { name: 'Undo move' }).click();
		return this.moveResult(/^Put back/);
	}

	/** The move result's heading, once it shows. Allow longer than the default for 45,000 photos. */
	async moveResult(heading = /^Moved \d+/, timeout = 60_000): Promise<string> {
		const title = this.page.getByRole('heading', { name: heading });
		await title.waitFor({ timeout });
		return (await title.textContent()) ?? '';
	}

	/** Kills the folder index utility process, and waits until main has started its replacement. */
	async killIndex(): Promise<void> {
		const pid = () =>
			this.app.evaluate(
				({ app }) => app.getAppMetrics().find((metric) => metric.name === 'swipe folder index')?.pid
			);
		const killed = await pid();
		if (killed === undefined) throw new Error('no folder index process to kill');
		process.kill(killed, 'SIGKILL');
		while ([killed, undefined].includes(await pid())) await this.page.waitForTimeout(20);
	}

	/**
	 * Starts a move, kills the app once its journal has logged `steps` steps, and starts the
	 * app again. Counting steps, not time, puts the kill in the middle of the move every run.
	 */
	async killDuringMove(steps: number): Promise<void> {
		await this.startMove();
		const journals = join(this.options.userData, 'moves');
		const started = Date.now();
		const logged = async () => {
			const logs = (await readdir(journals).catch(() => [])).filter((file) =>
				file.endsWith('.log')
			);
			const texts = await Promise.all(logs.map((file) => readFile(join(journals, file), 'utf8')));
			return texts.join('').split('\n').filter(Boolean).length;
		};
		while ((await logged()) < steps && Date.now() - started < 30_000)
			await this.page.waitForTimeout(5);
		this.app.process().kill('SIGKILL');
		await this.launch();
	}

	/** Exports and returns the toast's text. Allow longer than the default for 45,000 sidecars. */
	async exportRatings(timeout?: number): Promise<string> {
		// An earlier export's toast may still be up; only a new one answers this export.
		await this.page.evaluate(() => {
			for (const toast of document.querySelectorAll('[data-sonner-toast]'))
				toast.setAttribute('data-harness-seen', '');
		});
		await this.page.keyboard.press('Meta+e');
		await this.page.getByRole('dialog').getByRole('button', { name: 'Export ratings' }).click();
		const toast = this.page
			.locator('[data-sonner-toast]:not([data-harness-seen])')
			.getByText(/^(Exported|Couldn't export) /);
		await toast.waitFor({ timeout });
		return (await toast.textContent()) ?? '';
	}

	async text(): Promise<string> {
		return this.page.locator('body').innerText();
	}

	/** The page as a screen reader gets it: Playwright's ARIA snapshot, roles and names. */
	async aria(): Promise<string> {
		return this.page.locator('body').ariaSnapshot();
	}

	/** The window's title, as the Window menu and screen readers read it. */
	async title(): Promise<string> {
		return this.app.evaluate(
			({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle() ?? ''
		);
	}

	/**
	 * Clicks an app menu item by its labels, like ['Photo', 'Keep']. The page sees no input from
	 * a menu, so a shift in answer to the click would count against it; like one after a key
	 * press, it's expected, and left out.
	 */
	async menu(labels: string[]): Promise<void> {
		await this.app.evaluate(({ Menu }, path) => {
			let items = Menu.getApplicationMenu()?.items ?? [];
			let found;
			for (const label of path) {
				found = items.find((item) => item.label === label);
				if (!found) throw new Error(`no menu item ${path.join(' > ')}`);
				items = found.submenu?.items ?? [];
			}
			found?.click();
		}, labels);
		await this.settle();
		this.#layoutShift = (await this.state()).layoutShift;
	}

	async screenshot(path: string): Promise<void> {
		await this.page.screenshot({ path });
	}

	/** Waits until the photo at the cursor has finished loading, or there's no photo to wait on. */
	async settle(timeoutMs = 10_000): Promise<void> {
		await this.page.waitForFunction(
			() => {
				const state = window.swipeHarness?.state();
				if (!state) return false;
				if (state.screen === 'loading') return false;
				// 'none' means the photo at the cursor hasn't started loading yet, which isn't settled either.
				const shown = state.displayed?.state;
				return state.screen !== 'viewer' || (shown !== 'loading' && shown !== 'none');
			},
			undefined,
			{ timeout: timeoutMs, polling: 16 }
		);
		// Two frames so the last draw is on screen and its paint timing is recorded.
		await this.page.evaluate(
			() =>
				new Promise((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))
				)
		);
	}

	/** State plus every invariant broken since the last checkpoint. */
	async checkpoint(): Promise<Checkpoint> {
		const state = await this.state();
		const violations: Violation[] = [];
		const consoleLines = this.#console.splice(0);
		for (const line of consoleLines) violations.push({ invariant: 'console', detail: line });

		if (state.screen === 'viewer' && state.current) {
			const expected = state.raw && state.current.raw ? 'raw' : state.current.jpeg ? 'jpeg' : 'raw';
			const wanted = `${state.current.id}:${expected}`;
			const shown = state.displayed;
			// A ready picture must be the one the last draw call put on the canvas, not just the one
			// the view means to show.
			const drawn = shown?.state === 'ready' ? shown.drawn : `${shown?.id}:${shown?.variant}`;
			if (drawn !== wanted) {
				violations.push({
					invariant: 'displayed',
					detail: `cursor is on ${wanted} but ${drawn ?? 'nothing'} is drawn`
				});
			}
		}

		const paints = state.paints.filter((paint) => paint.seq > this.#seenPaints);
		this.#seenPaints = state.paints.at(-1)?.seq ?? this.#seenPaints;
		const budget = this.options.paintBudgetMs ?? 16;
		for (const paint of paints) {
			// Keys closer together than a frame can't each get their own frame; that's reported, not failed.
			if (paint.preloaded && paint.isolated && paint.ms > budget) {
				violations.push({
					invariant: 'paint-budget',
					detail: `${paint.id} took ${paint.ms} ms (budget ${budget} ms)`,
					timings: await this.page.evaluate(
						({ start, end }) => window.swipeHarness?.timings(start, end),
						{ start: paint.start, end: paint.start + paint.ms }
					)
				});
			}
		}

		if (state.blankFrames > this.#blankFrames) {
			violations.push({
				invariant: 'blank-frame',
				detail: `${state.blankFrames - this.#blankFrames} blank frame(s) on preloaded photos`
			});
		}
		this.#blankFrames = state.blankFrames;

		if (state.layoutShift > this.#layoutShift) {
			violations.push({
				invariant: 'layout-shift',
				detail: `layout shifted by ${(state.layoutShift - this.#layoutShift).toFixed(5)}: ${state.shiftSources.join(' | ')}`
			});
		}
		this.#layoutShift = state.layoutShift;

		const screenKey = [
			state.screen,
			state.info && 'info',
			state.stats && 'stats',
			state.exportDialog && 'export',
			state.moveDialog && `move-${state.moveDialog}`
		]
			.filter(Boolean)
			.join('+');
		if (!this.#auditedScreens.has(screenKey)) {
			this.#auditedScreens.add(screenKey);
			violations.push(...(await this.#audit()));
		}
		return { state, violations, paints, console: consoleLines };
	}

	async #audit(): Promise<Violation[]> {
		// Contrast is judged on the settled frame, not halfway through a fade-in.
		await this.page.evaluate(() =>
			Promise.all(
				document
					.getAnimations()
					.filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
					.map((animation) => animation.finished.catch(() => undefined))
			)
		);
		// Legacy mode runs axe in the page itself; the default opens a new page, which Electron can't.
		const results = await new AxeBuilder({ page: this.page })
			.setLegacyMode(true)
			.withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
			.analyze();
		return results.violations.map((violation) => ({
			invariant: 'a11y' as const,
			detail: `${violation.id}: ${violation.help} (${violation.nodes.map((node) => node.target.join(' ')).join(', ')})`
		}));
	}

	/** Copies the app's evlog files into `dir`. */
	async collectLogs(dir: string): Promise<void> {
		const logs = join(this.options.userData, 'logs');
		if (!existsSync(logs)) return;
		await mkdir(dir, { recursive: true });
		for (const file of await readdir(logs)) await cp(join(logs, file), join(dir, file));
	}
}

export async function writeJson(path: string, value: unknown): Promise<void> {
	await writeFile(path, `${JSON.stringify(value, null, '\t')}\n`);
}
