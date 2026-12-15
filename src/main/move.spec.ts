import { createHash } from 'node:crypto';
import {
	chmod,
	copyFile,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	stat,
	symlink,
	utimes,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest';
import { planMoves } from '../shared/move-plan.ts';
import type { Decision, DecisionRecord, MoveFolders } from '../shared/types.ts';
import { listFiles, listItems } from './index/list.ts';
import { Journal, lastMove, recover, runBatch, sameFile, undoBatch, type MoveFs } from './move.ts';

let base: string;
let root: string;
let journals: string;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'swipe-move-'));
	root = join(base, 'shoot');
	journals = join(base, 'moves');
	await mkdir(root);
});

afterEach(async () => {
	await chmod(root, 0o755).catch(() => undefined);
	await rm(base, { recursive: true, force: true });
});

describe('runBatch', () => {
	it('should move each decided photo with its sidecars, byte for byte', async () => {
		// Arrange
		await files({
			'DSC_1.JPG': 'jpeg one',
			'DSC_1.NEF': 'raw one',
			'DSC_1.xmp': 'xmp',
			'DSC_2.JPG': 'jpeg two'
		});
		const before = await hashes();

		// Act
		const outcome = await move({ dsc_1: 'super', dsc_2: 'not' });

		// Assert
		expect(outcome.moved.map((entry) => entry.newId)).toEqual(['super/dsc_1', 'not/dsc_2']);
		expect(await hashes()).toEqual(
			renamed(before, {
				'DSC_1.JPG': 'super/DSC_1.JPG',
				'DSC_1.NEF': 'super/DSC_1.NEF',
				'DSC_1.xmp': 'super/DSC_1.xmp',
				'DSC_2.JPG': 'not/DSC_2.JPG'
			})
		);
	});

	it('should leave a photo whole where it is when its target name is taken', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'mine', 'DSC_1.NEF': 'raw', 'hot/DSC_1.NEF': 'someone else' });
		const before = await hashes();

		// Act
		const outcome = await move({ dsc_1: 'hot' });

		// Assert
		expect(outcome.collisions).toEqual([{ name: 'DSC_1', reason: 'DSC_1.NEF is already in hot' }]);
		expect(await hashes()).toEqual(before);
	});

	it('should refuse a photo that changed after the move was planned', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg' });
		const plan = await planFor({ dsc_1: 'hot' });
		await utimes(join(root, 'DSC_1.JPG'), new Date(2020, 1, 1), new Date(2020, 1, 1));

		// Act
		const outcome = await runBatch(
			await Journal.create(journals, { kind: 'move', root, moves: plan.moves })
		);

		// Assert
		expect(outcome.changed).toEqual([
			{ name: 'DSC_1', reason: 'DSC_1.JPG changed. Move again to include it.' }
		]);
		expect(await readdir(root)).toEqual(['DSC_1.JPG']);
	});

	it('should move a photo whose sidecar the move itself rewrote after the plan', async () => {
		// Arrange: ratings were exported before, and the move writes them again once confirmed.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.xmp': 'rating 3' });
		const plan = await planFor({ dsc_1: 'hot' });
		await writeFile(join(root, 'DSC_1.xmp'), 'rating 4!');

		// Act
		const outcome = await runBatch(
			await Journal.create(journals, { kind: 'move', root, moves: plan.moves })
		);

		// Assert
		expect(outcome.changed).toEqual([]);
		expect((await readdir(join(root, 'hot'))).toSorted()).toEqual(['DSC_1.JPG', 'DSC_1.xmp']);
	});

	it('should move a photo without a sidecar that went missing', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.THM': 'thumb' });
		const plan = await planFor({ dsc_1: 'hot' });
		await rm(join(root, 'DSC_1.THM'));

		// Act
		const outcome = await runBatch(
			await Journal.create(journals, { kind: 'move', root, moves: plan.moves })
		);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		expect((await readdir(join(root, 'hot'))).toSorted()).toEqual(['DSC_1.JPG']);
	});

	it('should refuse a photo whose file is gone since the plan', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg' });
		const plan = await planFor({ dsc_1: 'hot' });
		await rm(join(root, 'DSC_1.JPG'));

		// Act
		const outcome = await runBatch(
			await Journal.create(journals, { kind: 'move', root, moves: plan.moves }),
			{ stepDelayMs: 1 }
		);

		// Assert
		expect(outcome.changed).toEqual([{ name: 'DSC_1', reason: 'DSC_1.JPG is missing' }]);
	});

	it('should copy, check and only then remove across volumes', async () => {
		// Arrange: a link that fails like it does between two disks.
		await files({ 'DSC_1.JPG': 'jpeg bytes', 'DSC_1.NEF': 'raw bytes' });
		const before = await hashes();
		const otherDisk: MoveFs = {
			link: () => Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
			copyFile
		};

		// Act
		const outcome = await move({ dsc_1: 'super' }, otherDisk);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		const after = await hashes();
		expect(after.hash).toEqual(
			renamed(before, { 'DSC_1.JPG': 'super/DSC_1.JPG', 'DSC_1.NEF': 'super/DSC_1.NEF' }).hash
		);
		// utimes takes seconds as a float, so the copy keeps the time to the microsecond, not the nanosecond.
		const original = before.mtime['DSC_1.NEF'];
		assert(original !== undefined);
		expect(after.mtime['super/DSC_1.NEF']).toBeCloseTo(original, 0);
	});

	it('should throw away a copy that does not match and keep the original', async () => {
		// Arrange: a disk that garbles what it's given.
		await files({ 'DSC_1.JPG': 'the real bytes' });
		const before = await hashes();
		const badDisk: MoveFs = {
			link: () => Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
			copyFile: (_from, to) => writeFile(to, 'garbled', { flag: 'wx' })
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, badDisk);

		// Assert
		expect(outcome.failed[0]?.reason).toBe("The copy didn't match the original");
		expect(await hashes()).toEqual(before);
	});

	it('should report a folder it may not write to and lose nothing', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg' });
		const plan = await planFor({ dsc_1: 'hot' });
		await chmod(root, 0o555);

		// Act
		const outcome = await runBatch(
			await Journal.create(journals, { kind: 'move', root, moves: plan.moves })
		);

		// Assert
		expect(outcome.failed[0]?.reason).toBe("swipe isn't allowed to change this folder");
		expect(await readFile(join(root, 'DSC_1.JPG'), 'utf8')).toBe('jpeg');
	});

	it('should move within a disk that has no hard links, like an exFAT card', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg bytes', 'DSC_1.NEF': 'raw bytes' });
		const before = await hashes();
		const exFat: MoveFs = {
			link: () =>
				Promise.reject(Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })),
			copyFile
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, exFat);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		expect((await hashes()).hash).toEqual(
			renamed(before, { 'DSC_1.JPG': 'hot/DSC_1.JPG', 'DSC_1.NEF': 'hot/DSC_1.NEF' }).hash
		);
	});

	it("should leave a photo whole where it is when its folder won't let its files go", async () => {
		// Arrange: a card folder copied read-only, inside a shoot that can be written to.
		await files({ 'DCIM/100A/DSC_1.JPG': 'jpeg', 'DCIM/100A/DSC_1.NEF': 'raw' });
		const before = await hashes();
		await chmod(join(root, 'DCIM/100A'), 0o555);

		// Act
		const outcome = await move({ 'dcim/100a/dsc_1': 'hot' }).finally(() =>
			chmod(join(root, 'DCIM/100A'), 0o755)
		);

		// Assert
		expect(outcome.failed).toHaveLength(1);
		expect(await hashes()).toEqual(before);
		expect(await recover(journals)).toEqual([]);
	});

	it('should leave a photo whole when its decision folder name is taken by a file', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg', hot: 'not a folder' });
		const before = await hashes();

		// Act
		const outcome = await move({ dsc_1: 'hot' });

		// Assert
		expect(outcome.collisions).toHaveLength(1);
		expect(await hashes()).toEqual(before);
	});

	it.each([
		['FAT', 0x4d44],
		['exFAT', 0x2011bab0]
	])('should copy on a Linux %s card, where linking fails with EPERM', async (_kind, type) => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg bytes', 'DSC_1.NEF': 'raw bytes' });
		const before = await hashes();
		const card: MoveFs = {
			link: () =>
				Promise.reject(Object.assign(new Error('operation not permitted'), { code: 'EPERM' })),
			copyFile,
			statfs: () => Promise.resolve({ type })
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, card);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		expect((await hashes()).hash).toEqual(
			renamed(before, { 'DSC_1.JPG': 'hot/DSC_1.JPG', 'DSC_1.NEF': 'hot/DSC_1.NEF' }).hash
		);
	});

	it('should leave a photo whole when a file of it cannot be linked', async () => {
		// Arrange: a locked RAW refuses the link.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const locked: MoveFs = {
			link: (from, to) =>
				from.endsWith('.NEF')
					? Promise.reject(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }))
					: link(from, to),
			copyFile
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, locked);

		// Assert
		expect(outcome.failed).toEqual([
			{ name: 'DSC_1', reason: "swipe isn't allowed to change this folder" }
		]);
		expect(await hashes()).toEqual(before);
	});

	it.each([
		['ENOSPC', 'The disk is full'],
		['EROFS', 'The disk is read-only'],
		['EXDEV', "Couldn't move it to the other disk"],
		['EIO', 'The disk had an error'],
		['ENOTDIR', "A file is using the folder's name"],
		['ENOENT', 'A file is missing'],
		['EWHATEVER', "Couldn't move it"]
	])('should say %s in short copy, with no paths', async (code, reason) => {
		// Arrange: the raw error names the full path, as Node's do.
		await files({ 'DSC_1.JPG': 'jpeg' });
		const failing: MoveFs = {
			link: (from) =>
				Promise.reject(Object.assign(new Error(`${code}: failed, '${from}'`), { code })),
			copyFile: (from) =>
				Promise.reject(Object.assign(new Error(`${code}: failed, '${from}'`), { code }))
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, failing);

		// Assert
		expect(outcome.failed).toEqual([{ name: 'DSC_1', reason }]);
	});

	it('should move a photo with an upper-case .XMP sidecar', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.XMP': 'xmp' });

		// Act
		const outcome = await move({ dsc_1: 'hot' });

		// Assert
		expect(outcome.collisions).toEqual([]);
		expect((await readdir(join(root, 'hot'))).toSorted()).toEqual(['DSC_1.JPG', 'DSC_1.XMP']);
	});

	it('should move a symlinked photo as a link to the same file', async () => {
		// Arrange
		await files({ 'elsewhere/real.JPG': 'pixels' });
		await symlink(join(root, 'elsewhere/real.JPG'), join(root, 'LINK.JPG'));

		// Act
		await move({ link: 'hot' });

		// Assert
		expect((await lstat(join(root, 'hot/LINK.JPG'))).isSymbolicLink()).toBe(true);
		expect(await readFile(join(root, 'hot/LINK.JPG'), 'utf8')).toBe('pixels');
		expect(await readFile(join(root, 'elsewhere/real.JPG'), 'utf8')).toBe('pixels');
	});

	it('should keep a relative symlink relative, still reaching its file, there and back', async () => {
		// Arrange
		await files({ 'DCIM/real.JPG': 'pixels' });
		await symlink('real.JPG', join(root, 'DCIM/LINK.JPG'));

		// Act
		await move({ 'dcim/link': 'hot' });
		const moved = await readlink(join(root, 'hot/DCIM/LINK.JPG'));
		await undoBatch(journals, (await lastMove(journals, root))!);

		// Assert
		expect(moved).toBe('../../DCIM/real.JPG');
		expect(await readlink(join(root, 'DCIM/LINK.JPG'))).toBe('real.JPG');
		expect(await readFile(join(root, 'DCIM/LINK.JPG'), 'utf8')).toBe('pixels');
	});

	it('should repoint a link to a photo that moved, and back on undo', async () => {
		// Arrange: link.JPG reaches a photo in a card folder, and only that photo moves.
		await files({ 'DCIM/real.JPG': 'pixels' });
		await symlink('DCIM/real.JPG', join(root, 'link.JPG'));

		// Act
		const outcome = await move({ 'dcim/real': 'hot' });
		const moved = await readlink(join(root, 'link.JPG'));
		await undoBatch(journals, (await lastMove(journals, root))!);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		expect(moved).toBe('hot/DCIM/real.JPG');
		expect(await readlink(join(root, 'link.JPG'))).toBe('DCIM/real.JPG');
		expect(await readFile(join(root, 'link.JPG'), 'utf8')).toBe('pixels');
	});

	it('should keep links working when they move in the same batch as their photo, in either order', async () => {
		// Arrange: A sorts before the photo it reaches, and z after it.
		await files({ 'DCIM/real.JPG': 'pixels' });
		await symlink('DCIM/real.JPG', join(root, 'A.JPG'));
		await symlink(join(root, 'DCIM/real.JPG'), join(root, 'z.JPG'));

		// Act
		const outcome = await move({ a: 'not', 'dcim/real': 'hot', z: 'super' });

		// Assert
		expect(outcome.moved).toHaveLength(3);
		expect(await readlink(join(root, 'not/A.JPG'))).toBe('../hot/DCIM/real.JPG');
		expect(await readlink(join(root, 'super/z.JPG'))).toBe(join(root, 'hot/DCIM/real.JPG'));
		expect(await readFile(join(root, 'not/A.JPG'), 'utf8')).toBe('pixels');
		expect(await readFile(join(root, 'super/z.JPG'), 'utf8')).toBe('pixels');
	});

	it('should take AppleDouble files along, replacing the empty ones the system made on the way', async () => {
		// Arrange: a card from a Mac. On exFAT, macOS writes ._DSC_1.JPG itself as the copy lands.
		await files({
			'DSC_1.JPG': 'jpeg',
			'._DSC_1.JPG': 'tags',
			'DSC_1.NEF': 'raw',
			'._DSC_1.NEF': 'more tags'
		});
		const before = await hashes();
		// As measured on a real exFAT image: linking a photo fails with ENOTSUP, a ._ file with EPERM.
		const exFat: MoveFs = {
			link: (from) =>
				Promise.reject(
					Object.assign(new Error('not here'), {
						code: basename(from).startsWith('._') ? 'EPERM' : 'ENOTSUP'
					})
				),
			copyFile: async (from, to, mode) => {
				await copyFile(from, to, mode);
				if (!basename(to).startsWith('._'))
					await writeFile(join(dirname(to), `._${basename(to)}`), '');
			}
		};

		// Act
		const outcome = await move({ dsc_1: 'hot' }, exFat);

		// Assert
		expect(outcome.moved).toHaveLength(1);
		expect((await hashes()).hash).toEqual(
			renamed(before, {
				'DSC_1.JPG': 'hot/DSC_1.JPG',
				'._DSC_1.JPG': 'hot/._DSC_1.JPG',
				'DSC_1.NEF': 'hot/DSC_1.NEF',
				'._DSC_1.NEF': 'hot/._DSC_1.NEF'
			}).hash
		);
	});

	it('should leave a photo whole when an AppleDouble file was at its target before the move', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg', '._DSC_1.JPG': 'tags', 'hot/._DSC_1.JPG': 'not ours' });
		const before = await hashes();

		// Act
		const outcome = await move({ dsc_1: 'hot' });

		// Assert
		expect(outcome.collisions).toEqual([
			{ name: 'DSC_1', reason: '._DSC_1.JPG is already in hot' }
		]);
		expect(await hashes()).toEqual(before);
	});
});

