import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stripSourceMaps } from '../forge.config.mts';

describe('stripSourceMaps', () => {
	let dir = '';
	afterEach(() => rm(dir, { recursive: true, force: true }));

	it('should delete every .map under .vite and keep the code', async () => {
		// Arrange
		dir = await mkdtemp(join(tmpdir(), 'swipe-package-'));
		const kept = [
			join('.vite', 'build', 'main.cjs'),
			join('.vite', 'renderer', 'main_window', 'assets', 'index.js'),
			'package.json'
		];
		const maps = [
			join('.vite', 'build', 'main.cjs.map'),
			join('.vite', 'renderer', 'main_window', 'assets', 'index.js.map')
		];
		for (const file of [...kept, ...maps]) {
			await mkdir(join(dir, dirname(file)), { recursive: true });
			await writeFile(join(dir, file), '');
		}

		// Act
		await stripSourceMaps(dir);

		// Assert
		const left = await readdir(dir, { recursive: true, withFileTypes: true });
		const files = left
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
		expect(files.toSorted()).toEqual(kept.toSorted());
	});
});
