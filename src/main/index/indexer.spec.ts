import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { MessagePortMain } from 'electron';
import { afterAll, afterEach, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DecisionRecord, ItemChanges } from '../../shared/types.ts';
import { FakeFilesPort } from '../../../test/files-port.ts';
import { writeFixture } from '../../../test/fixtures/generate.ts';
import { LocalIndexProcess } from '../../../test/index-process.ts';
import { ManualWatch } from '../../../test/manual-watch.ts';
import { answerer, Indexer, type IndexReply, type IndexWatch, type StoreCall } from './indexer.ts';

let dir: string;
let card: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-indexer-'));
	card = join(dir, 'card');
	await writeFixture(card, {
		files: [
			{ name: 'DCIM/100MSDCF/DSC00001.JPG', kind: 'text' },
			{ name: 'DCIM/101MSDCF/DSC00002.JPG', kind: 'text' }
		]
	});
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe('Indexer.list', () => {
	it('should hand on each part of the folder the process lists', async () => {
		// Arrange
		const indexer = track(new Indexer(() => new LocalIndexProcess()));
		indexer.start();

		// Act
		const parts = await ids(indexer.list(card, recorder()));

		// Assert
		expect(parts).toEqual([['dcim/100msdcf/dsc00001'], ['dcim/101msdcf/dsc00002']]);
	});

	it('should list a held folder past its first part only once resumed', async () => {
		// Arrange
		const indexer = track(new Indexer(() => new LocalIndexProcess()));
		const parts = indexer.list(card, recorder(), true);
		const first = await parts.next();

		// Act
		const second = parts.next();
		const before = await Promise.race([second.then(() => 'listed'), sleep(200).then(() => 'held')]);
		indexer.resume();

		// Assert
		const next = await second;
		assert(!first.done && !next.done);
		expect(first.value.map((item) => item.id)).toEqual(['dcim/100msdcf/dsc00001']);
		expect(before).toBe('held');
		expect(next.value.map((item) => item.id)).toEqual(['dcim/101msdcf/dsc00002']);
	});

	it('should fail with the code the process gave', async () => {
		// Arrange
		const indexer = new Indexer(() => new LocalIndexProcess());

		// Act
		const listing = ids(indexer.list(join(dir, 'missing'), recorder()));

		// Assert
		await expect(listing).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('should give each listing only the replies to its own request', async () => {
		// Arrange
		const child = new LocalIndexProcess({ answers: false });
		const indexer = new Indexer(() => child);
		const earlier = ids(indexer.list(card, recorder()));
		const later = ids(indexer.list(join(dir, 'other'), recorder()));
		const [first, second] = child.lists;
		assert(first && second);

		// Act
		child.emit('message', { id: second.id, items: [{ id: 'other', name: 'OTHER' }] });
		child.emit('message', { id: first.id, done: true });
		child.emit('message', { id: second.id, done: true });

		// Assert
		expect(await earlier).toEqual([]);
		expect(await later).toEqual([['other']]);
	});

	it('should fail a listing the process died during, and start a new process for the next', async () => {
		// Arrange
		const dying = new LocalIndexProcess({ answers: false });
		const processes = [dying];
		const indexer = track(new Indexer(() => processes.shift() ?? new LocalIndexProcess()));
		const stuck = indexer.list(card, recorder()).next();

		// Act
		dying.die();

		// Assert
		await expect(stuck).rejects.toThrow('The folder listing stopped');
		expect(await ids(indexer.list(card, recorder()))).toHaveLength(2);
	});
});

describe('Indexer watching', () => {
	it('should pass on the watcher starting, changes and failures for the folder it listed last', async () => {
		// Arrange
		const child = new LocalIndexProcess({ answers: false });
		const indexer = new Indexer(() => child);
		const watch = recorder();
		void ids(indexer.list(card, recorder()));
		void ids(indexer.list(card, watch));
		const [first, second] = child.lists;
		assert(first && second);
		const changes = { added: [], removed: ['dsc00001'], changed: [] };

		// Act
		child.emit('message', { id: second.id, watching: true });
		child.emit('message', { id: first.id, changes });
		child.emit('message', { id: second.id, changes });
		child.emit('message', { id: second.id, failed: 'too many files open' });

		// Assert
		expect(watch.changes).toEqual([changes]);
		expect(watch.errors).toEqual(['too many files open']);
		expect(watch.starts).toBe(1);
	});

	it('should say the watch is lost when the process dies', async () => {
		// Arrange
		const child = new LocalIndexProcess({ answers: false });
		const indexer = new Indexer(() => child);
		const watch = recorder();
		const listing = ids(indexer.list(card, watch));

		// Act
		child.die();

		// Assert
		await expect(listing).rejects.toThrow('The folder listing stopped');
		expect(watch.errors).toEqual(['The folder index stopped']);
	});

	it('should pass on nothing once stopped', () => {
		// Arrange
		const child = new LocalIndexProcess({ answers: false });
		const indexer = new Indexer(() => child);
		const watch = recorder();
		void ids(indexer.list(card, watch));
		const [request] = child.lists;
		assert(request);

		// Act
		indexer.stop();
		child.emit('message', { id: request.id, changes: { added: [], removed: ['x'], changed: [] } });

		// Assert
		expect(watch.changes).toEqual([]);
		expect(child.requests.at(-1)).toMatchObject({ stop: true });
	});
});

describe('Indexer.check', () => {
	it('should resolve once the changes it found reached the watch', async () => {
		// Arrange
		const folder = await copyOfCard('check');
		const indexer = track(new Indexer(() => new LocalIndexProcess()));
		const watch = recorder();
		await ids(indexer.list(folder, watch));
		await writeFixture(folder, { files: [{ name: 'DCIM/100MSDCF/DSC00003.JPG', kind: 'text' }] });

		// Act
		await indexer.check(['DCIM/100MSDCF/DSC00003.JPG', 'DCIM/100MSDCF/DSC00001.JPG']);

		// Assert
		expect(watch.changes.flatMap((change) => change.added.map((item) => item.id))).toContain(
			'dcim/100msdcf/dsc00003'
		);
	});

	it('should do nothing with no folder watched', async () => {
		// Arrange
		const indexer = new Indexer(() => new LocalIndexProcess());

		// Act
		const checked = indexer.check(['DSC00001.JPG']);

		// Assert
		await expect(checked).resolves.toBeUndefined();
	});
});

describe('answerer', () => {
	it('should stop listing a folder once a newer one is asked for', async () => {
		// Arrange
		const replies: IndexReply[] = [];
		const answer = answerer((reply) => replies.push(reply), {
			startWatch: new ManualWatch().start
		});

		// Act
		await Promise.all([answer({ id: 1, root: card }), answer({ id: 2, root: card })]);

		// Assert
		await answer({ id: 3, stop: true });
		expect(
			replies.filter((reply) => 'items' in reply || 'done' in reply).map((reply) => reply.id)
		).toEqual([2, 2, 2]);
	});

	it('should answer a check with nothing watched', async () => {
		// Arrange
		const replies: IndexReply[] = [];
		const answer = answerer((reply) => replies.push(reply), {
			startWatch: new ManualWatch().start
		});

		// Act
		await answer({ id: 1, check: ['DSC00001.JPG'] });

		// Assert
		expect(replies).toEqual([{ id: 1, done: true }]);
	});

	it('should report its watcher failing for the folder it listed', async () => {
		// Arrange
		const replies: IndexReply[] = [];
		const fsEvents = new ManualWatch();
		const answer = answerer((reply) => replies.push(reply), { startWatch: fsEvents.start });
		await answer({ id: 1, root: card });

		// Act
		fsEvents.fail(new Error('too many files open'));

		// Assert
		await answer({ id: 2, stop: true });
		expect(replies.at(-1)).toEqual({ id: 1, failed: 'too many files open' });
	});
});

describe('Indexer serving files', () => {
	it('should serve the folder it lists on a port it was given', async () => {
		// Arrange
		const indexer = track(new Indexer(() => new LocalIndexProcess()));
		await ids(indexer.list(card, recorder()));
		const port = new FakeFilesPort();
		const photo = join(card, 'DCIM', '100MSDCF', 'DSC00001.JPG');

		// Act
		indexer.connect(port as unknown as MessagePortMain);
		port.ask({ id: 1, photo });

		// Assert
		expect(await port.reply()).toEqual({ id: 1, bytes: await readFile(photo) });
	});

	it('should replace a process that dies, tell it what to serve, and say so', () => {
		// Arrange
		vi.useFakeTimers({ toFake: ['performance'] });
		const { spawn, spawned } = spawner();
		let restarts = 0;
		const indexer = track(
			new Indexer(spawn, {
				cacheDir: '/cache',
				restarted: () => restarts++
			})
		);
		// A listing under way fails with the process; only where its root is matters here.
		void indexer
			.list(card, recorder())
			.next()
			.catch(() => undefined);
		vi.advanceTimersByTime(1000);

		// Act
		spawned[0]?.die();

		// Assert
		expect(spawned).toHaveLength(2);
		expect(restarts).toBe(1);
		expect(spawned[1]?.requests[0]).toMatchObject({ serve: { root: card, cacheDir: '/cache' } });
	});

	it('should leave a process that died starting up to the next folder, and say so then', async () => {
		// Arrange
		const { spawn, spawned } = spawner();
		let restarts = 0;
		const indexer = track(
			new Indexer(spawn, {
				restarted: () => restarts++
			})
		);
		indexer.start();

		// Act
		spawned[0]?.die();
		const before = { spawned: spawned.length, restarts };
		await ids(indexer.list(card, recorder()));

		// Assert
		expect(before).toEqual({ spawned: 1, restarts: 0 });
		expect({ spawned: spawned.length, restarts }).toEqual({ spawned: 2, restarts: 1 });
	});

	it('should not replace a process once stopped, as the app quits', () => {
		// Arrange
		vi.useFakeTimers({ toFake: ['performance'] });
		const { spawn, spawned } = spawner();
		const indexer = new Indexer(spawn);
		indexer.start();
		vi.advanceTimersByTime(1000);

		// Act
		indexer.stop();
		spawned[0]?.die();

		// Assert
		expect(spawned).toHaveLength(1);
	});

	it('should start a process to connect a port to when none runs', () => {
		// Arrange
		const child = new LocalIndexProcess({ answers: false });
		const indexer = track(new Indexer(() => child));
		const port = new FakeFilesPort();

		// Act
		indexer.connect(port as unknown as MessagePortMain);

		// Assert
		expect(child.requests.map((request) => Object.keys(request).at(-1))).toEqual(['serve', 'port']);
	});
});

describe('Indexer.store', () => {
	const hot: DecisionRecord = { decision: 'hot', at: 1, ms: 1, meta: {} };

	it('should keep decisions in the index process and answer what main asks of them', async () => {
		// Arrange
		const { spawn, spawned } = spawner();
		const indexer = track(new Indexer(spawn, { store: { dir: await dataDir(), writeDelayMs: 5 } }));

		// Act
		await indexer.store.setDecision('/p', 'dsc_1', hot);
		const view = await indexer.store.view('/p');

		// Assert
		expect(view.decisions.ids).toEqual(['dsc_1']);
		expect(spawned[0]?.requests.map((request) => Object.keys(request)[1])).toEqual([
			'serve',
			'store',
			'call',
			'call'
		]);
	});

	it('should ask the process that replaces a dead one whatever the dead one never answered', async () => {
		// Arrange
		vi.useFakeTimers({ toFake: ['performance'] });
		const silent = new LocalIndexProcess({ answers: false });
		const processes = [silent];
		const indexer = track(
			new Indexer(() => processes.shift() ?? new LocalIndexProcess(), {
				store: { dir: await dataDir(), writeDelayMs: 5 }
			})
		);
		const saved = indexer.store.setDecision('/p', 'dsc_1', hot);
		vi.advanceTimersByTime(1000);

		// Act
		silent.die();
		await saved;

		// Assert
		expect((await indexer.store.view('/p')).decisions.ids).toEqual(['dsc_1']);
	});

	it('should fail what a process that died starting up never answered', async () => {
		// Arrange
		const silent = new LocalIndexProcess({ answers: false });
		const indexer = track(new Indexer(() => silent, { store: { dir: await dataDir() } }));
		const saved = indexer.store.setDecision('/p', 'dsc_1', hot);

		// Act
		silent.die();

		// Assert
		await expect(saved).rejects.toThrow('The folder index stopped');
	});

	it("should fail a change the store couldn't write, with its code, and report the file", async () => {
		// Arrange: the store's folder is a file, so nothing under it can be written.
		const file = join(await dataDir(), 'file');
		await writeFile(file, '');
		const reported: string[] = [];
		const indexer = track(
			new Indexer(() => new LocalIndexProcess(), {
				store: { dir: file, writeDelayMs: 5 },
				storeError: (_error, at) => reported.push(at)
			})
		);

		// Act
		const saved = indexer.store.setDecision('/p', 'dsc_1', hot);

		// Assert
		await expect(saved).rejects.toMatchObject({ code: 'ENOTDIR' });
		expect(reported.length).toBeGreaterThan(0);
		expect(reported.every((at) => at.startsWith(file))).toBe(true);
	});

	it('should refuse calls with no store, and anything that is not a store call', async () => {
		// Arrange
		const replies: IndexReply[] = [];
		const answer = answerer((reply) => replies.push(reply));

		// Act
		await answer({ id: 1, call: 'settings', args: [] });
		await answer({ id: 2, store: { dir: await dataDir() } });
		await answer({ id: 3, call: 'folder' as StoreCall, args: ['/p'] });

		// Assert
		expect(replies).toEqual([
			{ id: 1, error: { message: 'No store to call' } },
			{ id: 3, error: { message: 'No store to call' } }
		]);
	});
});

// Helpers

/** A folder for a store of its own, removed with the rest. */
const dataDir = () => mkdtemp(join(dir, 'data-'));

/** Spawns index processes run in this one, keeping each, in order. */
function spawner() {
	const spawned: LocalIndexProcess[] = [];
	const spawn = () => {
		const child = new LocalIndexProcess();
		spawned.push(child);
		return child;
	};
	return { spawn, spawned };
}

const indexers: Indexer[] = [];

/** Stops the indexer's watcher after the test. */
function track(indexer: Indexer): Indexer {
	indexers.push(indexer);
	return indexer;
}

afterEach(() => {
	for (const indexer of indexers.splice(0)) indexer.stop();
	vi.useRealTimers();
});

function recorder(): IndexWatch & {
	started: () => void;
	starts: number;
	changes: ItemChanges[];
	errors: string[];
} {
	const changes: ItemChanges[] = [];
	const errors: string[] = [];
	return {
		starts: 0,
		started() {
			this.starts++;
		},
		changes,
		errors,
		changed: (change) => changes.push(change),
		failed: (error) => errors.push(error.message)
	};
}

async function copyOfCard(name: string): Promise<string> {
	const copy = join(dir, name);
	await cp(card, copy, { recursive: true });
	return copy;
}

async function ids(parts: AsyncIterable<{ id: string }[]>): Promise<string[][]> {
	const all: string[][] = [];
	for await (const part of parts) all.push(part.map((item) => item.id));
	return all;
}
