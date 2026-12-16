import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import type { Item, ItemChanges } from './types.ts';
import {
	applyChanges,
	foldChanges,
	inParts,
	itemId,
	jpegExtensions,
	mergeItems,
	naturally,
	Pairer,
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
		expect(item?.sidecars).toEqual(['DSC_1.NEF.xmp', 'DSC_1.THM', 'DSC_1.xmp']);
	});

	it('should give a sidecar to the photo with the longest matching name', () => {
		// Act
		const items = pairFiles(['A.JPG', 'A.B.JPG', 'A.B.xmp']);

		// Assert
		expect(items.find((item) => item.id === 'a.b')?.sidecars).toEqual(['A.B.xmp']);
		expect(items.find((item) => item.id === 'a')?.sidecars).toBeUndefined();
	});

	it('should recognize every RAW extension listed in the brief', () => {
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
			expect(id).toBe(pairFiles([`${folder}${name}`])[0]?.id);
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

describe('Pairer', () => {
	it('should give the photos it was handed as added, in list order', () => {
		// Arrange
		const pairer = new Pairer();

		// Act
		pairer.add(['B.JPG', 'A.NEF', 'A.JPG']);

		// Assert
		expect(pairer.changes()).toEqual({
			added: pairFiles(['A.JPG', 'A.NEF', 'B.JPG']),
			removed: [],
			changed: []
		});
	});

	it('should say a photo changed when one of its files goes, and went when the last does', () => {
		// Arrange
		const pairer = new Pairer();
		pairer.add(['A.JPG', 'A.NEF']);
		pairer.changes();

		// Act
		pairer.remove(['A.NEF']);
		const first = pairer.changes();
		pairer.remove(['A.JPG']);
		const second = pairer.changes();

		// Assert
		expect(first).toEqual({
			added: [],
			removed: [],
			changed: [{ id: 'a', name: 'A', jpeg: 'A.JPG' }]
		});
		expect(second).toEqual({ added: [], removed: ['a'], changed: [] });
	});

	it('should hand a sidecar to a photo with a longer matching name once it comes', () => {
		// Arrange
		const pairer = new Pairer();
		pairer.add(['A.JPG', 'A.NEF.xmp']);
		pairer.changes();

		// Act
		pairer.add(['A.NEF']);

		// Assert
		expect(pairer.changes().changed).toEqual([
			{ id: 'a', name: 'A', jpeg: 'A.JPG', raw: 'A.NEF', sidecars: ['A.NEF.xmp'] }
		]);
	});

	it('should say nothing changed for a file it already has, or one it never had', () => {
		// Arrange
		const pairer = new Pairer();
		pairer.add(['A.JPG', 'notes.txt']);
		pairer.changes();

		// Act
		pairer.add(['A.JPG', 'notes.txt', '.DS_Store']);
		pairer.remove(['B.JPG', 'other.txt']);

		// Assert
		expect(pairer.changes()).toEqual({ added: [], removed: [], changed: [] });
		expect([...pairer.files()].toSorted()).toEqual(['A.JPG', 'notes.txt']);
	});

	it.prop([filesComingAndGoing()])(
		'should always match pairing every file there is, as files come and go',
		({ start, batches }) => {
			// Arrange
			const pairer = new Pairer();
			const files = new Set(start);
			pairer.add(start);
			let list = applyChanges([], pairer.changes());

			for (const batch of batches) {
				// Act
				for (const [path, present] of batch) {
					if (present) files.add(path);
					else files.delete(path);
					if (present) pairer.add([path]);
					else pairer.remove([path]);
				}
				list = applyChanges(list, pairer.changes());

				// Assert
				expect(list).toEqual(pairFiles(files));
			}
		}
	);
});

describe('applyChanges', () => {
	it('should drop what went, swap in what changed and slot in what came', () => {
		// Arrange
		const list = pairFiles(['A.JPG', 'B.JPG', 'D.JPG']);

		// Act
		const next = applyChanges(list, {
			added: pairFiles(['C.JPG']),
			removed: ['a'],
			changed: pairFiles(['D.JPG', 'D.NEF'])
		});

		// Assert
		expect(next).toEqual(pairFiles(['B.JPG', 'C.JPG', 'D.JPG', 'D.NEF']));
	});

	it('should run every step through for lists longer than one step', () => {
		// Arrange: more photos on each side than one step takes, as the window sees after a move.
		const files = Array.from({ length: 5000 }, (_, index) => `P${index}.JPG`);
		const went = files.filter((_, index) => index % 2 === 0);
		const came = Array.from({ length: 5000 }, (_, index) => `Q${index}.JPG`);

		// Act
		const next = applyChanges(pairFiles(files), {
			added: pairFiles(came),
			removed: pairFiles(went).map((item) => item.id),
			changed: []
		});

		// Assert
		expect(next).toEqual(pairFiles([...files.filter((file) => !went.includes(file)), ...came]));
	});
});

describe('foldChanges', () => {
	it.prop([filesComingAndGoing()])(
		'should always give the list applying each change in turn does',
		({ start, batches }) => {
			// Arrange
			const pairer = new Pairer();
			pairer.add(start);
			const first = applyChanges([], pairer.changes());
			const all: ItemChanges[] = [];
			let inTurn = first;
			for (const batch of batches) {
				for (const [path, present] of batch) {
					if (present) pairer.add([path]);
					else pairer.remove([path]);
				}
				const changes = pairer.changes();
				all.push(changes);
				inTurn = applyChanges(inTurn, changes);
			}
			const listed = new Set(first.map((item) => item.id));

			// Act
			const once = applyChanges(
				first,
				foldChanges(all, (id) => listed.has(id))
			);

			// Assert
			expect(once).toEqual(inTurn);
		}
	);
});

describe('inParts', () => {
	it.prop([filesComingAndGoing(), fc.integer({ min: 1, max: 3 })])(
		'should always give the list applying every change at once does, one part at a time',
		({ start, batches }, size) => {
			// Arrange
			const pairer = new Pairer();
			pairer.add(start);
			let whole = applyChanges([], pairer.changes());
			let inTurn = whole;

			for (const batch of batches) {
				for (const [path, present] of batch) {
					if (present) pairer.add([path]);
					else pairer.remove([path]);
				}
				const changes = pairer.changes();

				// Act
				for (const part of inParts(changes, size)) inTurn = applyChanges(inTurn, part);

				// Assert
				whole = applyChanges(whole, changes);
				expect(inTurn).toEqual(whole);
			}
		}
	);

	it('should keep each part to the size asked', () => {
		// Arrange
		const changes = {
			added: pairFiles(['C.JPG', 'D.JPG', 'E.JPG']),
			removed: ['a', 'b'],
			changed: []
		};

		// Act
		const parts = [...inParts(changes, 2)];

		// Assert
		expect(parts).toEqual([
			{ added: changes.added.slice(0, 2), removed: ['a', 'b'], changed: [] },
			{ added: changes.added.slice(2), removed: [], changed: [] }
		]);
	});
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

/**
 * Files in a few folders, some sharing a name in another case, with sidecars named after one or
 * two of their photo's extensions, then batches of them coming and going.
 */
function filesComingAndGoing() {
	const name = fc
		.tuple(
			fc.constantFrom('A', 'a', 'A.nef', 'B', '.A'),
			fc.constantFrom('JPG', 'jpeg', 'NEF', 'xmp', 'NEF.xmp', 'txt')
		)
		.map(([base, ext]) => `${base}.${ext}`);
	const path = fc
		.tuple(fc.constantFrom('', 'D/', 'd/'), name)
		.map(([folder, file]) => `${folder}${file}`);
	const batch = fc.array(fc.tuple(path, fc.boolean()));
	return fc.record({ start: fc.uniqueArray(path), batches: fc.array(batch) });
}
