import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromeTarget, nodeTarget } from '../vite.targets.mts';

// Resolved the way the electron package's own index.js finds its binary.
const electronDir = dirname(createRequire(import.meta.url).resolve('electron/package.json'));
const electron = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8'));

describe('build targets', () => {
	it("should be the pinned Electron's Node and Chromium", () => {
		// Act
		const targets = execFileSync(
			electron,
			['-p', '[`node${process.versions.node}`, `chrome${process.versions.chrome}`].join(" ")'],
			{ env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }
		);

		// Assert: Vite targets name major versions only.
		expect(targets.trim().replaceAll(/\.[\d.]+/g, '')).toBe(`${nodeTarget} ${chromeTarget}`);
	});
});
