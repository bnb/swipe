import { fc, it } from '@fast-check/vitest';
import { createHash } from 'node:crypto';
import {
	appendFile,
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	open as openFile,
	readdir,
	readFile,
	rm,
	truncate,
	writeFile
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, beforeEach, describe, expect, vi } from 'vitest';
import { defaultMoveFolders } from '../shared/move-plan.ts';
import { defaultPrefetch } from '../shared/prefetch.ts';
import type { Decision, DecisionRecord, Decisions } from '../shared/types.ts';
import { Store, type Change, type FolderData } from './store.ts';

let dir: string;
let errors: unknown[];
let stores: Store[];
/** Gives each property run its own folder. */
let runs = 0;

beforeEach(async () => {
	// Torn down per call: @fast-check/vitest runs this hook more than once for a property, and a shared
	// afterEach would only remove the last folder.
	const created = await mkdtemp(join(tmpdir(), 'swipe-store-'));
	const opened: Store[] = [];
	dir = created;
	errors = [];
	stores = opened;
	return async () => {
		vi.restoreAllMocks();
		// A write still waiting on its timer would land after the folder is gone and make it again.
		await Promise.all(opened.map((store) => store.flush()));
		await rm(created, { recursive: true, force: true });
	};
});

describe('Store.settings', () => {
	it('should start with the defaults', async () => {
		// Arrange
		const store = open();

		// Act
		const settings = await store.settings();

		// Assert
		expect(settings).toEqual({
			hintSeen: false,
			prefetch: defaultPrefetch,
			achievements: {},
			moveFolders: defaultMoveFolders
		});
	});

	it('should keep saved settings across restarts', async () => {
		// Arrange
		const store = open();
		await store.saveSettings({ hintSeen: true, lastFolder: '/Volumes/Card' });
		await store.flush();

		// Act
		const settings = await open().settings();

		// Assert
		expect(settings).toMatchObject({ hintSeen: true, lastFolder: '/Volumes/Card' });
	});
});

describe('Store.setDecision', () => {
	it('should keep decisions per folder across restarts', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'dsc_1', record('super'));
		await store.setDecision('/photos/b', 'dsc_1', record('not'));
		await store.flush();

		// Act
		const reopened = open();
		const a = await reopened.folder('/photos/a');
		const b = await reopened.folder('/photos/b');

		// Assert
		expect(a.decisions.dsc_1?.decision).toBe('super');
		expect(b.decisions.dsc_1?.decision).toBe('not');
	});

	it('should forget a decision set to null', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'dsc_1', record('hot'));

		// Act
		await store.setDecision('/photos/a', 'dsc_1', null);

		// Assert
		expect((await store.folder('/photos/a')).decisions).toEqual({});
	});

	it('should write a burst of decisions as one file write', async () => {
		// Arrange
		const store = open();

		// Act
		for (let index = 0; index < 50; index++)
			await store.setDecision('/p', `dsc_${index}`, record('hot'));
		await store.flush();

		// Assert
		const [data] = await store.allFolders();
		assert(data);
		expect(Object.keys(data.decisions)).toHaveLength(50);
	});

	it('should keep a decision on a photo named __proto__ across restarts', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', '__proto__', record('super'));
		await store.flush();

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(Object.keys(data.decisions)).toEqual(['__proto__']);
	});

	it('should say when a decision reached the disk, and when it could not', async () => {
		// Arrange: one store can write; the other's folders folder is taken by a file.
		const good = open();
		await writeFile(join(dir, 'blocked'), '');
		const blocked = open(join(dir, 'blocked'));

		// Act
		const saved = good.setDecision('/p', 'dsc_1', record('hot'));
		const refused = blocked.setDecision('/p', 'dsc_1', record('hot'));

		// Assert
		await Promise.all([
			expect(saved).resolves.toBeUndefined(),
			expect(refused).rejects.toThrow(/ENOTDIR|EEXIST/)
		]);
		expect((await open().folder('/p')).decisions).toHaveProperty('dsc_1');
		expect(errors).not.toHaveLength(0);
	});
});