describe('runBatch groups', () => {
	it("should keep every source until its group's commits are on disk", async () => {
		// Arrange: the app dies while linking the third photo; the first two are placed and committed.
		await files({ 'A.JPG': 'a', 'B.JPG': 'b', 'C.JPG': 'c' });
		const before = await hashes();
		const plan = await planFor({ a: 'hot', b: 'hot', c: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const reached = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: async (from, to) => {
				if (from.endsWith('C.JPG')) {
					reached.resolve();
					await new Promise(() => undefined);
				}
				await link(from, to);
			},
			copyFile
		};
		void runBatch(journal, { fs: dies });
		await reached.promise;
		const sources = await Promise.all(
			['A.JPG', 'B.JPG'].map((name) => lstat(join(root, name)).then(() => name))
		);

		// Act
		const [result] = await recover(journals);

		// Assert
		assert(result);
		expect(sources).toEqual(['A.JPG', 'B.JPG']);
		expect(result.forward.map((entry) => entry.id)).toEqual(['a', 'b']);
		expect(result.back.map((entry) => entry.id)).toEqual(['c']);
		expect((await hashes()).hash).toEqual(
			renamed(before, { 'A.JPG': 'hot/A.JPG', 'B.JPG': 'hot/B.JPG' }).hash
		);
	});

	it('should commit a slow group early, keeping the intent of the photos it left for the next', async () => {
		// Arrange: each step takes 30 ms, so a 50 ms group holds one photo.
		await files({ 'A.JPG': 'a', 'B.JPG': 'b', 'C.JPG': 'c' });
		const plan = await planFor({ a: 'hot', b: 'hot', c: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });

		// Act
		const outcome = await runBatch(journal, { stepDelayMs: 30 });

		// Assert
		const steps = await logged(journal);
		expect(outcome.moved).toHaveLength(3);
		expect(steps.filter((step) => 'placing' in step)).toHaveLength(3);
		expect(steps.findIndex((step) => step.move === 0 && 'done' in step)).toBeLessThan(
			steps.findIndex((step) => step.move === 1 && 'placed' in step)
		);
	});

	it('should hold at most a hundred photos between intent and done', async () => {
		// Arrange
		const names = Array.from({ length: 101 }, (_, index) => `P${String(index).padStart(3, '0')}`);
		await files(Object.fromEntries(names.map((name) => [`${name}.JPG`, name])));
		const plan = await planFor(
			Object.fromEntries(names.map((name) => [name.toLowerCase(), 'hot']))
		);
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });

		// Act
		const outcome = await runBatch(journal);

		// Assert
		let open = 0;
		let most = 0;
		for (const step of await logged(journal)) {
			if ('placing' in step) most = Math.max(most, ++open);
			if ('done' in step) open--;
		}
		expect(outcome.moved).toHaveLength(101);
		expect(most).toBe(100);
		expect(await listFiles(join(root, 'hot'))).toHaveLength(101);
	});
});

