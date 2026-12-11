import { chmod, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFixture } from '../../../test/fixtures/generate.ts';
import { indexFolder, listFiles, listItems, walk } from './list.ts';

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-list-'));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('listItems', () => {
	it('should list photos and pairs, skipping everything else', async () => {
		// Arrange
		const photos = join(dir, 'photos');
		await writeFixture(photos, {
			files: [
				{ name: 'DSC_0001.JPG', kind: 'text' },
				{ name: 'dsc_0001.nef', kind: 'text' },
				{ name: 'A7_0002.ARW', kind: 'text' },
				{ name: 'notes.txt', kind: 'text' }
			]
		});

		// Act
		const items = await listItems(photos);

		// Assert
		expect(items.map((item) => [item.jpeg, item.raw])).toEqual([
			[undefined, 'A7_0002.ARW'],
			['DSC_0001.JPG', 'dsc_0001.nef']
		]);
	});

	it('should fail for a folder that does not exist', async () => {
		// Assert
		await expect(listItems(join(dir, 'missing'))).rejects.toThrow(/ENOENT/);
	});
});

describe('listFiles', () => {
	it('should walk card subfolders, follow symlinks once and skip app libraries and hidden files', async () => {
		// Arrange
		const card = join(dir, 'card');
		await writeFixture(card, {
			files: [
				{ name: 'DCIM/100MSDCF/DSC_0001.JPG', kind: 'jpeg', width: 60, height: 40 },
				{ name: 'DCIM/100MSDCF/loop', kind: 'symlink', target: '../..' },
				{ name: 'DCIM/again', kind: 'symlink', target: '100MSDCF' },
				{ name: 'linked.JPG', kind: 'symlink', target: 'DCIM/100MSDCF/DSC_0001.JPG' },
				{ name: 'broken.JPG', kind: 'symlink', target: 'nowhere.JPG' },
				{ name: 'Lightroom Library.lrlibrary/originals/X.ARW', kind: 'text' },
				{ name: '.Trashes/old.JPG', kind: 'text' },
				{ name: 'DCIM/100MSDCF/._DSC_0001.JPG', kind: 'text' },
				{ name: '._odd/DSC_0002.JPG', kind: 'text' }
			]
		});

		// Act
		const files = await listFiles(card);

		// Assert
		expect(files.toSorted()).toEqual([
			'DCIM/100MSDCF/._DSC_0001.JPG',
			'DCIM/100MSDCF/DSC_0001.JPG',
			'linked.JPG'
		]);
	});

	it('should not enter a symlinked folder that leads outside the opened one', async () => {
		// Arrange: Pictures is linked into the card, and a folder inside the card is linked too.
		const outside = join(dir, 'pictures');
		const card = join(dir, 'linked-card');
		await writeFixture(outside, { files: [{ name: 'PRIVATE.JPG', kind: 'text' }] });
		await writeFixture(card, {
			files: [
				{ name: 'DSC_1.JPG', kind: 'text' },
				{ name: 'inner/DSC_2.JPG', kind: 'text' },
				{ name: 'pictures', kind: 'symlink', target: outside },
				{ name: 'shortcut', kind: 'symlink', target: 'inner' }
			]
		});

		// Act
		const files = await listFiles(card);

		// Assert
		expect(files.toSorted()).toEqual(['DSC_1.JPG', 'inner/DSC_2.JPG']);
	});

	it('should skip a subfolder it may not read', async () => {
		// Arrange
		const card = join(dir, 'locked-card');
		await writeFixture(card, {
			files: [
				{ name: 'A.JPG', kind: 'text' },
				{ name: 'private/B.JPG', kind: 'text' }
			]
		});
		await chmod(join(card, 'private'), 0o000);

		// Act
		const files = await listFiles(card);
		await chmod(join(card, 'private'), 0o755);

		// Assert
		expect(files).toEqual(['A.JPG']);
	});
});

