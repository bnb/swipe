import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFixture } from '../../../test/fixtures/generate.ts';
import {
	answerer,
	Indexer,
	type IndexProcess,
	type ListReply,
	type ListRequest
} from './indexer.ts';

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
		const indexer = new Indexer(() => new FakeProcess());
		indexer.start();

		// Act
		const parts = await ids(indexer.list(card));

		// Assert
		expect(parts).toEqual([['dcim/100msdcf/dsc00001'], ['dcim/101msdcf/dsc00002']]);
	});

	it('should fail with the code the process gave', async () => {
		// Arrange
		const indexer = new Indexer(() => new FakeProcess());

		// Act
		const listing = ids(indexer.list(join(dir, 'missing')));

		// Assert
		await expect(listing).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('should give each listing only the replies to its own request', async () => {
		// Arrange
		const child = new FakeProcess({ answers: false });
		const indexer = new Indexer(() => child);
		const earlier = ids(indexer.list(card));
		const later = ids(indexer.list(join(dir, 'other')));
		const [first, second] = child.requests;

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
		const dying = new FakeProcess({ answers: false });
		const processes = [dying];
		const indexer = new Indexer(() => processes.shift() ?? new FakeProcess());
		const stuck = indexer.list(card).next();

		// Act
		dying.die();

		// Assert
		await expect(stuck).rejects.toThrow('The folder listing stopped');
		expect(await ids(indexer.list(card))).toHaveLength(2);
	});
});

describe('answerer', () => {
	it('should stop listing a folder once a newer one is asked for', async () => {
		// Arrange
		const replies: ListReply[] = [];
		const answer = answerer((reply) => replies.push(reply));

		// Act
		await Promise.all([answer({ id: 1, root: card }), answer({ id: 2, root: card })]);

		// Assert
		expect(replies.map((reply) => reply.id)).toEqual([2, 2, 2]);
	});
});

// Helpers

/** Runs the process side in this one. One that doesn't answer hangs until it dies. */
class FakeProcess extends EventEmitter implements IndexProcess {
	readonly #answer = answerer((reply) => this.emit('message', reply));
	readonly #answers: boolean;

	constructor({ answers = true } = {}) {
		super();
		this.#answers = answers;
	}

	readonly requests: ListRequest[] = [];

	postMessage(request: ListRequest): void {
		this.requests.push(request);
		if (this.#answers) void this.#answer(request);
	}

	die(): void {
		this.emit('exit', 1);
	}
}

async function ids(parts: AsyncIterable<{ id: string }[]>): Promise<string[][]> {
	const all: string[][] = [];
	for await (const part of parts) all.push(part.map((item) => item.id));
	return all;
}
