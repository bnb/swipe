import { appendFile, chmod, link, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromColumns } from '../shared/decision-columns.ts';
import { moveErrors } from '../shared/move-errors.ts';
import { defaultMoveFolders } from '../shared/move-plan.ts';
import type { FolderChanges, FolderItems, Item, ItemMeta } from '../shared/types.ts';
import { testExifTool } from '../../test/exiftool.ts';
import { writeFixture } from '../../test/fixtures/generate.ts';
import { LocalIndexProcess } from '../../test/index-process.ts';
import { ManualWatch } from '../../test/manual-watch.ts';
import { PreviewCache } from './cache.ts';
import { ExifQueue } from './exif.ts';
import { Indexer } from './index/indexer.ts';
import { settleMs } from './index/watch.ts';
import { Journal } from './move.ts';
import { Shoot } from './shoot.ts';

const exiftool = testExifTool();
let base: string;
let photos: string;
let shoot: Shoot;
let changes: FolderChanges[];
let parts: FolderItems[];
/** The index process of the shoot made last. */
let local: LocalIndexProcess | undefined;
/** What the shoot's watcher hears: each test reports the changes it makes, as FSEvents would. */
let fsEvents: ManualWatch;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'swipe-shoot-'));
	photos = join(base, 'photos');
	changes = [];
	parts = [];
	fsEvents = new ManualWatch();
	await writeFixture(photos, {
		files: [
			{ name: 'DSC_0001.JPG', kind: 'jpeg', width: 120, height: 80 },
			{ name: 'DSC_0001.NEF', kind: 'raw', width: 120, height: 80 },
			{ name: 'DSC_0002.JPG', kind: 'jpeg', width: 120, height: 80 }
		]
	});
	shoot = make();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await shoot.close();
	await shoot.deps.store.flush();
	await rm(base, { recursive: true, force: true });
});

afterAll(async () => {
	await exiftool.end();
});

