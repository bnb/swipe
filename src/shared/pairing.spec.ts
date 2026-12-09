import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import type { Item } from './types.ts';
import {
	itemId,
	jpegExtensions,
	mergeItems,
	naturally,
	pairFiles,
	rawExtensions
} from './pairing.ts';

describe('pairFiles', () => {
	it('should pair a JPEG and a RAW sharing a basename', () => {
		// Arrange
		const names = ['DSC_0012.JPG', 'DSC_0012.NEF'];

		// Act
		const items = pairFiles(names);

		// Assert
		expect(items).toEqual([
			{ id: 'dsc_0012', name: 'DSC_0012', jpeg: 'DSC_0012.JPG', raw: 'DSC_0012.NEF' }
		]);
	});

	it('should pair regardless of the case of names and extensions', () => {
		// Arrange
		const names = ['img_0001.jpg', 'IMG_0001.CR3'];

		// Act
		const items = pairFiles(names);

		// Assert
		expect(items).toEqual([
			{ id: 'img_0001', name: 'img_0001', jpeg: 'img_0001.jpg', raw: 'IMG_0001.CR3' }
		]);
	});

	it('should keep RAW-only and JPEG-only files as their own items', () => {
		// Arrange
		const names = ['A.ARW', 'B.jpeg'];

		// Act
		const items = pairFiles(names);

		// Assert
		expect(items).toEqual([
			{ id: 'a', name: 'A', raw: 'A.ARW' },
			{ id: 'b', name: 'B', jpeg: 'B.jpeg' }
		]);
	});

	it('should skip dotfiles, sidecars, HEIC and other files', () => {
		// Arrange
		const names = [
			'._DSC_0001.JPG',
			'.DS_Store',
			'DSC_0001.xmp',
			'IMG_1.HEIC',
			'notes.txt',
			'Makefile'
		];

		// Act
		const items = pairFiles(names);

		// Assert
		expect(items).toEqual([]);
	});

	it('should order items naturally, so frame 9 comes before frame 10', () => {
		// Arrange
		const names = ['IMG_10.JPG', 'IMG_9.JPG', 'IMG_100.JPG'];

		// Act
		const items = pairFiles(names);

		// Assert
		expect(items.map((item) => item.jpeg)).toEqual(['IMG_9.JPG', 'IMG_10.JPG', 'IMG_100.JPG']);
	});

	it('should pick the same JPEG whichever order duplicates are listed in', () => {
		// Arrange
		const names = ['X.jpg', 'X.JPEG'];

		// Act
		const forward = pairFiles(names);
		const backward = pairFiles(names.toReversed());

		// Assert
		expect(forward).toEqual(backward);
	});

	it('should pair only within one folder, keeping folders in the id', () => {
		// Arrange
		const paths = [
			'DCIM/100MSDCF/DSC_0001.JPG',
			'DCIM/100MSDCF/DSC_0001.ARW',
			'DCIM/101MSDCF/DSC_0001.JPG'
		];

		// Act
		const items = pairFiles(paths);

		// Assert
		expect(items).toEqual([
			{
				id: 'dcim/100msdcf/dsc_0001',
				name: 'DSC_0001',
				jpeg: 'DCIM/100MSDCF/DSC_0001.JPG',
				raw: 'DCIM/100MSDCF/DSC_0001.ARW'
			},
			{ id: 'dcim/101msdcf/dsc_0001', name: 'DSC_0001', jpeg: 'DCIM/101MSDCF/DSC_0001.JPG' }
		]);
	});

	it('should give a photo the sidecars that share its basename', () => {
		// Arrange
		const paths = [
			'DSC_1.NEF',
			'DSC_1.xmp',
			'DSC_1.THM',
			'DSC_1.NEF.xmp',
			'DSC_10.xmp',
			'notes.txt'
		];

		// Act
		const [item] = pairFiles(paths);

		// Assert
		expect(item.sidecars).toEqual(['DSC_1.NEF.xmp', 'DSC_1.THM', 'DSC_1.xmp']);
	});

	it('should give a sidecar to the photo with the longest matching name', () => {
		// Act
		const items = pairFiles(['A.JPG', 'A.B.JPG', 'A.B.xmp']);

		// Assert
		expect(items.find((item) => item.id === 'a.b')?.sidecars).toEqual(['A.B.xmp']);
		expect(items.find((item) => item.id === 'a')?.sidecars).toBeUndefined();
	});

	it('should recognise every RAW extension listed in the brief', () => {
		// Arrange
		const extensions = [
			'CR2',
			'CR3',
			'NEF',
			'NRW',
			'ARW',
			'RAF',
			'ORF',
			'RW2',
			'PEF',
			'DNG',
			'SRW',
			'3FR',
			'IIQ',
			'X3F'
		];

		// Act
		const items = pairFiles(extensions.map((ext, index) => `F${index}.${ext}`));

		// Assert
		expect(items.every((item) => item.raw !== undefined)).toBe(true);
		expect(items).toHaveLength(extensions.length);
	});

	it.prop([fc.uniqueArray(photoName(), { selector: kindKey })])(
		'should never lose a photo or give two items the same id',
		(names) => {
			// Act
			const items = pairFiles(names);

			// Assert
			const files = items.flatMap((item) => [item.jpeg, item.raw]).filter(Boolean);
			const ids = items.map((item) => item.id);
			expect(new Set(ids).size).toBe(ids.length);
			expect(files.toSorted()).toEqual(names.toSorted());
		}
	);

	it.prop([shuffledTwice()])(
		'should give the same result whatever order the folder lists files in',
		([names, shuffled]) => {
			// Act
			const items = pairFiles(names);
			const again = pairFiles(shuffled);

			// Assert
			expect(again).toEqual(items);
		}
	);
});