describe('Store.addMeta', () => {
	it('should add metadata to the decision it was read for', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'dsc_1', record('hot'));

		// Act
		await store.addMeta('/p', 'dsc_1', 1, { camera: 'NIKON Z 6' });

		// Assert
		expect((await store.folder('/p')).decisions.dsc_1?.meta).toEqual({ camera: 'NIKON Z 6' });
	});

	it('should leave a decision taken back or made again since alone', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'again', { ...record('not'), at: 2 });

		// Act
		await store.addMeta('/p', 'undone', 1, { camera: 'NIKON Z 6' });
		await store.addMeta('/p', 'again', 1, { camera: 'NIKON Z 6' });

		// Assert
		expect((await store.folder('/p')).decisions).toEqual({ again: { ...record('not'), at: 2 } });
	});
});

describe('Store.folder', () => {
	it('should set an unreadable decisions file aside and start the folder fresh', async () => {
		// Arrange
		const first = open();
		await first.setDecision('/photos/a', 'x', record('hot'));
		await first.close();
		const [file] = await readdir(join(dir, 'folders'));
		assert(file);
		await writeFile(join(dir, 'folders', file), '{"decisions": {"x": ');

		// Act
		const data = await open().folder('/photos/a');

		// Assert
		expect(data.decisions).toEqual({});
		expect(data.setAside).toMatch(/\.corrupt-.*\.json$/);
		expect(await readFile(data.setAside ?? '', 'utf8')).toBe('{"decisions": {"x": ');
		expect(errors).toHaveLength(1);
	});

	it('should report it when the unreadable file cannot be moved aside', async () => {
		// Arrange
		const first = open();
		await first.setDecision('/photos/a', 'x', record('hot'));
		await first.close();
		const folders = join(dir, 'folders');
		const [file] = await readdir(folders);
		assert(file);
		await writeFile(join(folders, file), 'garbage');
		await chmod(folders, 0o555);

		// Act
		const data = await open().folder('/photos/a');
		await chmod(folders, 0o755);

		// Assert
		expect(data.decisions).toEqual({});
		expect(errors).toHaveLength(2);
	});

	it('should open decisions saved before folders had a log', async () => {
		// Arrange
		await mkdir(join(dir, 'folders'));
		await writeFile(
			join(dir, 'folders', `${hash('/old')}.json`),
			JSON.stringify({ path: '/old', itemCount: 1, decisions: { x: record('hot') }, exported: {} })
		);
		const store = open();

		// Act
		await store.setDecision('/old', 'y', record('not'));
		const data = await open().folder('/old');

		// Assert
		expect(decisionsOf(data)).toEqual({ x: 'hot', y: 'not' });
	});

	it('should not count a set-aside file as a folder or save the note', async () => {
		// Arrange
		await mkdir(join(dir, 'folders'), { recursive: true });
		await writeFile(join(dir, 'folders', `${'a'.repeat(40)}.json`), 'nope');
		const store = open();
		const data = await store.folder('/photos/whatever');
		await store.setDecision('/photos/whatever', 'x', record('hot'));

		// Act
		const folders = await store.allFolders();

		// Assert
		expect(data.setAside).toBeUndefined();
		expect(folders.map((folder) => Object.keys(folder))).toEqual([
			['path', 'itemCount', 'decisions', 'exported']
		]);
	});
});