describe('Shoot.open', () => {
	it('should list the photos with no decisions and nothing to undo', async () => {
		// Act
		const result = await shoot.open(photos);

		// Assert
		expect(result.ok && result.folder.items.map((item) => item.id)).toEqual([
			'dsc_0001',
			'dsc_0002'
		]);
		expect(result.ok && result.folder).toMatchObject({
			decisions: { ids: [] },
			exported: 0,
			canUndoMove: false,
			setAside: false
		});
	});

	it('should explain a folder that is missing or a file', async () => {
		// Act
		const missing = await shoot.open(join(base, 'nope'));
		const file = await shoot.open(join(photos, 'DSC_0002.JPG'));

		// Assert
		expect(missing).toMatchObject({
			ok: false,
			reason: "This folder is missing. If it's on a card or drive, reconnect it."
		});
		expect(file).toMatchObject({ ok: false, reason: "That's a file. Open the folder it's in." });
	});

	it('should explain a folder it may not read, or one it cannot reach', async () => {
		// Arrange
		await writeFixture(join(base, 'locked'), { files: [] });
		await chmod(join(base, 'locked'), 0o000);

		// Act
		const locked = await shoot.open(join(base, 'locked'));
		const through = await shoot.open(join(photos, 'DSC_0002.JPG', 'inside'));
		await chmod(join(base, 'locked'), 0o755);

		// Assert
		expect(locked).toMatchObject({
			ok: false,
			reason: "swipe isn't allowed to read this folder. Check its permissions."
		});
		expect(through).toMatchObject({ ok: false, reason: "Couldn't read this folder. Try again." });
	});

	it('should answer with the first folder of a card and pass on the rest as it is listed', async () => {
		// Arrange
		const card = await writeCard();

		// Act
		const result = await shoot.open(card);
		await shoot.idle();

		// Assert
		expect(result.ok && result.folder).toMatchObject({
			items: [{ id: 'dcim/100msdcf/dsc00001' }],
			complete: false
		});
		expect(parts).toMatchObject([
			{ path: card, items: [{ id: 'dcim/101msdcf/dsc00002' }], complete: false },
			{ path: card, items: [], complete: true }
		]);
	});

	it('should hold the rest of a card until its own first photo is shown', async () => {
		// Arrange
		const card = await writeCard();
		const asked: string[] = [];
		shoot = make(async function* (listing) {
			for await (const items of listing) {
				yield items;
				asked.push(card);
			}
		});
		await shoot.open(card, true);
		shoot.shown(photos);
		await setImmediate();
		const askedBeforeShown = asked.length;

		// Act
		shoot.shown(card);
		await shoot.idle();

		// Assert
		expect(askedBeforeShown).toBe(0);
		expect(parts).toMatchObject([
			{ path: card, items: [{ id: 'dcim/101msdcf/dsc00002' }], complete: false },
			{ path: card, items: [], complete: true }
		]);
	});

	it('should finish a held listing when closing', async () => {
		// Arrange
		const card = await writeCard();
		await shoot.open(card, true);

		// Act
		await shoot.close();

		// Assert
		expect(parts.at(-1)).toEqual({ path: card, items: [], complete: true });
	});

	it('should open an empty folder as complete', async () => {
		// Arrange
		await writeFixture(join(base, 'empty'), { files: [] });

		// Act
		const result = await shoot.open(join(base, 'empty'));

		// Assert
		expect(result.ok && result.folder).toMatchObject({ items: [], complete: true });
		expect(parts).toEqual([]);
	});

	it('should stop passing on a folder once another one opens', async () => {
		// Arrange
		const card = await writeCard();
		const gate = Promise.withResolvers<void>();
		shoot = make(held(gate.promise));
		await shoot.open(card);

		// Act
		await shoot.open(photos);
		gate.resolve();
		await shoot.idle();

		// Assert
		expect(parts.filter((part) => part.path === card)).toEqual([]);
	});

	it('should keep what it listed when the folder goes away halfway', async () => {
		// Arrange
		const card = await writeCard();
		const gate = Promise.withResolvers<void>();
		shoot = make(held(gate.promise));
		const result = await shoot.open(card);

		// Act
		gate.reject(new Error('EIO'));
		await shoot.idle();

		// Assert
		expect(result.ok && result.folder.items).toHaveLength(1);
		expect(parts).toEqual([{ path: card, items: [], complete: true }]);
	});

	it('should refuse work for a folder that is not the open one', async () => {
		// Arrange
		await shoot.open(photos);

		// Assert
		expect(() => shoot.decide(base, 'dsc_0001', null)).toThrow('is not the open folder');
	});
});