describe('walk', () => {
	it('should hand out a card one folder at a time, in natural order', async () => {
		// Arrange
		const card = join(dir, 'ordered-card');
		await writeFixture(card, {
			files: [
				{ name: 'DCIM/100MSDCF/DSC00002.JPG', kind: 'text' },
				{ name: 'DCIM/100MSDCF/DSC00001.JPG', kind: 'text' },
				{ name: 'DCIM/99MSDCF/DSC00003.JPG', kind: 'text' },
				{ name: 'DCIM/101MSDCF/DSC00004.JPG', kind: 'text' },
				{ name: 'INDEX.TXT', kind: 'text' }
			]
		});

		// Act
		const parts = [];
		for await (const part of walk(card)) parts.push(part.toSorted());

		// Assert
		expect(parts).toEqual([
			['DCIM/99MSDCF/DSC00003.JPG'],
			['DCIM/100MSDCF/DSC00001.JPG', 'DCIM/100MSDCF/DSC00002.JPG'],
			['DCIM/101MSDCF/DSC00004.JPG'],
			['INDEX.TXT']
		]);
	});

	it("should hand out a folder's own photos where they sort among its subfolders", async () => {
		// Arrange
		const shoot = join(dir, 'mixed-shoot');
		await writeFixture(shoot, {
			files: [
				{ name: 'B.JPG', kind: 'text' },
				{ name: 'A/1.JPG', kind: 'text' },
				{ name: 'C/2.JPG', kind: 'text' }
			]
		});

		// Act
		const parts = [];
		for await (const part of walk(shoot)) parts.push(part);

		// Assert
		expect(parts).toEqual([['A/1.JPG'], ['B.JPG'], ['C/2.JPG']]);
	});

	it("should place a folder's own photos by the first of them, not the last", async () => {
		// Arrange
		const shoot = join(dir, 'spread-shoot');
		await writeFixture(shoot, {
			files: [
				{ name: 'D.JPG', kind: 'text' },
				{ name: 'B.JPG', kind: 'text' },
				{ name: 'A/1.JPG', kind: 'text' },
				{ name: 'C/2.JPG', kind: 'text' }
			]
		});

		// Act
		const parts = [];
		for await (const part of walk(shoot)) parts.push(part.toSorted());

		// Assert
		expect(parts).toEqual([['A/1.JPG'], ['B.JPG', 'D.JPG'], ['C/2.JPG']]);
	});

	it('should name the symlinked files it lists', async () => {
		// Arrange
		const shoot = join(dir, 'linked-shoot');
		await writeFixture(shoot, { files: [{ name: 'A/1.JPG', kind: 'text' }] });
		await symlink(join(shoot, 'A/1.JPG'), join(shoot, 'link.JPG'));

		// Act
		const links: string[] = [];
		const files = await listFiles(shoot, links);

		// Assert
		expect(files.toSorted()).toEqual(['A/1.JPG', 'link.JPG']);
		expect(links).toEqual(['link.JPG']);
	});

	it('should fail when the folder itself cannot be read', async () => {
		// Act
		const parts = walk(join(dir, 'missing'));

		// Assert
		await expect(parts.next()).rejects.toThrow(/ENOENT/);
	});
});

describe('indexFolder', () => {
	it("should pair each folder's photos and skip folders with none", async () => {
		// Arrange
		const card = join(dir, 'indexed-card');
		await writeFixture(card, {
			files: [
				{ name: 'DCIM/100MSDCF/DSC00001.JPG', kind: 'text' },
				{ name: 'DCIM/100MSDCF/DSC00001.ARW', kind: 'text' },
				{ name: 'MISC/notes.txt', kind: 'text' },
				{ name: 'PRIVATE/M4ROOT/C0001.JPG', kind: 'text' }
			]
		});

		// Act
		const parts = [];
		for await (const part of indexFolder(card)) parts.push(part.map((item) => item.id));

		// Assert
		expect(parts).toEqual([['dcim/100msdcf/dsc00001'], ['private/m4root/c0001']]);
	});
});