describe('Journal', () => {
	it('should read back a plan of thousands of photos whole', async () => {
		// Arrange
		const moves = Array.from({ length: 2001 }, (_, index) => ({
			id: `p${index}`,
			newId: `hot/p${index}`,
			name: `P${index}`,
			decision: 'hot' as const,
			files: [{ from: `P${index}.JPG`, to: `hot/P${index}.JPG`, bytes: index, mtimeMs: 1 }]
		}));

		// Act
		const created = await Journal.create(journals, { kind: 'move', root, moves });
		const [loaded] = await Journal.load(journals);

		// Assert
		assert(loaded);
		expect(loaded.journal.batch).toEqual(created.batch);
	});

	it('should let other work in between slices of a long plan and log', async () => {
		// Arrange: a plan of 2,002 lines and a log of 2,500, so each takes three slices.
		const moves = Array.from({ length: 2001 }, (_, index) => ({
			id: `p${index}`,
			newId: `hot/p${index}`,
			name: `P${index}`,
			decision: 'hot' as const,
			files: [{ from: `P${index}.JPG`, to: `hot/P${index}.JPG` }]
		}));
		const { batch } = await Journal.create(journals, { kind: 'move', root, moves });
		const events = moves.map((_, index) => ({ move: index, done: true }));
		events.push(...events.slice(0, 499));
		await writeFile(
			join(journals, `${batch.id}.log`),
			`${events.map((event) => JSON.stringify(event)).join('\n')}\n`
		);
		let pauses = 0;

		// Act
		const [loaded] = await Journal.load(journals, async () => {
			pauses++;
		});

		// Assert
		expect(loaded).toEqual({ journal: expect.objectContaining({ batch }), events });
		expect(pauses).toBe(4);
	});

	it('should still read a plan written whole, as journals were before', async () => {
		// Arrange
		const batch = {
			id: '2026-12-01T00-00-00-000Z-0000abcd',
			kind: 'move' as const,
			root,
			createdAt: '2026-12-01T00:00:00.000Z',
			moves: [
				{
					id: 'p1',
					newId: 'hot/p1',
					name: 'P1',
					decision: 'hot' as const,
					files: [{ from: 'P1.JPG', to: 'hot/P1.JPG' }]
				}
			]
		};
		await mkdir(journals, { recursive: true });
		await writeFile(join(journals, `${batch.id}.json`), JSON.stringify(batch));
		await writeFile(join(journals, `${batch.id}.log`), '{"move":0,"done":true}\n');

		// Act
		const [loaded] = await Journal.load(journals);

		// Assert
		expect(loaded).toEqual({
			journal: expect.objectContaining({ batch }),
			events: [{ move: 0, done: true }]
		});
	});

	it('should skip a plan with nothing in it', async () => {
		// Arrange
		await mkdir(journals, { recursive: true });
		await writeFile(join(journals, '0000-empty.plan'), '');

		// Act
		const loaded = await Journal.load(journals);

		// Assert
		expect(loaded).toEqual([]);
	});

	it('should close a log it never wrote', async () => {
		// Arrange
		const journal = await Journal.create(journals, { kind: 'move', root, moves: [] });

		// Act
		await journal.close();

		// Assert
		expect(await journal.events()).toEqual([]);
	});
});

