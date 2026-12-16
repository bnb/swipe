import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Decision } from '../shared/types.ts';
import { writeFixture } from '../../test/fixtures/generate.ts';
import { testExifTool } from '../../test/exiftool.ts';
import { exportRatings } from './export.ts';
import { listItems } from './index/list.ts';

const exiftool = testExifTool();
let root: string;
let photos: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'swipe-export-'));
	photos = join(root, 'photos');
	await writeFixture(photos, {
		files: [
			{ name: 'DSC_0001.JPG', kind: 'jpeg', width: 300, height: 200 },
			{ name: 'DSC_0001.NEF', kind: 'raw', width: 300, height: 200 },
			{ name: 'DSC_0002.JPG', kind: 'jpeg', width: 300, height: 200 },
			{ name: 'DSC_0003.NEF', kind: 'raw', width: 300, height: 200 },
			{ name: 'DSC_0004.JPG', kind: 'jpeg', width: 300, height: 200 }
		]
	});
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
	await exiftool.end();
});

describe('exportRatings', () => {
	it('should write each decision as an XMP rating Lightroom reads', async () => {
		// Arrange
		const data = folderData({ dsc_0001: 'super', dsc_0002: 'hot', dsc_0003: 'not' });

		// Act
		const result = await exportRatings(
			exiftool,
			photos,
			await listItems(photos),
			data.decisions,
			data.exported
		);

		// Assert
		expect(result).toEqual({ written: 3, cleared: 0, failed: [] });
		expect(await ratings()).toEqual({ 'DSC_0001.xmp': 5, 'DSC_0002.xmp': 4, 'DSC_0003.xmp': -1 });
	});

	it('should never change the photos themselves', async () => {
		// Arrange
		const before = await hashes();
		const data = folderData({
			dsc_0001: 'super',
			dsc_0002: 'hot',
			dsc_0003: 'not',
			dsc_0004: 'hot'
		});

		// Act
		await exportRatings(exiftool, photos, await listItems(photos), data.decisions, data.exported);

		// Assert
		expect(await hashes()).toEqual(before);
	});

	it('should reset a sidecar whose photo lost its decision since the last export', async () => {
		// Arrange
		const items = await listItems(photos);
		const data = folderData({ dsc_0001: 'super', dsc_0002: 'hot' });
		await exportRatings(exiftool, photos, items, data.decisions, data.exported);
		data.decisions.delete('dsc_0002');

		// Act
		const result = await exportRatings(exiftool, photos, items, data.decisions, data.exported);

		// Assert
		expect(result).toEqual({ written: 1, cleared: 1, failed: [] });
		expect(await ratings()).toEqual({ 'DSC_0001.xmp': 5, 'DSC_0002.xmp': 0 });
		expect(data.exported).toEqual({ dsc_0001: 5 });
		// exiftool keeps a `<name>_original` copy of a file it rewrites unless told not to.
		expect((await readdir(photos)).filter((name) => name.endsWith('_original'))).toEqual([]);
	});

	it('should leave an undecided photo named constructor alone', async () => {
		// Arrange
		await writeFixture(photos, {
			files: [{ name: 'constructor.jpg', kind: 'jpeg', width: 300, height: 200 }]
		});
		const data = folderData({ dsc_0001: 'super' });

		// Act
		const result = await exportRatings(
			exiftool,
			photos,
			await listItems(photos),
			data.decisions,
			data.exported
		);

		// Assert
		expect(result).toEqual({ written: 1, cleared: 0, failed: [] });
		expect(await ratings()).toEqual({ 'DSC_0001.xmp': 5 });
	});

	it('should remember an export for a photo named __proto__', async () => {
		// Arrange
		await writeFixture(photos, {
			files: [{ name: '__proto__.jpg', kind: 'jpeg', width: 300, height: 200 }]
		});
		const data = folderData(JSON.parse('{"__proto__": "hot"}') as Record<string, Decision>);

		// Act
		await exportRatings(exiftool, photos, await listItems(photos), data.decisions, data.exported);

		// Assert
		expect(JSON.parse(JSON.stringify(data.exported))).toEqual(JSON.parse('{"__proto__": 4}'));
	});

	it("should change only the rating of a sidecar that is already there, keeping another app's edits", async () => {
		// Arrange: a sidecar Lightroom wrote, with a label and a rating of its own.
		await exiftool.write(join(photos, 'DSC_0001.xmp'), { Rating: 1, Label: 'Red' });
		const data = folderData({ dsc_0001: 'super', dsc_0002: 'hot' });

		// Act
		const result = await exportRatings(
			exiftool,
			photos,
			await listItems(photos),
			data.decisions,
			data.exported
		);

		// Assert
		expect(result).toEqual({ written: 2, cleared: 0, failed: [] });
		expect(await ratings()).toEqual({ 'DSC_0001.xmp': 5, 'DSC_0002.xmp': 4 });
		expect((await exiftool.read(join(photos, 'DSC_0001.xmp'))).Label).toBe('Red');
	});

	it('should report its progress, ending with every sidecar done', async () => {
		// Arrange
		const data = folderData({ dsc_0001: 'super', dsc_0002: 'hot', dsc_0003: 'not' });
		const reports: [number, number][] = [];

		// Act
		await exportRatings(
			exiftool,
			photos,
			await listItems(photos),
			data.decisions,
			data.exported,
			(done, total) => reports.push([done, total])
		);

		// Assert
		expect(reports.at(-1)).toEqual([3, 3]);
		expect(reports.length).toBeLessThanOrEqual(3);
	});

	it('should report sidecars it could not write', async () => {
		// Arrange
		const data = folderData({ dsc_0002: 'hot' });
		await chmod(photos, 0o555);

		// Act
		const result = await exportRatings(
			exiftool,
			photos,
			await listItems(photos),
			data.decisions,
			data.exported
		);
		await chmod(photos, 0o755);

		// Assert
		expect(result.written).toBe(0);
		expect(result.failed.map((failure) => failure.name)).toEqual(['DSC_0002.xmp']);
	});
});

// Helpers

function folderData(choices: Record<string, Decision>): {
	decisions: Map<string, Decision>;
	exported: Record<string, number>;
} {
	return { decisions: new Map(Object.entries(choices)), exported: {} };
}

async function ratings(): Promise<Record<string, number | undefined>> {
	const sidecars = (await readdir(photos)).filter((name) => name.endsWith('.xmp')).toSorted();
	const values = await Promise.all(
		sidecars.map(async (name) => (await exiftool.read(join(photos, name))).Rating)
	);
	return Object.fromEntries(sidecars.map((name, index) => [name, values[index]]));
}

async function hashes(): Promise<Record<string, string>> {
	const names = (await readdir(photos)).filter((name) => !name.endsWith('.xmp'));
	const entries = await Promise.all(
		names.map(async (name) => [
			name,
			createHash('sha1')
				.update(await readFile(join(photos, name)))
				.digest('hex')
		])
	);
	return Object.fromEntries(entries);
}