describe('Store.rekey', () => {
	it('should leave alone what a photo never had', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'dsc_1', record('hot'));

		// Act
		await store.rekey('/p', [
			{ id: 'dsc_1', newId: 'hot/dsc_1' },
			{ id: 'gone', newId: 'hot/gone' }
		]);

		// Assert
		const data = await store.folder('/p');
		expect(Object.keys(data.decisions)).toEqual(['hot/dsc_1']);
		expect(data.exported).toEqual({});
	});

	it('should carry decisions and export state over to moved ids', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'dsc_1', record('super'));
		await store.setExported('/p', { dsc_1: 5 });

		// Act
		await store.rekey('/p', [{ id: 'dsc_1', newId: 'super/dsc_1' }]);

		// Assert
		const data = await store.folder('/p');
		expect(Object.keys(data.decisions)).toEqual(['super/dsc_1']);
		expect(data.exported).toEqual({ 'super/dsc_1': 5 });
	});

	it('should re-key a move of thousands a slice per log line, losing none', async () => {
		// Arrange
		const store = open();
		const ids = Array.from({ length: 2500 }, (_, index) => `dsc_${index}`);
		for (const id of ids) void store.setDecision('/p', id, record('hot'));
		await store.flush();

		// Act
		await store.rekey(
			'/p',
			ids.map((id) => ({ id, newId: `hot/${id}` }))
		);

		// Assert
		const data = await store.folder('/p');
		const lines = (await readFile(logFile('/p'), 'utf8')).split('\n').filter(Boolean);
		expect(Object.keys(data.decisions).toSorted()).toEqual(ids.map((id) => `hot/${id}`).toSorted());
		expect(lines.filter((line) => line.includes('"op":"rekey"'))).toHaveLength(3);
	});

	it('should repair only photos whose decision is still under the old id and not yet the new', async () => {
		// Arrange: one photo a crash left behind, one already re-keyed, one decided again since.
		const store = open();
		await store.setDecision('/p', 'left', record('hot'));
		await store.setDecision('/p', 'hot/done', record('hot'));
		await store.setDecision('/p', 'again', record('not'));
		await store.setDecision('/p', 'hot/again', record('super'));

		// Act
		await store.rekey(
			'/p',
			['left', 'done', 'again'].map((id) => ({ id, newId: `hot/${id}` })),
			true
		);

		// Assert
		expect(decisionsOf(await store.folder('/p'))).toEqual({
			'hot/left': 'hot',
			'hot/done': 'hot',
			again: 'not',
			'hot/again': 'super'
		});
	});
});

describe('Store.allRecords', () => {
	it("should give every other folder's decisions as JSON, metadata and all", async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'x', { ...record('hot'), meta: { iso: 100 } });
		await store.setDecision('/photos/b', 'y', record('not'));
		await store.setItemCount('/photos/a', 3);

		// Act
		const records = JSON.parse(await store.allRecords('/photos/b')) as unknown;

		// Assert
		expect(records).toEqual([
			{
				path: '/photos/a',
				itemCount: 3,
				decisions: { x: { ...record('hot'), meta: { iso: 100 } } }
			}
		]);
	});
});

describe('Store.allFolders', () => {
	it('should list every folder with decisions, including unsaved changes', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'x', record('hot'));
		await store.setDecision('/photos/b', 'y', record('not'));

		// Act
		const folders = await store.allFolders();

		// Assert
		expect(folders.map((folder) => folder.path).toSorted()).toEqual(['/photos/a', '/photos/b']);
	});

	it('should skip a temp file a crash left behind mid-write', async () => {
		// Arrange: write-file-atomic writes `<name>.json.<suffix>` and renames it over the original.
		const store = open();
		await store.setDecision('/photos/a', 'x', record('hot'));
		await store.close();
		const [file] = await readdir(join(dir, 'folders'));
		assert(file);
		await copyFile(join(dir, 'folders', file), join(dir, 'folders', `${file}.3821974`));

		// Act
		const folders = await open().allFolders();

		// Assert
		expect(folders.map((folder) => folder.path)).toEqual(['/photos/a']);
	});

	it('should leave out the folder it was asked to', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'x', record('hot'));
		await store.setDecision('/photos/b', 'y', record('not'));

		// Act
		const folders = await store.allFolders('/photos/a');

		// Assert
		expect(folders.map((folder) => folder.path)).toEqual(['/photos/b']);
	});

	it('should read decisions another run left in a log', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/photos/a', 'x', record('hot'));

		// Act
		const folders = await open().allFolders();

		// Assert
		expect(folders.map((folder) => Object.keys(folder.decisions))).toEqual([['x']]);
	});

	it('should return nothing before anything was saved', async () => {
		// Act
		const folders = await open().allFolders();

		// Assert
		expect(folders).toEqual([]);
	});
});

