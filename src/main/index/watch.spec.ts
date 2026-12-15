import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pairer } from '../../shared/pairing.ts';
import type { ItemChanges } from '../../shared/types.ts';
import { ManualWatch } from '../../../test/manual-watch.ts';
import { listFiles } from './list.ts';
import { FolderWatch, gatherMs, settleMs } from './watch.ts';

let base: string;
let root: string;
let watch: FolderWatch | undefined;
/** What the watcher hears: each test reports the changes it makes, as FSEvents would. */
let fsEvents: ManualWatch;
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
	fsEvents = new ManualWatch();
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
		// FSEvents reports a new file once for its creation and again for its write.
		fsEvents.report('DCIM/B.JPG', 'DCIM/B.JPG');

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
		fsEvents.report('DCIM/A.NEF', 'DCIM/B.JPG');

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
		// The AppleDouble file a Mac leaves beside a photo on a card: listed, then skipped.
		await writeFile(join(base, 'away', '._C.JPG'), '');
		await watching();

		// Act
		await rename(join(base, 'away'), join(root, 'more'));
		fsEvents.report('more');
		await vi.waitFor(() => expect(added()).toEqual(['more/c']), { timeout: 5000 });
		await rename(join(root, 'more'), join(base, 'gone'));
		fsEvents.report('more');

		// Assert
		await vi.waitFor(() => expect(removed()).toEqual(['more/c']), { timeout: 5000 });
	});

	it('should wait for a file being written to stop growing', async () => {
		// Arrange: the copy writes more each time the watcher waits between its two size checks.
		const file = join(root, 'DCIM', 'B.JPG');
		const copy = { writing: true, waits: 0 };
		const thirdWait = Promise.withResolvers<void>();
		const settle = async () => {
			if (++copy.waits === 3) thirdWait.resolve();
			if (copy.writing) await appendFile(file, 'more');
		};
		watch = new FolderWatch(root, await listed(), record, fail, {
			startWatch: fsEvents.start,
			settle
		});
		watch.start();

		// Act
		await writeFile(file, 'b');
		fsEvents.report('DCIM/B.JPG');
		await thirdWait.promise;
		const whileWriting = added();
		copy.writing = false;

		// Assert
		expect(whileWriting).toEqual([]);
		await vi.waitFor(() => expect(added()).toEqual(['dcim/b']), { timeout: 5000 });
	});

	it('should not take in a file deleted while it settles', async () => {
		// Arrange
		await watching();
		const file = join(root, 'DCIM', 'B.JPG');

		// Act: the watcher looks after gatherMs, then waits settleMs; the file goes in between.
		await writeFile(file, 'b');
		fsEvents.report('DCIM/B.JPG');
		await sleep(gatherMs + settleMs / 2);
		await rm(file);
		// A check queues behind the look under way, so it settles once that look is done.
		await watch?.check([]);

		// Assert
		expect(added()).toEqual([]);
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
		fsEvents.report(
			'.hidden',
			'Old.photoslibrary',
			'.hidden/H.JPG',
			'Old.photoslibrary/L.JPG',
			'.D.JPG',
			'Z.JPG'
		);

		// Assert
		await vi.waitFor(() => expect(added()).toEqual(['z']), { timeout: 5000 });
		await sleep(settleMs * 2);
		expect(added()).toEqual(['z']);
	});

	it('should hold what changes before it starts, and pass it on once started', async () => {
		// Arrange
		watch = new FolderWatch(root, await listed(), record, fail, { startWatch: fsEvents.start });
		await writeFile(join(root, 'B.JPG'), 'b');
		fsEvents.report('B.JPG');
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
		watch = new FolderWatch(root, await listed(), record, fail, { startWatch: fsEvents.start });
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
		fsEvents.report('DCIM/A.JPG', 'DCIM/A.NEF', 'DCIM');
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

/** Starts watching what's listed in the folder now. */
async function watching(): Promise<void> {
	watch = new FolderWatch(root, await listed(), record, fail, { startWatch: fsEvents.start });
	watch.start();
}

function fail(error: Error): never {
	throw error;
}

const added = () => posts.flatMap((change) => change.added.map((item) => item.id));
const removed = () => posts.flatMap((change) => change.removed);