describe('runBatch confinement', () => {
	it('should refuse a crafted plan that reaches outside the folder', async () => {
		// Arrange: a file next to the shoot, and a plan that names it through ...
		await writeFile(join(base, 'elsewhere.JPG'), 'not yours');
		await files({ 'DSC_1.JPG': 'mine' });
		const moves = [
			{
				id: 'x',
				newId: 'hot/x',
				name: 'elsewhere',
				decision: 'hot' as const,
				files: [{ from: '../elsewhere.JPG', to: 'hot/elsewhere.JPG' }]
			},
			{
				id: 'y',
				newId: 'y',
				name: 'DSC_1',
				decision: 'hot' as const,
				files: [{ from: 'DSC_1.JPG', to: '../stolen.JPG' }]
			}
		];

		// Act
		const outcome = await runBatch(await Journal.create(journals, { kind: 'move', root, moves }));

		// Assert
		expect(outcome.failed.map((entry) => entry.reason)).toEqual([
			'../elsewhere.JPG is outside the folder',
			'../stolen.JPG is outside the folder'
		]);
		expect(await readFile(join(base, 'elsewhere.JPG'), 'utf8')).toBe('not yours');
		expect(await readdir(base)).not.toContain('stolen.JPG');
	});

	it('should refuse to move into a decision folder that is a link to elsewhere', async () => {
		// Arrange
		await mkdir(join(base, 'pictures'));
		await symlink(join(base, 'pictures'), join(root, 'hot'));
		await files({ 'DSC_1.JPG': 'mine' });

		// Act
		const outcome = await move({ dsc_1: 'hot' });

		// Assert
		expect(outcome.failed).toEqual([
			{ name: 'DSC_1', reason: 'hot/DSC_1.JPG is outside the folder' }
		]);
		expect(await readdir(join(base, 'pictures'))).toEqual([]);
		expect(await readFile(join(root, 'DSC_1.JPG'), 'utf8')).toBe('mine');
	});

	it('should not let recovery remove a file outside the folder', async () => {
		// Arrange: a journal claiming a placed file that is really a twin outside.
		await writeFile(join(base, 'twin.JPG'), 'same');
		await files({ 'DSC_1.JPG': 'same' });
		const journal = await Journal.create(journals, {
			kind: 'move',
			root,
			moves: [
				{
					id: 'x',
					newId: 'y',
					name: 'x',
					decision: 'hot',
					files: [{ from: 'DSC_1.JPG', to: '../twin.JPG' }]
				}
			]
		});
		await journal.append({ move: 0, placed: 0, how: 'copy' });

		// Act
		await recover(journals);

		// Assert
		expect(await readFile(join(base, 'twin.JPG'), 'utf8')).toBe('same');
		expect(await readFile(join(root, 'DSC_1.JPG'), 'utf8')).toBe('same');
	});

	it('should leave a batch whose folder is gone for a later start', async () => {
		// Arrange
		await Journal.create(journals, { kind: 'move', root: join(base, 'unplugged'), moves: [] });

		// Act
		const recovered = await recover(journals);

		// Assert
		expect(recovered).toEqual([]);
	});
});