describe('Store writes', () => {
	it('should refuse a change and report it when its files are unusable', async () => {
		// Arrange: a file where the folders directory should be breaks every folder read and write.
		await writeFile(join(dir, 'folders'), 'in the way');
		const store = open();

		// Act
		const saved = store.setDecision('/p', 'x', record('hot'));

		// Assert
		await expect(saved).rejects.toThrow(/ENOTDIR/);
		expect((await store.folder('/p')).decisions).toEqual({});
		expect(errors.length).toBeGreaterThan(0);
	});

	it('should start fresh from a corrupt settings file', async () => {
		// Arrange
		await writeFile(join(dir, 'settings.json'), '{"hintSeen": tr');

		// Act
		const settings = await open().settings();

		// Assert
		expect(settings.hintSeen).toBe(false);
		expect(errors).toHaveLength(1);
	});

	it('should write valid JSON', async () => {
		// Arrange
		const store = open();
		await store.saveSettings({ hintSeen: true });

		// Act
		await store.flush();

		// Assert
		expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toMatchObject({
			hintSeen: true
		});
	});
});

describe('Store log', () => {
	it('should keep decisions made before a crash', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'dsc_1', record('hot'));
		await crashed.setDecision('/p', 'dsc_2', record('super'));

		// Act: no close, as when the app is killed
		const data = await open().folder('/p');

		// Assert
		expect(decisionsOf(data)).toEqual({ dsc_1: 'hot', dsc_2: 'super' });
	});

	it('should append each change as one versioned line', async () => {
		// Arrange
		const store = open();

		// Act
		await Promise.all([
			store.setDecision('/p', 'dsc_1', record('hot')),
			store.setItemCount('/p', 3)
		]);

		// Assert
		const lines = (await readFile(logFile('/p'), 'utf8')).split('\n');
		expect(lines.slice(0, -1).map((line) => JSON.parse(line) as unknown)).toEqual([
			{ version: 1, seq: 1, op: 'decide', id: 'dsc_1', record: record('hot') },
			{ version: 1, seq: 2, op: 'itemCount', itemCount: 3 }
		]);
	});

	it('should skip a line a crash cut off mid-way', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'dsc_1', record('hot'));
		await appendFile(logFile('/p'), '{"version":1,"seq":2,"op":"decide","id":"dsc_2","rec');

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(decisionsOf(data)).toEqual({ dsc_1: 'hot' });
		expect(errors).toEqual([]);
	});

	it('should skip a line that holds no change', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'dsc_1', record('hot'));
		await appendFile(logFile('/p'), 'null\n{"op":"decide","id":"dsc_1","record":null}\n');

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(decisionsOf(data)).toEqual({ dsc_1: 'hot' });
	});

	it('should apply a log in the order it was written', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'dsc_1', record('hot'));
		await crashed.rekey('/p', [{ id: 'dsc_1', newId: 'hot/dsc_1' }]);
		await crashed.setDecision('/p', 'dsc_1', record('not'));

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(decisionsOf(data)).toEqual({ 'hot/dsc_1': 'hot', dsc_1: 'not' });
	});

	it('should fold a log left by a crash into the snapshot on open', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'dsc_1', record('hot'));

		// Act
		await open().folder('/p');

		// Assert
		expect(await readdir(join(dir, 'folders'))).toEqual([`${hash('/p')}.json`]);
		expect(await snapshot('/p')).toMatchObject({ version: 1, seq: 1, decisions: { dsc_1: {} } });
	});

	it('should never apply a line the snapshot already holds', async () => {
		// Arrange: a crash between writing the snapshot and dropping its log leaves both. Applied
		// twice, the move would carry dsc_1's later decision over dsc_2's.
		const store = open();
		await store.setDecision('/p', 'dsc_2', record('hot'));
		await store.rekey('/p', [{ id: 'dsc_1', newId: 'dsc_2' }]);
		await store.setDecision('/p', 'dsc_1', record('not'));
		const log = await readFile(logFile('/p'), 'utf8');
		await store.close();
		await writeFile(logFile('/p'), log);

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(decisionsOf(data)).toEqual({ dsc_2: 'hot', dsc_1: 'not' });
	});

	// Each run syncs a few files, at 15 to 25 ms a full sync on a busy Mac, so fewer runs than
	// usual keep each property to about a second.
	it.prop([fc.array(decide(), { minLength: 1 }), fc.nat()], { numRuns: 10 })(
		'should always open with exactly the changes written whole before a crash cut the log',
		async (changes, at) => {
			// Arrange: its own folder, since a run a timeout cut off would go on in the next test's.
			const root = dir;
			const path = `/cut/${++runs}`;
			const crashed = open(root, 0);
			await Promise.all(
				changes.map((change) => crashed.setDecision(path, change.id, change.record))
			);
			const log = await readFile(logFile(path, root), 'utf8');
			const length = at % (log.length + 1);
			await truncate(logFile(path, root), length);

			// Act
			const data = await open(root).folder(path);

			// Assert
			// A line counts once all of it is there, with or without its newline.
			const whole = log.slice(0, length + 1).split('\n').length - 1;
			expect(data.decisions).toEqual(model(changes.slice(0, whole)));
		}
	);

	it.prop([fc.array(step(), { minLength: 1 })], { numRuns: 10 })(
		'should always hold what a model of the same changes holds, across crashes and quits',
		async (steps) => {
			// Arrange: its own folder, since a run a timeout cut off would go on in the next test's.
			const root = dir;
			const path = `/model/${++runs}`;
			const changes: Change[] = [];
			const saving: Promise<void>[] = [];
			let store = open(root, 0);

			// Act
			for (const action of steps) {
				if (action === 'crash' || action === 'quit') {
					await Promise.all(saving.splice(0));
					await (action === 'crash' ? store.flush() : store.close());
					store = open(root, 0);
					continue;
				}
				changes.push(action);
				saving.push(
					action.op === 'decide'
						? store.setDecision(path, action.id, action.record)
						: store.rekey(path, action.moves)
				);
			}
			await Promise.all(saving);

			// Assert
			const expected = model(changes);
			const totals = (await store.totals()).find((entry) => entry.path === path);
			expect((await store.folder(path)).decisions).toEqual(expected);
			expect(totals?.counts ?? counts({})).toEqual(counts(expected));
		}
	);
});

