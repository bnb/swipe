import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultMoveFolders } from '../shared/move-plan.ts';
import { defaultPrefetch } from '../shared/prefetch.ts';
import type { DecisionRecord } from '../shared/types.ts';
import { Store } from './store.ts';

let dir: string;
let errors: unknown[];

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-store-'));
	errors = [];
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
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
		expect(a.decisions.dsc_1.decision).toBe('super');
		expect(b.decisions.dsc_1.decision).toBe('not');
	});

	it('should forget a decision set to null', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/photos/a', 'dsc_1', record('hot'));

		// Act
		const data = await store.setDecision('/photos/a', 'dsc_1', null);

		// Assert
		expect(data.decisions).toEqual({});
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

	it('should apply decisions in call order when an earlier one resolves later', async () => {
		// Arrange: a decision still waiting on its photo's metadata, then the undo that reverts it.
		const store = open();
		const slow = Promise.withResolvers<DecisionRecord>();
		const decided = store.setDecision('/p', 'dsc_1', slow.promise);
		const undone = store.setDecision('/p', 'dsc_1', null);

		// Act
		slow.resolve(record('hot'));
		await Promise.all([decided, undone]);

		// Assert
		expect((await store.folder('/p')).decisions).toEqual({});
	});

	it('should say when a decision reached the disk, and when it could not', async () => {
		// Arrange: one store can write; the other's folders folder is taken by a file.
		const good = open();
		await writeFile(join(dir, 'blocked'), '');
		const blocked = new Store(join(dir, 'blocked'), (error) => errors.push(error), 5);

		// Act
		await good.setDecision('/p', 'dsc_1', record('hot'));
		await blocked.setDecision('/p', 'dsc_1', record('hot'));

		// Assert
		await expect(good.saved('/p')).resolves.toBeUndefined();
		expect((await open().folder('/p')).decisions).toHaveProperty('dsc_1');
		await expect(blocked.saved('/p')).rejects.toThrow(/ENOTDIR|EEXIST/);
		expect(errors).not.toHaveLength(0);
	});

	it('should keep applying decisions after one fails', async () => {
		// Arrange
		const store = open();
		const failed = store.setDecision('/p', 'dsc_1', Promise.reject(new Error('unreadable')));

		// Act
		const data = await store.setDecision('/p', 'dsc_2', record('not'));

		// Assert
		await expect(failed).rejects.toThrow('unreadable');
		expect(Object.keys(data.decisions)).toEqual(['dsc_2']);
	});

	it('should save a decision still waiting on metadata when flushed', async () => {
		// Arrange
		const store = open();
		const slow = Promise.withResolvers<DecisionRecord>();
		void store.setDecision('/p', 'dsc_1', slow.promise);

		// Act
		const flushed = store.flush();
		slow.resolve(record('super'));
		await flushed;

		// Assert
		const [data] = await open().allFolders();
		expect(data.decisions.dsc_1.decision).toBe('super');
	});
});

describe('Store.folder', () => {
	it('should set an unreadable decisions file aside and start the folder fresh', async () => {
		// Arrange
		const first = open();
		await first.setDecision('/photos/a', 'x', record('hot'));
		await first.flush();
		const [file] = await readdir(join(dir, 'folders'));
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
		await first.flush();
		const folders = join(dir, 'folders');
		const [file] = await readdir(folders);
		await writeFile(join(folders, file), 'garbage');
		await chmod(folders, 0o555);

		// Act
		const data = await open().folder('/photos/a');
		await chmod(folders, 0o755);

		// Assert
		expect(data.decisions).toEqual({});
		expect(errors).toHaveLength(2);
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
		const data = await store.rekey('/p', [
			{ id: 'dsc_1', newId: 'hot/dsc_1' },
			{ id: 'gone', newId: 'hot/gone' }
		]);

		// Assert
		expect(Object.keys(data.decisions)).toEqual(['hot/dsc_1']);
		expect(data.exported).toEqual({});
	});

	it('should carry decisions and export state over to moved ids', async () => {
		// Arrange
		const store = open();
		await store.setDecision('/p', 'dsc_1', record('super'));
		await store.updateFolder('/p', (data) => {
			data.exported.dsc_1 = 5;
		});

		// Act
		const data = await store.rekey('/p', [{ id: 'dsc_1', newId: 'super/dsc_1' }]);

		// Assert
		expect(Object.keys(data.decisions)).toEqual(['super/dsc_1']);
		expect(data.exported).toEqual({ 'super/dsc_1': 5 });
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
		await store.flush();
		const [file] = await readdir(join(dir, 'folders'));
		await copyFile(join(dir, 'folders', file), join(dir, 'folders', `${file}.3821974`));

		// Act
		const folders = await open().allFolders();

		// Assert
		expect(folders.map((folder) => folder.path)).toEqual(['/photos/a']);
	});

	it('should return nothing before anything was saved', async () => {
		// Act
		const folders = await open().allFolders();

		// Assert
		expect(folders).toEqual([]);
	});
});

describe('Store writes', () => {
	it('should keep culling in memory and report when its files are unusable', async () => {
		// Arrange: a file where the folders directory should be breaks every folder read and write.
		await writeFile(join(dir, 'folders'), 'in the way');
		const store = open();

		// Act
		const data = await store.setDecision('/p', 'x', record('hot'));
		await store.flush();

		// Assert
		expect(data.decisions.x.decision).toBe('hot');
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

// Helpers

function open(): Store {
	return new Store(dir, (error) => errors.push(error), 5);
}

function record(decision: DecisionRecord['decision']): DecisionRecord {
	return { decision, at: 1, ms: 1, meta: {} };
}