describe('undoBatch', () => {
	it('should put every moved file back exactly', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'a', 'DSC_1.NEF': 'b', 'DSC_2.JPG': 'c', 'DSC_3.JPG': 'd' });
		const before = await hashes();
		await move({ dsc_1: 'super', dsc_2: 'not' });

		// Act
		const last = await lastMove(journals, root);
		const outcome = await undoBatch(journals, last!, { stepDelayMs: 1 });

		// Assert
		expect(outcome.moved).toHaveLength(2);
		expect(await hashes()).toEqual(before);
		expect((await readdir(root)).toSorted()).toEqual([
			'DSC_1.JPG',
			'DSC_1.NEF',
			'DSC_2.JPG',
			'DSC_3.JPG'
		]);
		expect(await lastMove(journals, root)).toBeUndefined();
	});

	it('should move card subfolders under the decision folder and clear them all on undo', async () => {
		// Arrange
		await files({ 'DCIM/100A/DSC_1.JPG': 'a', 'DCIM/101A/DSC_1.JPG': 'b' });
		const before = await hashes();

		// Act
		const outcome = await move({ 'dcim/100a/dsc_1': 'hot', 'dcim/101a/dsc_1': 'hot' });
		const moved = await hashes();
		await undoBatch(journals, (await lastMove(journals, root))!);

		// Assert
		expect(outcome.moved).toHaveLength(2);
		expect(moved.hash).toEqual(
			renamed(before, {
				'DCIM/100A/DSC_1.JPG': 'hot/DCIM/100A/DSC_1.JPG',
				'DCIM/101A/DSC_1.JPG': 'hot/DCIM/101A/DSC_1.JPG'
			}).hash
		);
		expect(await hashes()).toEqual(before);
		expect(await readdir(root)).toEqual(['DCIM']);
	});

	it('should keep a decision folder that holds something else after the undo', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'a', 'hot/notes.txt': 'mine' });
		await move({ dsc_1: 'hot' });

		// Act
		await undoBatch(journals, (await lastMove(journals, root))!);

		// Assert
		expect(await readdir(join(root, 'hot'))).toEqual(['notes.txt']);
	});

	it('should still offer to undo the photos an undo had to leave', async () => {
		// Arrange: after the move, a new file takes DSC_2's old name, so the undo can't put it back.
		await files({ 'DSC_1.JPG': 'a', 'DSC_2.JPG': 'b' });
		await move({ dsc_1: 'hot', dsc_2: 'hot' });
		await files({ 'DSC_2.JPG': 'new' });
		await undoBatch(journals, (await lastMove(journals, root))!);
		await rm(join(root, 'DSC_2.JPG'));

		// Act
		const last = await lastMove(journals, root);

		// Assert
		expect(last?.moved.map((entry) => entry.id)).toEqual(['dsc_2']);
	});

	it('should have nothing to undo after a move where nothing moved', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'mine', 'hot/DSC_1.JPG': 'theirs' });

		// Act
		await move({ dsc_1: 'hot' });

		// Assert
		expect(await lastMove(journals, root)).toBeUndefined();
		expect(await lastMove(journals, join(base, 'elsewhere'))).toBeUndefined();
	});
});