describe('Shoot.move', () => {
	it('should preview, move into the default folders with decisions following, and undo', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0001', { decision: 'super', at: 1, ms: 1 });
		await shoot.decide(photos, 'dsc_0002', { decision: 'not', at: 1, ms: 1 });

		// Act
		const preview = await shoot.previewMove(photos);
		const moved = await shoot.move(photos);
		const undone = await shoot.undoMove(photos);
		await sleep(settleMs * 4);

		// Assert
		expect(preview.folders).toEqual({ super: 'super', hot: 'keep', not: 'reject' });
		expect(preview.summary.super.photos).toBe(1);
		expect(moved.moved).toBe(2);
		expect(moved.folder.items.map((item) => item.id)).toEqual([
			'reject/dsc_0002',
			'super/dsc_0001'
		]);
		expect(moved.folder.decisions.ids.toSorted()).toEqual(['reject/dsc_0002', 'super/dsc_0001']);
		expect(moved.folder.canUndoMove).toBe(true);
		expect(undone.moved).toBe(2);
		expect(undone.folder.canUndoMove).toBe(false);
		expect(undone.folder.decisions.ids.toSorted()).toEqual(['dsc_0001', 'dsc_0002']);
		expect((await readdir(photos)).toSorted()).toEqual([
			'DSC_0001.JPG',
			'DSC_0001.NEF',
			'DSC_0001.xmp',
			'DSC_0002.JPG',
			'DSC_0002.xmp'
		]);
		// The window has every change from the results; none comes twice.
		expect(changes).toEqual([]);
	});

	it('should answer a move that moved photos without reading every journal again', async () => {
		// Arrange: at 45,000 photos, reading the journals back stalled main as the move ended.
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0001', { decision: 'super', at: 1, ms: 1 });
		await shoot.previewMove(photos);
		const load = vi.spyOn(Journal, 'load');

		// Act
		const moved = await shoot.move(photos);

		// Assert
		expect(moved.folder.canUndoMove).toBe(true);
		expect(load).not.toHaveBeenCalled();
	});

	it('should use a folder name someone chose', async () => {
		// Arrange
		await shoot.deps.store.saveSettings({
			moveFolders: { super: 'super', hot: 'picks', not: 'not' }
		});
		await shoot.open(photos);

		// Act
		const preview = await shoot.previewMove(photos);

		// Assert: "not" was the default before the rename, so it gives way to the new one.
		expect(preview.folders).toEqual({ super: 'super', hot: 'picks', not: 'reject' });
	});

	it('should keep moving into hot and not where an earlier move used them', async () => {
		// Arrange
		await writeFixture(photos, {
			files: [
				{ name: 'hot/DSC_0010.JPG', kind: 'jpeg', width: 120, height: 80 },
				{ name: 'not/DSC_0011.JPG', kind: 'jpeg', width: 120, height: 80 }
			]
		});
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0002', { decision: 'not', at: 1, ms: 1 });

		// Act
		const preview = await shoot.previewMove(photos);
		const moved = await shoot.move(photos);

		// Assert
		expect(preview.folders).toEqual({ super: 'super', hot: 'hot', not: 'not' });
		expect(moved.folder.items.map((item) => item.id)).toContain('not/dsc_0002');
	});

	it('should refuse folder names that leave the shoot, and a move nobody previewed', async () => {
		// Arrange
		await shoot.open(photos);

		// Assert
		await expect(
			shoot.previewMove(photos, { ...defaultMoveFolders, not: '../trash' })
		).rejects.toThrow(/can't be a folder name/);
		await expect(shoot.move(photos)).rejects.toThrow(moveErrors.changed);
		await expect(shoot.undoMove(photos)).rejects.toThrow(moveErrors.noMove);
	});

	it('should fail a move with a plain reason, not the raw error and its paths', async () => {
		// Arrange: the move's journal can't be written.
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0001', { decision: 'super', at: 1, ms: 1 });
		await shoot.previewMove(photos, defaultMoveFolders);
		await mkdir(join(base, 'moves'));
		await chmod(join(base, 'moves'), 0o500);

		// Act
		const failed = shoot.move(photos);

		// Assert
		await expect(failed).rejects.toThrow(/^swipe isn't allowed to change this folder$/);
		await chmod(join(base, 'moves'), 0o755);
		expect((await readdir(photos)).toSorted()).toEqual([
			'DSC_0001.JPG',
			'DSC_0001.NEF',
			'DSC_0001.xmp',
			'DSC_0002.JPG'
		]);
	});
});

describe('Shoot watching', () => {
	it('should tell the window about photos added behind its back', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.idle();

		// Act
		await addPhoto('DSC_0003.JPG');

		// Assert
		expect(changes).toEqual([
			{
				path: photos,
				added: [{ id: 'dsc_0003', name: 'DSC_0003', jpeg: 'DSC_0003.JPG' }],
				removed: [],
				changed: []
			}
		]);
		expect(shoot.folder?.items.map((item) => item.id)).toContain('dsc_0003');
	});

	it('should take in changes heard while the list is rebuilt in one rebuild, and pass each on', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.idle();
		const folder = shoot.folder;
		assert(folder && local);
		const rebuilds = vi.spyOn(folder, 'applyChanges');
		const listing = local.requests.findLast((request) => 'root' in request);
		assert(listing);
		const heard = ['DSC_0007', 'DSC_0008', 'DSC_0009'].map((name) => ({
			added: [{ id: name.toLowerCase(), name, jpeg: `${name}.JPG` }],
			removed: [],
			changed: []
		}));

		// Act: the index process sends them back to back, as a move does.
		for (const each of heard) local.emit('message', { id: listing.id, changes: each });
		await shoot.idle();

		// Assert
		expect(rebuilds).toHaveBeenCalledTimes(1);
		expect(shoot.folder?.items.map((item) => item.id)).toEqual([
			'dsc_0001',
			'dsc_0002',
			'dsc_0007',
			'dsc_0008',
			'dsc_0009'
		]);
		expect(changes).toEqual(
			heard.map(({ added, removed, changed }) => ({ path: photos, added, removed, changed }))
		);
	});

	it("should take in no more than a part's worth of photos per rebuild", async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.idle();
		const folder = shoot.folder;
		assert(folder && local);
		const rebuilds = vi.spyOn(folder, 'applyChanges');
		const listing = local.requests.findLast((request) => 'root' in request);
		assert(listing);
		const heard = ['X', 'Y'].map((prefix) => ({
			added: Array.from({ length: 1500 }, (_, index) => {
				const name = `${prefix}_${String(index).padStart(4, '0')}`;
				return { id: name.toLowerCase(), name, jpeg: `${name}.JPG` };
			}),
			removed: [],
			changed: []
		}));

		// Act
		for (const each of heard) local.emit('message', { id: listing.id, changes: each });
		await shoot.idle();

		// Assert
		expect(rebuilds).toHaveBeenCalledTimes(2);
		expect(shoot.folder?.items).toHaveLength(3002);
	});

	it('should stay quiet about files that are not photos', async () => {
		// Arrange
		await shoot.open(photos);
		await addPhoto('DSC_0009.JPG');

		// Act
		await writeFile(join(photos, 'notes.txt'), 'hello');
		fsEvents.report('notes.txt');
		await sleep(settleMs * 4);

		// Assert
		expect(changes).toHaveLength(1);
	});

	it('should watch the folder again once it is opened after its watch was lost', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.idle();
		local?.die();

		// Act
		const reopened = await shoot.open(photos);
		await shoot.idle();

		// Assert
		expect(reopened.ok).toBe(true);
		await addPhoto('DSC_0003.JPG');
	});

	it('should hold changes until the listing they follow is passed on', async () => {
		// Arrange
		const card = await writeCard();
		const gate = Promise.withResolvers<void>();
		shoot = make(held(gate.promise));
		await shoot.open(card);
		const sent = changesSent();
		await appendFile(join(card, 'DCIM', '100MSDCF', 'DSC00003.JPG'), 'jpeg');
		fsEvents.report('DCIM/100MSDCF/DSC00003.JPG');
		await sent;
		const beforeListed = changes.length;

		// Act
		gate.resolve();
		await shoot.idle();

		// Assert
		expect(beforeListed).toBe(0);
		expect(parts.at(-1)).toMatchObject({ complete: true });
		expect(changes.map((change) => change.added.map((item) => item.id))).toEqual([
			['dcim/100msdcf/dsc00003']
		]);
	});
});

