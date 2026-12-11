import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pairer } from '../../shared/pairing.ts';
import type { ItemChanges } from '../../shared/types.ts';
import { listFiles } from './list.ts';
import { FolderWatch, settleMs } from './watch.ts';

let base: string;
let root: string;
let watch: FolderWatch | undefined;
let posts: ItemChanges[];
/** When the watcher first heard of each post's change, if it did. */
let heard: (number | undefined)[];

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'swipe-watch-'));
	root = join(base, 'shoot');
	await mkdir(join(root, 'DCIM'), { recursive: true });
	await writeFile(join(root, 'DCIM', 'A.JPG'), 'a');
	await writeFile(join(root, 'DCIM', 'A.NEF'), 'a');
	posts = [];
	heard = [];
});

afterEach(async () => {
	watch?.close();
	watch = undefined;
	await rm(base, { recursive: true, force: true });
});

describe('FolderWatch', () => {
	it('should pass on a photo added to the folder, with when it was heard of', async () => {
		// Arrange
		await watching();

		// Act
		const wrote = Date.now();
		await writeFile(join(root, 'DCIM', 'B.JPG'), 'b');

		// Assert
		await vi.waitFor(() => expect(added()).toEqual(['dcim/b']), { timeout: 5000 });
		expect(heard[0]).toBeGreaterThanOrEqual(wrote);
	});

	it('should pass on a photo whose file went as changed, and one whose last file went as gone', async () => {
		// Arrange
		await writeFile(join(root, 'DCIM', 'B.JPG'), 'b');
		await watching();

		// Act
		await rm(join(root, 'DCIM', 'A.NEF'));
		await rm(join(root, 'DCIM', 'B.JPG'));

		// Assert
		await vi.waitFor(
			() => {
				expect(removed()).toEqual(['dcim/b']);
				expect(posts.flatMap((change) => change.changed)).toEqual([
					{ id: 'dcim/a', name: 'A', jpeg: 'DCIM/A.JPG' }
				]);
			},
			{ timeout: 5000 }
		);
	});

	it('should take in a folder moved in whole, and let it go when it is moved out', async () => {
		// Arrange
		await mkdir(join(base, 'away'));
		await writeFile(join(base, 'away', 'C.JPG'), 'c');
		await watching();

		// Act
		await rename(join(base, 'away'), join(root, 'more'));
		await vi.waitFor(() => expect(added()).toEqual(['more/c']), { timeout: 5000 });
		await rename(join(root, 'more'), join(base, 'gone'));

		// Assert
		await vi.waitFor(() => expect(removed()).toEqual(['more/c']), { timeout: 5000 });
	});

	it('should wait for a file being written to stop growing', async () => {
		// Arrange
		await watching();
		const file = join(root, 'DCIM', 'B.JPG');
		const copy = { writing: true };

		// Act
		await writeFile(file, 'b');
		const writer = (async () => {
			while (copy.writing) {
				await appendFile(file, 'more');
				await sleep(settleMs / 5);
			}
		})();
		await sleep(settleMs * 4);
		const whileWriting = added();
		copy.writing = false;
		await writer;

		// Assert
		expect(whileWriting).toEqual([]);
		await vi.waitFor(() => expect(added()).toEqual(['dcim/b']), { timeout: 5000 });
	});

	it('should not leave behind a photo deleted while it settled', async () => {
		// Arrange
		await watching();
		const file = join(root, 'DCIM', 'B.JPG');

		// Act: the photo comes and goes faster than it can settle, then stays gone.
		for (let round = 0; round < 6; round++) {
			await writeFile(file, 'b');
			await sleep(settleMs / 2);
			await rm(file);
			await sleep(settleMs / 2);
		}
		await sleep(settleMs * 4);

		// Assert
		const seen = (ids: string[]) => ids.filter((id) => id === 'dcim/b').length;
		expect(seen(added())).toBe(seen(removed()));
	});

	it('should skip hidden files and app libraries, as the listing does', async () => {
		// Arrange
		await watching();
		await mkdir(join(root, '.hidden'));
		await mkdir(join(root, 'Old.photoslibrary'));

		// Act
		await writeFile(join(root, '.hidden', 'H.JPG'), 'h');
		await writeFile(join(root, 'Old.photoslibrary', 'L.JPG'), 'l');
		await writeFile(join(root, '.D.JPG'), 'd');
		await writeFile(join(root, 'Z.JPG'), 'z');

		// Assert
		await vi.waitFor(() => expect(added()).toEqual(['z']), { timeout: 5000 });
		await sleep(settleMs * 2);
		expect(added()).toEqual(['z']);
	});

	it('should hold what changes before it starts, and pass it on once started', async () => {
		// Arrange
		watch = new FolderWatch(root, await listed(), record, fail);
		// Written a few times over: FSEvents starts listening a moment after `fs.watch` returns.
		for (let write = 0; write < 5; write++) {
			await appendFile(join(root, 'B.JPG'), 'b');
			await sleep(settleMs / 2);
		}
		await sleep(settleMs * 2);
		const beforeStart = added();

		// Act
		watch.start();

		// Assert
		expect(beforeStart).toEqual([]);
		await vi.waitFor(() => expect(added()).toEqual(['b']), { timeout: 5000 });
	});

	it('should look at paths it is asked to check at once', async () => {
		// Arrange
		watch = new FolderWatch(root, await listed(), record, fail);
		await rename(join(root, 'DCIM', 'A.JPG'), join(root, 'A.JPG'));

		// Act
		await watch.check(['DCIM/A.JPG', 'A.JPG', 'DCIM/A.xmp']);

		// Assert
		expect(heard).toEqual([undefined]);
		expect(posts).toEqual([
			{
				added: [{ id: 'a', name: 'A', jpeg: 'A.JPG' }],
				removed: [],
				changed: [{ id: 'dcim/a', name: 'A', raw: 'DCIM/A.NEF' }]
			}
		]);
	});

	it('should stay quiet when the folder itself is deleted', async () => {
		// Arrange
		await watching();

		// Act
		await rm(root, { recursive: true });
		await watch?.check(['DCIM/A.JPG', 'DCIM/A.NEF']);

		// Assert
		expect(posts).toEqual([]);
	});
});

// Helpers

function record(changes: ItemChanges, heardAt?: number): void {
	posts.push(changes);
	heard.push(heardAt);
}

async function listed(): Promise<Pairer> {
	const pairer = new Pairer();
	pairer.add(await listFiles(root));
	pairer.changes();
	return pairer;
}

/**
 * Starts watching, and returns once a first photo proves FSEvents is listening: its stream starts
 * a moment after `fs.watch` returns.
 */
async function watching(): Promise<void> {
	watch = new FolderWatch(root, await listed(), record, fail);
	watch.start();
	for (let tries = 0; added().length === 0 && tries < 20; tries++) {
		await appendFile(join(root, 'READY.JPG'), 'r');
		await sleep(settleMs * 2);
	}
	expect(added()).toEqual(['ready']);
	posts.length = 0;
	heard.length = 0;
}

function fail(error: Error): never {
	throw error;
}

const added = () => posts.flatMap((change) => change.added.map((item) => item.id));
const removed = () => posts.flatMap((change) => change.removed);
