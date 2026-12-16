import { describe, expect, it } from 'vitest';
import {
	defaultMoveFolders,
	folderNameProblem,
	planMoves,
	resolveMoveFolders,
	validFolderName,
	type FileInfo
} from './move-plan.ts';
import type { Decision, DecisionRecord, Item, MoveFolders } from './types.ts';

// These tests are about how photos move, so they name the folders themselves; the defaults have
// their own tests below.
const folders: MoveFolders = { super: 'super', hot: 'hot', not: 'not' };

describe('planMoves', () => {
	it('should move each decided photo whole into its decision folder', () => {
		// Arrange
		const items = [pair('DSC_0001', ['DSC_0001.THM'])];

		// Act
		const plan = planMoves(items, decisions({ dsc_0001: 'super' }), folders, sizes);

		// Assert
		expect(plan.moves).toEqual([
			{
				id: 'dsc_0001',
				newId: 'super/dsc_0001',
				name: 'DSC_0001',
				decision: 'super',
				files: [
					{ from: 'DSC_0001.JPG', to: 'super/DSC_0001.JPG', bytes: 12, mtimeMs: 1 },
					{ from: 'DSC_0001.NEF', to: 'super/DSC_0001.NEF', bytes: 12, mtimeMs: 1 },
					{ from: 'DSC_0001.THM', to: 'super/DSC_0001.THM', bytes: 12, mtimeMs: 1, optional: true },
					{ from: 'DSC_0001.xmp', to: 'super/DSC_0001.xmp', optional: true }
				]
			}
		]);
	});

	it('should list a sidecar once when its name differs from the one export writes only in case', () => {
		// Arrange: the camera or another app wrote DSC_0001.XMP; export writes DSC_0001.xmp.
		const items = [pair('DSC_0001', ['DSC_0001.XMP'])];

		// Act
		const plan = planMoves(items, decisions({ dsc_0001: 'hot' }), folders, sizes);

		// Assert
		expect(plan.moves[0]?.files.map((file) => file.from)).toEqual([
			'DSC_0001.JPG',
			'DSC_0001.NEF',
			'DSC_0001.XMP'
		]);
	});

	it('should leave undecided photos and ones already in place', () => {
		// Arrange
		const items = [pair('A'), pair('super/B'), pair('C')];

		// Act
		const plan = planMoves(items, decisions({ 'super/b': 'super' }), folders, sizes);

		// Assert
		expect(plan.moves).toEqual([]);
		expect(plan.inPlace).toBe(1);
		expect(plan.undecided).toBe(2);
	});

	it('should move a photo from one decision folder to another when its decision changed', () => {
		// Act
		const plan = planMoves([pair('hot/A')], decisions({ 'hot/a': 'not' }), folders, sizes);

		// Assert
		expect(plan.moves[0]?.files[0]).toMatchObject({ from: 'hot/A.JPG', to: 'not/A.JPG' });
		expect(plan.moves[0]?.newId).toBe('not/a');
	});

	it('should keep card subfolders under the decision folder, so same names from two folders both move', () => {
		// Act
		const plan = planMoves(
			[pair('DCIM/100MSDCF/DSC_1'), pair('DCIM/101MSDCF/DSC_1'), pair('not/DCIM/102MSDCF/DSC_1')],
			decisions({
				'dcim/100msdcf/dsc_1': 'hot',
				'dcim/101msdcf/dsc_1': 'hot',
				'not/dcim/102msdcf/dsc_1': 'hot'
			}),
			folders,
			sizes
		);

		// Assert
		expect(plan.moves.map((move) => [move.files[0]?.to, move.newId])).toEqual([
			['hot/DCIM/100MSDCF/DSC_1.JPG', 'hot/dcim/100msdcf/dsc_1'],
			['hot/DCIM/101MSDCF/DSC_1.JPG', 'hot/dcim/101msdcf/dsc_1'],
			['hot/DCIM/102MSDCF/DSC_1.JPG', 'hot/dcim/102msdcf/dsc_1']
		]);
		expect(plan.skipped).toEqual([]);
	});

	it('should count a photo anywhere under its decision folder as in place', () => {
		// Act
		const plan = planMoves(
			[pair('hot/DCIM/100MSDCF/DSC_1')],
			decisions({ 'hot/dcim/100msdcf/dsc_1': 'hot' }),
			folders,
			sizes
		);

		// Assert
		expect(plan.moves).toEqual([]);
		expect(plan.inPlace).toBe(1);
	});

	it('should skip a second photo headed for the same name, ignoring case', () => {
		// Arrange: both were moved before, into different decision folders, and are now both hot.
		const items = [pair('not/DSC_1'), pair('super/dsc_1')];

		// Act
		const plan = planMoves(
			items,
			decisions({ 'not/dsc_1': 'hot', 'super/dsc_1': 'hot' }),
			folders,
			sizes
		);

		// Assert
		expect(plan.moves.map((move) => move.id)).toEqual(['not/dsc_1']);
		expect(plan.skipped).toEqual([
			{ name: 'dsc_1', reason: 'Another photo with this name is going to hot' }
		]);
	});

	it("should take each file's AppleDouble file along, last", () => {
		// Arrange: a card from a Mac, where only the JPEG and the THM have metadata.
		const items = [pair('DCIM/DSC_1', ['DCIM/DSC_1.THM'])];
		const listed = new Set(['DCIM/._DSC_1.JPG', 'DCIM/._DSC_1.THM']);

		// Act
		const plan = planMoves(items, decisions({ 'dcim/dsc_1': 'hot' }), folders, (path) =>
			listed.has(path) ? { bytes: 4096, mtimeMs: 1 } : sizes(path)
		);

		// Assert
		expect(plan.moves[0]?.files.slice(-2)).toEqual([
			{ from: 'DCIM/._DSC_1.JPG', to: 'hot/DCIM/._DSC_1.JPG', optional: true },
			{ from: 'DCIM/._DSC_1.THM', to: 'hot/DCIM/._DSC_1.THM', optional: true }
		]);
		expect(plan.summary.hot.bytes).toBe(36);
	});

	it('should refuse an item whose paths climb out of the folder', () => {
		// Arrange
		const crafted: Item = { id: 'x', name: 'x', jpeg: '../x.JPG', raw: '/etc/x.NEF' };

		// Act
		const plan = planMoves([crafted, pair('A')], decisions({ x: 'hot', a: 'hot' }), folders, sizes);

		// Assert
		expect(plan.moves.map((move) => move.id)).toEqual(['a']);
		expect(plan.skipped).toEqual([{ name: 'x', reason: 'Outside the folder' }]);
	});

	it('should use the folder names from settings', () => {
		// Act
		const plan = planMoves(
			[pair('A')],
			decisions({ a: 'not' }),
			{ ...folders, not: 'rejects' },
			sizes
		);

		// Assert
		expect(plan.moves[0]?.files[0]?.to).toBe('rejects/A.JPG');
	});

	it('should total photos and bytes per decision', () => {
		// Act
		const plan = planMoves(
			[pair('A'), pair('B'), pair('C')],
			decisions({ a: 'hot', b: 'hot', c: 'not' }),
			folders,
			sizes
		);

		// Assert
		expect(plan.summary).toEqual({
			super: { photos: 0, bytes: 0 },
			hot: { photos: 2, bytes: 48 },
			not: { photos: 1, bytes: 24 }
		});
	});
});

