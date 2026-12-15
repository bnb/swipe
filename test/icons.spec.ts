import { copyFile, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { iconSource, linuxSizes, writeIcons } from '../build/icons.mts';

let dir: string;
let source: string;
let out: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-icons-'));
	source = join(dir, 'icon.svg');
	out = join(dir, 'icons');
	await copyFile(iconSource, source);
});

afterEach(() => rm(dir, { recursive: true, force: true }));

describe('writeIcons', () => {
	it('should write the macOS, Windows and Linux icons and the Squirrel loading picture', async () => {
		// Act
		await writeIcons(source, out);

		// Assert
		expect((await readFile(join(out, 'icon.icns'))).subarray(0, 4).toString()).toBe('icns');
		expect([...(await readFile(join(out, 'icon.ico'))).subarray(0, 4)]).toEqual([0, 0, 1, 0]);
		const pngs = await Promise.all(
			linuxSizes.map((size) => sharp(join(out, `icon-${size}.png`)).metadata())
		);
		expect(pngs.map(({ format, width, height }) => [format, width, height])).toEqual(
			linuxSizes.map((size) => ['png', size, size])
		);
		expect(await sharp(join(out, 'loading.gif')).metadata()).toMatchObject({ format: 'gif' });
	});

	it('should redo the icons only once the SVG changes', async () => {
		// Arrange
		await writeIcons(source, out);
		const written = (await stat(join(out, 'loading.gif'))).mtimeMs;

		// Act
		await writeIcons(source, out);
		const unchanged = (await stat(join(out, 'loading.gif'))).mtimeMs;
		const later = new Date(written + 60_000);
		await utimes(source, later, later);
		await writeIcons(source, out);

		// Assert
		expect(unchanged).toBe(written);
		expect((await stat(join(out, 'loading.gif'))).mtimeMs).toBeGreaterThan(written);
	});
});