describe('Shoot.recover', () => {
	it('should say how many photos a cut-off move put back', async () => {
		// Arrange: one photo half placed when the app died, in a batch for another folder too.
		const journals = join(base, 'moves');
		const journal = await Journal.create(journals, {
			kind: 'move',
			root: photos,
			moves: ['DSC_0001.JPG', 'DSC_0002.JPG'].map((file, index) => ({
				id: `p${index}`,
				newId: `hot/p${index}`,
				name: file,
				decision: 'hot' as const,
				files: [{ from: file, to: `hot/${file}` }]
			}))
		});
		await journal.append({ move: 0, placed: 0, how: 'link' });
		await journal.append({ move: 1, placed: 0, how: 'link' });
		await Journal.create(journals, { kind: 'move', root: join(base, 'other'), moves: [] });

		// Act
		await shoot.recover();

		// Assert
		expect(shoot.notices()).toEqual([
			{ message: 'swipe quit during a move. It put 2 photos back.' }
		]);
		expect((await shoot.open(photos)).ok).toBe(true);
	});

	it('should say nothing about a move cut off before its first step', async () => {
		// Arrange
		await Journal.create(join(base, 'moves'), { kind: 'move', root: photos, moves: [] });

		// Act
		await shoot.recover();

		// Assert
		expect(shoot.notices()).toEqual([]);
	});

	it('should finish a cut-off move, say so once, and re-key decisions when the folder opens', async () => {
		// Arrange: the app died after committing DSC_0002's move but before saving its new id.
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0002', { decision: 'hot', at: 1, ms: 1 });
		await shoot.deps.store.flush();
		await shoot.close();
		const journals = join(base, 'moves');
		const journal = await Journal.create(journals, {
			kind: 'move',
			root: photos,
			moves: [
				{
					id: 'dsc_0002',
					newId: 'hot/dsc_0002',
					name: 'DSC_0002',
					decision: 'hot',
					files: [{ from: 'DSC_0002.JPG', to: 'hot/DSC_0002.JPG' }]
				}
			]
		});
		await writeFixture(join(photos, 'hot'), { files: [] });
		await link(join(photos, 'DSC_0002.JPG'), join(photos, 'hot/DSC_0002.JPG'));
		await journal.append({ move: 0, commit: true });
		shoot = make();

		// Act
		await shoot.recover();
		const notices = shoot.notices();
		const result = await shoot.open(photos);

		// Assert
		expect(notices).toEqual([{ message: 'swipe quit during a move. It finished moving 1 photo.' }]);
		expect(shoot.notices()).toEqual([]);
		expect(result.ok && result.folder.decisions.ids).toEqual(['hot/dsc_0002']);
	});
});

