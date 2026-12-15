import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pairFiles } from '../src/shared/pairing.ts';
import { cloneFile } from './fixtures/clone.ts';
import { cardFiles, writeFixture } from './fixtures/generate.ts';

const dirs: string[] = [];
const scratch = async () => {
	const dir = await mkdtemp(join(tmpdir(), 'swipe-card-'));
	dirs.push(dir);
	return dir;
};
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('cardFiles', () => {
	it.each([
		['paired', 3820, 100, 80],
		['jpeg', 2000, 2000, 0],
		['raw', 2000, 0, 2000]
	] as const)('should lay out 2,000 %s photos as %i files', (layout, files, jpegOnly, rawOnly) => {
		// Act
		const card = cardFiles({ count: 2000, layout }, 15);

		// Assert
		expect(card).toHaveLength(files);
		const items = pairFiles(card.map((file) => file.name));
		expect(items).toHaveLength(2000);
		expect(items.filter((item) => !item.raw)).toHaveLength(jpegOnly);
		expect(items.filter((item) => !item.jpeg)).toHaveLength(rawOnly);
	});

	it('should fill DCIM folders the way a camera numbers them', () => {
		// Act
		const card = cardFiles({ count: 2500, layout: 'raw', perFolder: 1000 }, 15);

		// Assert
		expect(card[0]?.name).toBe('DCIM/100MSDCF/DSC00001.ARW');
		expect(card[999]?.name).toBe('DCIM/100MSDCF/DSC01000.ARW');
		expect(card[1000]?.name).toBe('DCIM/101MSDCF/DSC01001.ARW');
		expect(card.at(-1)?.name).toBe('DCIM/102MSDCF/DSC02500.ARW');
		expect(new Set(card.map((file) => file.source))).toEqual(
			new Set(Array.from({ length: 15 }, (_, index) => index))
		);
	});
});

describe('cloneFile', () => {
	it('should make a copy that changes independently, or a link where cloning is unsupported', async () => {
		// Arrange
		const dir = await scratch();
		await writeFile(join(dir, 'a.JPG'), 'photo');

		// Act
		const how = await cloneFile(join(dir, 'a.JPG'), join(dir, 'b.JPG'));

		// Assert
		expect(await readFile(join(dir, 'b.JPG'), 'utf8')).toBe('photo');
		const [a, b] = await Promise.all([stat(join(dir, 'a.JPG')), stat(join(dir, 'b.JPG'))]);
		expect(a.ino === b.ino).toBe(how === 'link');
	});
});

describe('writeFixture with a card', () => {
	it('should clone the given source pairs into DCIM folders', async () => {
		// Arrange
		const dir = await scratch();
		const sources = join(dir, 'sources');
		await writeFixture(sources, {
			files: [
				{ name: 'A.JPG', kind: 'jpeg', width: 60, height: 40 },
				{ name: 'A.ARW', kind: 'raw', width: 60, height: 40 },
				{ name: 'B.JPG', kind: 'jpeg', width: 60, height: 40 }
			]
		});

		// Act
		await writeFixture(join(dir, 'card'), {
			card: { count: 30, layout: 'paired', perFolder: 20, sources }
		});

		// Assert
		expect(await readdir(join(dir, 'card', 'DCIM'))).toEqual(['100MSDCF', '101MSDCF']);
		const first = join(dir, 'card', 'DCIM', '100MSDCF');
		expect(await readFile(join(first, 'DSC00001.JPG'))).toEqual(
			await readFile(join(sources, 'A.JPG'))
		);
		expect(await readFile(join(first, 'DSC00001.ARW'))).toEqual(
			await readFile(join(sources, 'A.ARW'))
		);
	});

	it('should refuse a sources folder with no pairs', async () => {
		// Arrange
		const dir = await scratch();
		await writeFile(join(dir, 'A.JPG'), 'photo');

		// Act and assert
		await expect(
			writeFixture(join(dir, 'card'), { card: { count: 1, layout: 'jpeg', sources: dir } })
		).rejects.toThrow('no JPEG and RAW pairs');
	});
});