describe('recover', () => {
	it('should roll a photo back when the crash came before its commit', async () => {
		// Arrange: the JPEG was linked into place, then the app died.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const journal = await Journal.create(journals, {
			kind: 'move',
			root,
			moves: (await planFor({ dsc_1: 'hot' })).moves
		});
		await files({ 'hot/DSC_1.JPG': 'jpeg' });
		await journal.append({ move: 0, placed: 0, how: 'copy' });

		// Act
		const [result] = await recover(journals);
		assert(result);

		// Assert
		expect(result.back.map((entry) => entry.id)).toEqual(['dsc_1']);
		expect(await hashes()).toEqual(before);
	});

	it('should finish a photo when the crash came after its commit', async () => {
		// Arrange: both files placed and the commit logged; one source already removed.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const journal = await Journal.create(journals, {
			kind: 'move',
			root,
			moves: (await planFor({ dsc_1: 'hot' })).moves
		});
		await files({ 'hot/DSC_1.JPG': 'jpeg', 'hot/DSC_1.NEF': 'raw' });
		await rm(join(root, 'DSC_1.JPG'));
		await journal.append({ move: 0, commit: true });

		// Act
		const [result] = await recover(journals);
		assert(result);

		// Assert
		expect(result.forward.map((entry) => entry.id)).toEqual(['dsc_1']);
		expect((await hashes()).hash).toEqual(
			renamed(before, { 'DSC_1.JPG': 'hot/DSC_1.JPG', 'DSC_1.NEF': 'hot/DSC_1.NEF' }).hash
		);
	});

	it('should settle each photo of a batch by how far it got', async () => {
		// Arrange: photo 0 finished, photo 1 never started, photo 2 half placed.
		await files({ 'A.JPG': 'a', 'B.JPG': 'b', 'C.JPG': 'c', 'C.NEF': 'c raw' });
		const before = await hashes();
		const plan = await planFor({ a: 'hot', b: 'hot', c: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		await files({ 'hot/A.JPG': 'a', 'hot/C.JPG': 'c' });
		await rm(join(root, 'A.JPG'));
		await journal.append({ move: 0, commit: true });
		await journal.append({ move: 0, done: true });
		await journal.append({ move: 2, placed: 0, how: 'link' });

		// Act
		const [result] = await recover(journals);
		assert(result);

		// Assert
		expect(result.forward).toEqual([]);
		expect(result.back.map((entry) => entry.id)).toEqual(['c']);
		expect((await hashes()).hash).toEqual(renamed(before, { 'A.JPG': 'hot/A.JPG' }).hash);
	});

	it('should close a batch that crashed before its first step', async () => {
		// Arrange
		await files({ 'A.JPG': 'a' });
		await Journal.create(journals, {
			kind: 'move',
			root,
			moves: (await planFor({ a: 'hot' })).moves
		});

		// Act
		const [result] = await recover(journals);

		// Assert
		expect(result).toMatchObject({ forward: [], back: [] });
		expect(await recover(journals)).toEqual([]);
	});

	it('should take back a link the crash left before it was logged', async () => {
		// Arrange: the app dies right after the JPEG's link, before the journal says so.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const plan = await planFor({ dsc_1: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const linked = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: async (from, to) => {
				await link(from, to);
				linked.resolve();
				await new Promise(() => undefined);
			},
			copyFile
		};
		void runBatch(journal, { fs: dies });
		await linked.promise;

		// Act
		await recover(journals);

		// Assert
		expect(await hashes()).toEqual(before);
	});

	it('should remove a copy the crash cut off midway', async () => {
		// Arrange: across disks, the app dies halfway through copying the RAW.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'all of the raw' });
		const before = await hashes();
		const plan = await planFor({ dsc_1: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const cut = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: () => Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
			copyFile: async (from, to, mode) => {
				if (!from.endsWith('.NEF')) return copyFile(from, to, mode);
				await writeFile(to, 'all of', { flag: 'wx' });
				cut.resolve();
				await new Promise(() => undefined);
			}
		};
		void runBatch(journal, { fs: dies });
		await cut.promise;

		// Act
		await recover(journals);

		// Assert
		expect(await hashes()).toEqual(before);
	});

	it('should put a photo back when the crash came before its first file landed', async () => {
		// Arrange: the intent is logged, then the app dies before the link is made.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const plan = await planFor({ dsc_1: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const reached = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: async () => {
				reached.resolve();
				await new Promise(() => undefined);
			},
			copyFile
		};
		void runBatch(journal, { fs: dies });
		await reached.promise;

		// Act
		const [result] = await recover(journals);
		assert(result);

		// Assert
		expect(result.back.map((entry) => entry.id)).toEqual(['dsc_1']);
		expect(await hashes()).toEqual(before);
	});

	it('should keep a file that took a target name after the intent was logged', async () => {
		// Arrange: another app wrote hot/DSC_1.JPG between the intent and the link.
		await files({ 'DSC_1.JPG': 'the real photo' });
		const journal = await Journal.create(journals, {
			kind: 'move',
			root,
			moves: (await planFor({ dsc_1: 'hot' })).moves
		});
		await journal.append({ move: 0, placing: true });
		await files({ 'hot/DSC_1.JPG': 'something else' });

		// Act
		await recover(journals);

		// Assert
		expect(await readFile(join(root, 'DSC_1.JPG'), 'utf8')).toBe('the real photo');
		expect(await readFile(join(root, 'hot/DSC_1.JPG'), 'utf8')).toBe('something else');
	});

	it('should remove an empty copy the crash cut off before any bytes landed', async () => {
		// Arrange: across disks, the app dies right after creating the RAW's copy.
		await files({ 'DSC_1.JPG': 'jpeg', 'DSC_1.NEF': 'raw' });
		const before = await hashes();
		const plan = await planFor({ dsc_1: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const cut = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: () => Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
			copyFile: async (from, to, mode) => {
				if (!from.endsWith('.NEF')) return copyFile(from, to, mode);
				await writeFile(to, '', { flag: 'wx' });
				cut.resolve();
				await new Promise(() => undefined);
			}
		};
		void runBatch(journal, { fs: dies });
		await cut.promise;

		// Act
		await recover(journals);

		// Assert
		expect(await hashes()).toEqual(before);
	});

	it('should keep a cut-off copy whose source is gone', async () => {
		// Arrange: the copy was cut off, then the original went before the next start.
		await files({ 'DSC_1.JPG': 'all of the jpeg' });
		const plan = await planFor({ dsc_1: 'hot' });
		const journal = await Journal.create(journals, { kind: 'move', root, moves: plan.moves });
		const cut = Promise.withResolvers<void>();
		const dies: MoveFs = {
			link: () => Promise.reject(Object.assign(new Error('cross-device link'), { code: 'EXDEV' })),
			copyFile: async (_from, to) => {
				await writeFile(to, 'all of', { flag: 'wx' });
				cut.resolve();
				await new Promise(() => undefined);
			}
		};
		void runBatch(journal, { fs: dies });
		await cut.promise;
		await rm(join(root, 'DSC_1.JPG'));

		// Act
		await recover(journals);

		// Assert
		expect(await readFile(join(root, 'hot/DSC_1.JPG'), 'utf8')).toBe('all of');
	});

	it('should skip a journal it cannot read', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg' });
		await move({ dsc_1: 'hot' });
		await writeFile(join(journals, '0000-garbled.json'), '{"id":"0000-garb');

		// Act
		const recovered = await recover(journals);

		// Assert
		expect(recovered).toEqual([]);
		expect((await lastMove(journals, root))?.moved).toHaveLength(1);
	});

	it('should never remove a file whose twin differs', async () => {
		// Arrange: a half-written copy sits at the target.
		await files({ 'DSC_1.JPG': 'the real photo' });
		const journal = await Journal.create(journals, {
			kind: 'move',
			root,
			moves: (await planFor({ dsc_1: 'hot' })).moves
		});
		await files({ 'hot/DSC_1.JPG': 'the real' });
		await journal.append({ move: 0, placed: 0, how: 'copy' });

		// Act
		await recover(journals);

		// Assert
		expect(await readFile(join(root, 'DSC_1.JPG'), 'utf8')).toBe('the real photo');
		expect(await readFile(join(root, 'hot/DSC_1.JPG'), 'utf8')).toBe('the real');
	});

	it('should leave finished batches alone and survive a torn last line', async () => {
		// Arrange
		await files({ 'DSC_1.JPG': 'jpeg' });
		await move({ dsc_1: 'hot' });
		const [loaded] = await Journal.load(journals);
		assert(loaded);
		const { journal } = loaded;
		await writeFile(join(journals, `${journal.batch.id}.log`), '{"move":0,"comm', { flag: 'a' });

		// Act
		const recovered = await recover(journals);

		// Assert
		expect(recovered).toEqual([]);
	});
});

