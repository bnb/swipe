// Runs every harness scenario as a Playwright test. core-flow is the end-to-end check of the
// whole loop: hot, not, super, Space for the RAW, the info overlay, undo, export and sidecars.
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { loadScenarios, runScenario } from '../harness/scenario.ts';
import { root } from '../harness/session.ts';

const reportRoot = join(
	root,
	'harness',
	'reports',
	`e2e-${new Date().toISOString().replace(/[:.]/g, '-')}`
);

for (const [name, scenario] of await loadScenarios()) {
	test(name, async () => {
		const result = await runScenario(name, scenario, reportRoot);
		expect(result.failures, `report: ${result.report}`).toEqual([]);
	});
}