describe('Shoot.decide', () => {
	it("should save a decision at once and add its photo's metadata once read", async () => {
		// Arrange
		await shoot.open(photos);

		// Act
		await shoot.decide(photos, 'dsc_0001', { decision: 'hot', at: 1, ms: 1 });
		const saved = fromColumns((await shoot.deps.store.view(photos)).decisions);
		await shoot.idle();
		const metas = JSON.parse(await shoot.decisionMeta(photos)) as [string, ItemMeta][];

		// Assert
		expect(saved).toEqual([['dsc_0001', expect.objectContaining({ decision: 'hot' })]]);
		const [[, meta] = []] = metas;
		expect(meta).toMatchObject({ width: 120, height: 80 });
		expect(meta?.jpegBytes).toBeGreaterThan(0);
	});
});

describe('Shoot.decisionMeta', () => {
	it("should give each decision's metadata by photo", async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0002', { decision: 'not', at: 1, ms: 1 });
		await shoot.idle();

		// Act
		const metas = JSON.parse(await shoot.decisionMeta(photos)) as [string, ItemMeta][];

		// Assert
		expect(metas).toEqual([['dsc_0002', expect.objectContaining({ width: 120, height: 80 })]]);
	});

	it('should give every decision of thousands, in order', async () => {
		// Arrange
		await shoot.open(photos);
		const ids = Array.from({ length: 2100 }, (_, index) => `p${index}`);
		await Promise.all(
			ids.map((id, index) =>
				shoot.deps.store.setDecision(photos, id, {
					decision: 'hot',
					at: index,
					ms: 1,
					meta: { iso: index }
				})
			)
		);

		// Act
		const metas = JSON.parse(await shoot.decisionMeta(photos)) as [string, ItemMeta][];

		// Assert
		expect(metas).toEqual(ids.map((id, index) => [id, { iso: index }]));
	});

	it('should refuse a folder that is not open', async () => {
		// Act
		const read = shoot.decisionMeta(photos);

		// Assert
		await expect(read).rejects.toThrow('is not the open folder');
	});
});