describe('sameFile', () => {
	it('should tell identical copies from different files', async () => {
		// Arrange
		await files({ a: 'same', b: 'same', c: 'diff' });

		// Assert
		expect(await sameFile(join(root, 'a'), join(root, 'b'))).toBe(true);
		expect(await sameFile(join(root, 'a'), join(root, 'c'))).toBe(false);
		expect(await sameFile(join(root, 'a'), join(root, 'missing'))).toBe(false);
	});
});

// Helpers

async function files(contents: Record<string, string>): Promise<void> {
	for (const [path, text] of Object.entries(contents)) {
		await mkdir(join(root, path, '..'), { recursive: true });
		await writeFile(join(root, path), text);
	}
}

// These tests are about how photos move, so they name the folders themselves.
const folders: MoveFolders = { super: 'super', hot: 'hot', not: 'not' };

async function planFor(choices: Record<string, Decision>) {
	const items = await listItems(root);
	const decided: Record<string, DecisionRecord> = Object.fromEntries(
		Object.entries(choices).map(([id, decision]) => [id, { decision, at: 1, ms: 1, meta: {} }])
	);
	const info = new Map<string, { bytes: number; mtimeMs: number }>();
	for (const path of await listFiles(root)) {
		const { size, mtimeMs } = await stat(join(root, path));
		info.set(path, { bytes: size, mtimeMs });
	}
	return planMoves(items, decided, folders, (path) => info.get(path));
}

