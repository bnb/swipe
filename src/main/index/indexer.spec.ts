import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, assert, beforeAll, describe, expect, it } from 'vitest';
import type { ItemChanges } from '../../shared/types.ts';
import { writeFixture } from '../../../test/fixtures/generate.ts';
import { LocalIndexProcess } from '../../../test/index-process.ts';
import { ManualWatch } from '../../../test/manual-watch.ts';
import { answerer, Indexer, type IndexReply, type IndexWatch } from './indexer.ts';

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
		const [first, second] = child.requests;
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
		const [first, second] = child.requests;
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
		const [request] = child.requests;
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

// Helpers

const indexers: Indexer[] = [];

/** Stops the indexer's watcher after the test. */
function track(indexer: Indexer): Indexer {
	indexers.push(indexer);
	return indexer;
}

afterEach(() => {
	for (const indexer of indexers.splice(0)) indexer.stop();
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