describe('Shoot.exportRatings', () => {
	it('should wait for the whole folder to be listed, so photos listed late get theirs too', async () => {
		// Arrange: both photos were decided last time.
		const card = await writeCard();
		await shoot.open(card);
		await shoot.idle();
		await shoot.decide(card, 'dcim/100msdcf/dsc00001', { decision: 'hot', at: 1, ms: 1 });
		await shoot.decide(card, 'dcim/101msdcf/dsc00002', { decision: 'not', at: 1, ms: 1 });
		await shoot.close();
		const gate = Promise.withResolvers<void>();
		shoot = make(held(gate.promise));
		await shoot.open(card);

		// Act
		const exported = shoot.exportRatings(card);
		gate.resolve();
		const result = await exported;

		// Assert
		expect(result).toEqual({ written: 2, cleared: 0, failed: [] });
	});

	it('should write sidecars for decided photos', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0001', { decision: 'hot', at: 1, ms: 1 });

		// Act
		const result = await shoot.exportRatings(photos);

		// Assert
		expect(result).toEqual({ written: 1, cleared: 0, failed: [] });
	});

	it('should say when saved decisions were set aside', async () => {
		// Arrange
		await shoot.open(photos);
		await shoot.decide(photos, 'dsc_0001', { decision: 'hot', at: 1, ms: 1 });
		await shoot.deps.store.flush();
		await shoot.close();
		const folders = join(base, 'data', 'folders');
		const [file] = await readdir(folders);
		assert(file);
		await writeFile(join(folders, file), 'not json');
		shoot = make();

		// Act
		const result = await shoot.open(photos);

		// Assert
		expect(result.ok && result.folder).toMatchObject({ decisions: { ids: [] }, setAside: true });
	});
});

// Helpers

/** A shoot listing and watching in this process; `wrap` stands between it and each listing. */
function make(wrap: Wrap = (listing) => listing): Shoot {
	const indexer = new Indexer(() => (local = new LocalIndexProcess({ watch: fsEvents.start })), {
		store: { dir: join(base, 'data'), writeDelayMs: 5 }
	});
	return new Shoot({
		store: indexer.store,
		exiftool,
		exif: new ExifQueue(exiftool),
		cache: new PreviewCache(join(base, 'previews'), 10_000_000),
		journals: join(base, 'moves'),
		index: {
			list: (root, watch, hold) => wrap(indexer.list(root, watch, hold)),
			check: (paths) => indexer.check(paths),
			resume: () => indexer.resume(),
			stop: () => indexer.stop()
		},
		onItems: (part) => parts.push(part),
		onChanged: (change) => changes.push(change),
		onMoveProgress: () => undefined,
		onExportProgress: () => undefined
	});
}

/** A card with one photo in each of two folders. */
async function writeCard(): Promise<string> {
	const card = join(base, 'card');
	await writeFixture(card, {
		files: [
			{ name: 'DCIM/100MSDCF/DSC00001.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'DCIM/101MSDCF/DSC00002.JPG', kind: 'jpeg', width: 60, height: 40 }
		]
	});
	return card;
}

type Wrap = (listing: AsyncGenerator<Item[]>) => AsyncGenerator<Item[]>;

/** Lists a folder, but holds every part after the first until `gate` settles. */
function held(gate: Promise<void>): Wrap {
	return async function* (listing) {
		let first = true;
		for await (const items of listing) {
			if (!first) await gate;
			first = false;
			yield items;
		}
	};
}

/**
 * Writes a photo into the open folder and reports it. The shoot applies what the index process
 * sends a slice at a time, so the window has heard of it once the shoot is idle after the send.
 */
async function addPhoto(name: string): Promise<void> {
	const seen = changes.length;
	const sent = changesSent();
	await appendFile(join(photos, name), 'jpeg');
	fsEvents.report(name);
	await sent;
	await shoot.idle();
	expect(changes).toHaveLength(seen + 1);
}

/** Settles once the index process sends changes, which the shoot may still be holding. */
function changesSent(): Promise<void> {
	const child = local;
	if (!child) throw new Error('no index process yet: open a folder first');
	const { promise, resolve } = Promise.withResolvers<void>();
	const heard = (reply: object) => {
		if (!('changes' in reply)) return;
		child.off('message', heard);
		resolve();
	};
	child.on('message', heard);
	return promise;
}