async function move(choices: Record<string, Decision>, fs?: MoveFs) {
	const plan = await planFor(choices);
	return runBatch(await Journal.create(journals, { kind: 'move', root, moves: plan.moves }), {
		fs
	});
}

/** Content hash and mtime of every file under the shoot, by relative path. */
async function hashes(): Promise<{ hash: Record<string, string>; mtime: Record<string, number> }> {
	const hash: Record<string, string> = {};
	const mtime: Record<string, number> = {};
	for (const path of (await listFiles(root)).toSorted()) {
		hash[path] = createHash('sha256')
			.update(await readFile(join(root, path)))
			.digest('hex');
		mtime[path] = (await stat(join(root, path))).mtimeMs;
	}
	return { hash, mtime };
}

/** Every step a batch's journal logged, in order. */
async function logged(journal: Journal): Promise<{ move?: number }[]> {
	return (await journal.events()) as { move?: number }[];
}

function renamed(before: Awaited<ReturnType<typeof hashes>>, moves: Record<string, string>) {
	const rename = (record: Record<string, string | number>) =>
		Object.fromEntries(
			Object.entries(record)
				.map(([path, value]) => [moves[path] ?? path, value])
				.toSorted(([a], [b]) => String(a).localeCompare(String(b)))
		);
	return { hash: rename(before.hash), mtime: rename(before.mtime) };
}