describe('Store.close', () => {
	it('should leave a folder with nothing new alone', async () => {
		// Arrange
		const store = open();
		await store.folder('/p');

		// Act
		await store.close();

		// Assert
		expect(await readdir(dir)).not.toContain('folders');
	});

	it('should fold every log into its snapshot', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'dsc_1', record('hot'));

		// Act
		await store.close();

		// Assert
		expect(await readdir(join(dir, 'folders'))).toEqual([`${hash('/p')}.json`]);
		expect(await snapshot('/p')).toEqual({
			version: 1,
			seq: 1,
			path: '/p',
			itemCount: 0,
			decisions: { dsc_1: record('hot') },
			exported: {}
		});
	});
});

describe('Store.totals', () => {
	it("should count each folder's decisions", async () => {
		// Arrange
		const store = open();
		await store.setDecision('/a', 'x', record('hot'));
		await store.setDecision('/a', 'y', record('super'));
		await store.setDecision('/b', 'z', record('not'));
		await store.setItemCount('/a', 2);
		await store.close();

		// Act
		const totals = await open().totals();

		// Assert
		expect(totals.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: '/a', itemCount: 2, counts: { hot: 1, not: 0, super: 1 } },
			{ path: '/b', itemCount: 0, counts: { hot: 0, not: 1, super: 0 } }
		]);
	});

	it('should answer from its own file without reading a folder', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/a', 'x', record('hot'));
		await store.close();
		await rm(join(dir, 'folders'), { recursive: true });

		// Act
		const totals = await open().totals();

		// Assert
		expect(totals).toEqual([{ path: '/a', itemCount: 0, counts: { hot: 1, not: 0, super: 0 } }]);
	});

	it('should count every folder once when there are no totals yet', async () => {
		// Arrange: a snapshot from before logs and totals.
		await mkdir(join(dir, 'folders'));
		await writeFile(
			join(dir, 'folders', `${hash('/old')}.json`),
			JSON.stringify({ path: '/old', itemCount: 4, decisions: { x: record('hot') }, exported: {} })
		);

		// Act
		const totals = await open().totals();

		// Assert
		expect(totals).toEqual([{ path: '/old', itemCount: 4, counts: { hot: 1, not: 0, super: 0 } }]);
	});

	it('should keep the totals file current once read', async () => {
		// Arrange
		const store = open();
		await store.totals();

		// Act
		await store.setDecision('/a', 'x', record('super'));
		await store.flush();

		// Assert
		expect(JSON.parse(await readFile(join(dir, 'totals.json'), 'utf8'))).toEqual({
			version: 1,
			folders: [{ path: '/a', itemCount: 0, counts: { hot: 0, not: 0, super: 1 } }]
		});
	});
});

