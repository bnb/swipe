// pnpm harness [name...]   run scenarios (all by default) and write a report
// pnpm harness drive       steer the app from stdin, one command per line, one JSON result per line
// pnpm harness perf [n]    card-sized folders in every layout, held to harness/budgets.ts
import { mkdir, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import type { FixtureSpec } from '../test/fixtures/generate.ts';
import {
	cleanupRun,
	loadScenarios,
	prepareRun,
	readSidecars,
	runScenario,
	scenarioDir,
	type Scenario
} from './scenario.ts';
import { perf } from './perf.ts';
import { AppSession, ensureBuilt, root, writeJson } from './session.ts';

const [command = 'run', ...rest] = process.argv.slice(2);

async function run(names: string[]): Promise<void> {
	ensureBuilt();
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const reportRoot = join(root, 'harness', 'reports', stamp);
	await mkdir(reportRoot, { recursive: true });
	const results = [];
	for (const [name, scenario] of await loadScenarios(names)) {
		const result = await runScenario(name, scenario, reportRoot);
		results.push(result);
		console.log(
			`${result.passed ? 'pass' : 'FAIL'}  ${name}${result.passed ? '' : `\n${result.failures.map((failure) => `      ${failure}`).join('\n')}`}`
		);
	}
	const failed = results.filter((result) => !result.passed).length;
	await writeJson(join(reportRoot, 'summary.json'), {
		passed: results.length - failed,
		failed,
		results
	});
	console.log(`\n${results.length - failed} passed, ${failed} failed. Report: ${reportRoot}`);
	process.exitCode = failed > 0 ? 1 : 0;
}

const help = `commands, one per line:
  fixture <scenario name | path to spec.json>   make a fixture folder, print its path
  open <dir>                                   open a folder (no arg: the last fixture)
  key <name> [times] [delayMs]                 press a key, e.g. ArrowRight, z, i, s, Escape, Meta+3
  hold <name> / release <name>                 e.g. hold Space
  export                                       confirm Export Ratings and wait for the result
  move                                         plan a move into folders, confirm it, wait for the result
  undo-move                                    undo the last move from the move dialog
  sidecars                                     XMP ratings in the open folder
  screenshot [name]                            save a PNG, print its path
  state                                        print the app state
  text                                         print the visible text
  relaunch                                     quit and restart with the same data
  wait <ms>
  quit`;

function print(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function drive(): Promise<void> {
	ensureBuilt();
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const reportDir = join(root, 'harness', 'reports', `drive-${stamp}`);
	await mkdir(reportDir, { recursive: true });
	const bases: string[] = [];
	const scratch = await prepareRun('drive', {});
	bases.push(scratch.base);
	const session = new AppSession({ userData: scratch.userData });
	await session.launch();
	let lastFixture: string | undefined;
	let openFolder: string | undefined;
	let shots = 0;
	print({ ok: true, ready: true, report: reportDir, help });

	for await (const line of createInterface({ input: process.stdin })) {
		const [name = '', ...args] = line.trim().split(/\s+/);
		// A missing key name gets Playwright's own unknown-key error back.
		const [keyName = ''] = args;
		if (!name) continue;
		try {
			let extra: Record<string, unknown> = {};
			if (name === 'quit') break;
			else if (name === 'help') extra = { help };
			else if (name === 'fixture') {
				const target = args.join(' ');
				const spec: FixtureSpec = target.endsWith('.json')
					? (JSON.parse(await readFile(resolve(target), 'utf8')) as FixtureSpec)
					: (JSON.parse(await readFile(join(scenarioDir, `${target}.json`), 'utf8')) as Scenario)
							.fixture;
				const made = await prepareRun('drive-fixture', spec);
				bases.push(made.base);
				lastFixture = made.photos;
				extra = { fixture: made.photos };
			} else if (name === 'open') {
				openFolder = args.length > 0 ? resolve(args.join(' ')) : lastFixture;
				if (!openFolder) throw new Error('no folder given and no fixture made yet');
				await session.open(openFolder);
			} else if (name === 'key')
				await session.key(keyName, Number(args[1] ?? 1), Number(args[2] ?? 0));
			else if (name === 'hold') await session.hold(keyName);
			else if (name === 'release') await session.release(keyName);
			else if (name === 'export') extra = { toast: await session.exportRatings() };
			else if (name === 'move') extra = { result: await session.move() };
			else if (name === 'undo-move') extra = { result: await session.undoMove() };
			else if (name === 'sidecars')
				extra = { sidecars: openFolder ? await readSidecars(openFolder) : {} };
			else if (name === 'screenshot') {
				const path = join(
					reportDir,
					`${String(++shots).padStart(3, '0')}-${args[0] ?? 'shot'}.png`
				);
				await session.screenshot(path);
				extra = { screenshot: path };
			} else if (name === 'text') extra = { text: await session.text() };
			else if (name === 'relaunch') await session.relaunch();
			else if (name === 'wait') await session.page.waitForTimeout(Number(args[0] ?? 0));
			else if (name !== 'state') throw new Error(`unknown command "${name}"; send "help"`);
			await session.settle().catch(() => undefined);
			const { state, violations, paints } = await session.checkpoint();
			print({ ok: true, command: line, state, violations, paints, ...extra });
		} catch (error) {
			print({
				ok: false,
				command: line,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}
	await session.close().catch(() => undefined);
	await session.collectLogs(join(reportDir, 'evlog'));
	for (const base of bases) await cleanupRun(base);
}

if (command === 'drive') await drive();
else if (command === 'perf') await perf(rest);
else await run(command === 'run' ? rest : [command, ...rest]);