describe('itemId', () => {
	it('should give a photo the id of its item, and other files none', () => {
		// Assert
		expect(itemId('DCIM/100MSDCF/DSC_0001.ARW')).toBe('dcim/100msdcf/dsc_0001');
		expect(itemId('DCIM/100MSDCF/DSC_0001.xmp')).toBeUndefined();
		expect(itemId('.DSC_0001.JPG')).toBeUndefined();
	});

	it.prop([fc.tuple(fc.constantFrom('', 'DCIM/100MSDCF/'), photoName())])(
		'should match the id pairing gives the photo',
		([folder, name]) => {
			// Act
			const id = itemId(`${folder}${name}`);

			// Assert
			expect(id).toBe(pairFiles([`${folder}${name}`])[0].id);
		}
	);
});

describe('naturally', () => {
	it('should put frame 9 before frame 10', () => {
		// Assert
		expect(naturally('DSC_9.JPG', 'DSC_10.JPG')).toBeLessThan(0);
	});

	it('should tell apart one name written in two Unicode forms', () => {
		// Arrange
		const composed = 'Café.JPG';
		const decomposed = 'Café.JPG';

		// Act
		const order = naturally(composed, decomposed);

		// Assert
		expect(order).not.toBe(0);
	});

	it.prop([fc.tuple(anyName(), anyName())])(
		'should order any two names one way, and call only equal names equal',
		([a, b]) => {
			// Act
			const forward = Math.sign(naturally(a, b));
			const back = Math.sign(naturally(b, a));

			// Assert
			expect(forward + back).toBe(0);
			expect(forward === 0).toBe(a === b);
		}
	);
});

describe('mergeItems', () => {
	it('should put a later folder of a card after the photos already listed', () => {
		// Arrange
		const listed = pairFiles(['DCIM/100MSDCF/DSC09999.JPG', 'DCIM/100MSDCF/DSC09999.ARW']);
		const next = pairFiles(['DCIM/101MSDCF/DSC00001.JPG']);

		// Act
		const items = mergeItems(listed, next);

		// Assert
		expect(items.map((item) => item.id)).toEqual([
			'dcim/100msdcf/dsc09999',
			'dcim/101msdcf/dsc00001'
		]);
	});

	it('should slot a folder listed late in between the ones around it', () => {
		// Arrange
		const listed = pairFiles(['A/1.JPG', 'C/1.JPG', 'C/2.JPG']);
		const late = pairFiles(['B/1.JPG', 'B/2.JPG']);

		// Act
		const items = mergeItems(listed, late);

		// Assert
		expect(items.map((item) => item.id)).toEqual(['a/1', 'b/1', 'b/2', 'c/1', 'c/2']);
	});

	it.prop([foldersInAnyOrder()])(
		'should match pairing the whole listing, whatever order the folders arrive in',
		({ files, folders }) => {
			// Act
			const merged = folders.reduce<Item[]>(
				(items, folder) => mergeItems(items, pairFiles(folder)),
				[]
			);

			// Assert
			expect(merged).toEqual(pairFiles(files));
		}
	);
});

// Helpers

function photoName() {
	const extension = fc.constantFrom(...rawExtensions, ...jpegExtensions, 'JPG', 'NEF', 'Dng');
	return fc
		.tuple(fc.stringMatching(/^[A-Za-z0-9_ -]{1,12}$/), extension)
		.map(([base, ext]) => `${base}.${ext}`);
}

/** One item can hold one JPEG and one RAW, so a basename and kind identify a file. */
function kindKey(name: string): string {
	const dot = name.lastIndexOf('.');
	const ext = name.slice(dot + 1).toLowerCase();
	return `${name.slice(0, dot).toLowerCase()}:${rawExtensions.has(ext) ? 'raw' : 'jpeg'}`;
}

function shuffledTwice() {
	return fc
		.array(photoName())
		.chain((names) =>
			fc
				.shuffledSubarray(names, { minLength: names.length })
				.map((shuffled) => [names, shuffled] as const)
		);
}

/** Photo paths spread over a few folders, and the same paths grouped by folder in any order. */
function foldersInAnyOrder() {
	const path = fc
		.tuple(fc.constantFrom('', 'DCIM/100MSDCF/', 'DCIM/101MSDCF/', 'B/'), photoName())
		.map(([folder, name]) => `${folder}${name}`);
	return fc.uniqueArray(path, { selector: (file) => kindKey(file) }).chain((files) => {
		const byFolder = Map.groupBy(files, (file) => file.slice(0, file.lastIndexOf('/') + 1));
		return fc
			.shuffledSubarray([...byFolder.values()], { minLength: byFolder.size })
			.map((folders) => ({ files, folders }));
	});
}

/** Names built from parts that collate alike: case, digits and one letter in two Unicode forms. */
function anyName() {
	return fc
		.array(fc.constantFrom('e', 'E', 'é', 'é', '1', '01', '10', '_'), { maxLength: 4 })
		.map((parts) => parts.join(''));
}