describe('Store failures', () => {
	it('should drop a change it could not write, so it never comes back', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'saved', record('hot'));
		await writable(false);

		// Act
		const refused = store.setDecision('/p', 'refused', record('hot'));

		// Assert
		await expect(refused).rejects.toThrow(/EACCES/);
		await writable(true);
		await store.close();
		expect(decisionsOf(await open().folder('/p'))).toEqual({ saved: 'hot' });
	});

	it('should leave no trace of a group the disk failed to sync', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'saved', record('hot'));
		const before = await readFile(logFile('/p'), 'utf8');
		vi.spyOn(await fileHandle(), 'sync').mockRejectedValueOnce(new Error('EIO: i/o error, fsync'));

		// Act
		const lost = store.setDecision('/p', 'lost', record('hot'));

		// Assert
		await expect(lost).rejects.toThrow(/EIO/);
		expect(await readFile(logFile('/p'), 'utf8')).toBe(before);
	});

	it('should settle a change only stats need, even one it could not write', async () => {
		// Arrange
		await writeFile(join(dir, 'folders'), 'in the way');
		const store = open();

		// Act
		const saved = store.setItemCount('/p', 3);

		// Assert
		await expect(saved).resolves.toBeUndefined();
		expect(errors.length).toBeGreaterThan(0);
	});

	it('should report a log it could not set aside', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'x', record('hot'));
		await writeFile(join(dir, 'folders', `${hash('/p')}.json`), 'garbage');
		await chmod(join(dir, 'folders'), 0o555);

		// Act
		const data = await open().folder('/p');
		await chmod(join(dir, 'folders'), 0o755);

		// Assert
		expect(data.decisions).toEqual({});
		expect(errors.map((error) => (error as NodeJS.ErrnoException).path)).toContain(logFile('/p'));
	});

	it('should report a group it could neither sync nor take back', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'saved', record('hot'));
		const handle = await fileHandle();
		vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('EIO: i/o error, fsync'));
		vi.spyOn(handle, 'truncate').mockRejectedValueOnce(new Error('EIO: i/o error, ftruncate'));

		// Act
		const lost = store.setDecision('/p', 'lost', record('hot'));

		// Assert
		await expect(lost).rejects.toThrow(/fsync/);
		expect(errors.map(String)).toContain('Error: EIO: i/o error, ftruncate');
	});

	it('should set a log aside with the unreadable snapshot it belongs to', async () => {
		// Arrange
		const crashed = open();
		await crashed.setDecision('/p', 'x', record('hot'));
		await writeFile(join(dir, 'folders', `${hash('/p')}.json`), 'garbage');

		// Act
		const data = await open().folder('/p');

		// Assert
		expect(data.decisions).toEqual({});
		expect((await readdir(join(dir, 'folders'))).toSorted()).toEqual([
			expect.stringMatching(/\.corrupt-.*\.json$/),
			expect.stringMatching(/\.corrupt-.*\.ndjson$/)
		]);
	});
});