describe('resolveMoveFolders', () => {
	it('should give a folder no move has touched the default names', () => {
		// Act
		const names = resolveMoveFolders([pair('DSC_1'), pair('DCIM/100A/DSC_2')], defaultMoveFolders);

		// Assert
		expect(names).toEqual({ super: 'super', hot: 'keep', not: 'reject' });
	});

	it('should use a name someone chose, but not the old defaults every preview used to save', () => {
		// Act
		const names = resolveMoveFolders([pair('DSC_1')], { super: 'best', hot: 'hot', not: 'trash' });

		// Assert
		expect(names).toEqual({ super: 'best', hot: 'keep', not: 'trash' });
	});

	it('should keep hot and not where an earlier move put photos, ignoring case', () => {
		// Act
		const names = resolveMoveFolders(
			[pair('DSC_1'), pair('HOT/DSC_2'), { id: 'not/dsc_3', name: 'DSC_3', raw: 'not/DSC_3.NEF' }],
			defaultMoveFolders
		);

		// Assert
		expect(names).toEqual({ super: 'super', hot: 'hot', not: 'not' });
	});

	it('should prefer the chosen name when both it and the old one hold photos', () => {
		// Act
		const names = resolveMoveFolders([pair('hot/DSC_1'), pair('picks/DSC_2')], {
			...defaultMoveFolders,
			hot: 'picks'
		});

		// Assert
		expect(names.hot).toBe('picks');
	});
});

describe('validFolderName', () => {
	it('should take a plain name and refuse paths, hidden and empty names', () => {
		// Assert
		expect(['keepers', 'Hot picks', '2026 selects'].map(validFolderName)).toEqual([
			true,
			true,
			true
		]);
		expect(
			['', '../out', 'a/b', 'a\\b', '.hidden', 'C:', 'x'.repeat(101)].map(validFolderName)
		).toEqual(Array(7).fill(false));
	});
});

describe('folderNameProblem', () => {
	it('should say in one line what is wrong with a name', () => {
		// Assert
		expect(['', 'x'.repeat(101), 'a/b', 'C:', '.hidden', 'keepers'].map(folderNameProblem)).toEqual(
			[
				'Give each folder a name',
				'Keep folder names to 100 characters',
				"Folder names can't have / \\ or :",
				"Folder names can't have / \\ or :",
				"Folder names can't start with a dot",
				undefined
			]
		);
	});
});

// Helpers

function pair(path: string, sidecars?: string[]): Item {
	const name = path.slice(path.lastIndexOf('/') + 1);
	return { id: path.toLowerCase(), name, jpeg: `${path}.JPG`, raw: `${path}.NEF`, sidecars };
}

function decisions(choices: Record<string, Decision>): Record<string, DecisionRecord> {
	return Object.fromEntries(
		Object.entries(choices).map(([id, decision]) => [id, { decision, at: 1, ms: 1, meta: {} }])
	);
}

function sizes(path: string): FileInfo | undefined {
	const hidden = path.slice(path.lastIndexOf('/') + 1).startsWith('.');
	return path.endsWith('.xmp') || hidden ? undefined : { bytes: 12, mtimeMs: 1 };
}