// Helpers

function open(at = dir, writeDelayMs = 5): Store {
	const store = new Store(at, (error) => errors.push(error), writeDelayMs);
	stores.push(store);
	return store;
}

function record(decision: DecisionRecord['decision']): DecisionRecord {
	return { decision, at: 1, ms: 1, meta: {} };
}

const hash = (path: string) => createHash('sha1').update(path).digest('hex');

const logFile = (path: string, root = dir) => join(root, 'folders', `${hash(path)}.ndjson`);

async function snapshot(path: string): Promise<unknown> {
	return JSON.parse(await readFile(join(dir, 'folders', `${hash(path)}.json`), 'utf8'));
}

function decisionsOf(data: FolderData): Record<string, Decision> {
	return Object.fromEntries(
		Object.entries(data.decisions).map(([id, { decision }]) => [id, decision])
	);
}

/** Decisions after `changes`, made one after another on a plain object. */
function model(changes: Change[]): Decisions {
	const decisions: Decisions = {};
	for (const change of changes) {
		if (change.op === 'decide') {
			if (change.record) decisions[change.id] = change.record;
			else delete decisions[change.id];
		} else if (change.op === 'rekey') {
			for (const { id, newId } of change.moves) {
				const moved = decisions[id];
				if (!moved) continue;
				delete decisions[id];
				decisions[newId] = moved;
			}
		}
	}
	return decisions;
}

function counts(decisions: Decisions): Record<Decision, number> {
	const all = Object.values(decisions).map((entry) => entry.decision);
	return {
		hot: all.filter((kind) => kind === 'hot').length,
		not: all.filter((kind) => kind === 'not').length,
		super: all.filter((kind) => kind === 'super').length
	};
}

const id = () => fc.constantFrom('dsc_1', 'dsc_2', 'dsc_3');

function decide(): fc.Arbitrary<Extract<Change, { op: 'decide' }>> {
	return fc.record({
		op: fc.constant('decide' as const),
		id: id(),
		record: fc.option(
			fc.record({
				decision: fc.constantFrom<Decision>('hot', 'not', 'super'),
				at: fc.nat(),
				ms: fc.nat(),
				meta: fc.constant({})
			}),
			{ nil: null }
		)
	});
}

type Step = Extract<Change, { op: 'decide' | 'rekey' }> | 'crash' | 'quit';

function step(): fc.Arbitrary<Step> {
	return fc.oneof(
		{ weight: 4, arbitrary: decide() },
		{
			weight: 2,
			arbitrary: fc.record({
				op: fc.constant('rekey' as const),
				moves: fc.array(fc.record({ id: id(), newId: id() }), { minLength: 1 })
			})
		},
		{ weight: 1, arbitrary: fc.constantFrom('crash' as const, 'quit' as const) }
	);
}

/** What every open file's handle inherits, to stand in for the disk's sync. */
async function fileHandle(): Promise<FileHandle> {
	const handle = await openFile(join(dir, 'probe'), 'w');
	await handle.close();
	return Object.getPrototypeOf(handle) as FileHandle;
}

/** Makes the folders folder and the files in it read-only, as a full or locked disk would be. */
async function writable(yes: boolean): Promise<void> {
	const folders = join(dir, 'folders');
	if (yes) await chmod(folders, 0o755);
	for (const file of await readdir(folders)) await chmod(join(folders, file), yes ? 0o644 : 0o444);
	if (!yes) await chmod(folders, 0o555);
}
