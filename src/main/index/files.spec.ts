import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeFilesPort } from '../../../test/files-port.ts';
import { writeFixture } from '../../../test/fixtures/generate.ts';
import { answer, serveFiles, servedPath, type Served } from './files.ts';

let base: string;
let photos: string;
let cacheDir: string;
let served: Served;

beforeAll(async () => {
	base = await mkdtemp(join(tmpdir(), 'swipe-files-'));
	photos = join(base, 'photos');
	cacheDir = join(base, 'previews');
	await writeFixture(photos, {
		files: [
			{ name: 'DSC_1.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'DSC_1.NEF', kind: 'raw', width: 60, height: 40 },
			{ name: 'notes.txt', kind: 'text' },
			{ name: 'LINK_IN.JPG', kind: 'symlink', target: 'DSC_1.JPG' },
			{ name: 'LINK_OUT.JPG', kind: 'symlink', target: '../secret.JPG' },
			{ name: 'GONE.JPG', kind: 'symlink', target: '../gone.JPG' },
			{ name: '.hidden/H.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: '.H.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'Old.photoslibrary/P.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'LOCKED.JPG', kind: 'unreadable' }
		]
	});
	await writeFixture(base, {
		files: [
			{ name: 'secret.JPG', kind: 'jpeg', width: 60, height: 40 },
			{ name: 'gone.JPG', kind: 'jpeg', width: 60, height: 40 }
		]
	});
	await mkdir(cacheDir);
	await writeFile(join(cacheDir, 'abc.jpg'), 'preview');
	await symlink(join(base, 'secret.JPG'), join(cacheDir, 'out.jpg'));
	served = { root: photos, cacheDir };
});

afterAll(async () => {
	await chmod(join(photos, 'LOCKED.JPG'), 0o644);
	await rm(base, { recursive: true, force: true });
});

describe('servedPath', () => {
	it('should serve a photo in the open folder by its path', async () => {
		// Act
		const path = await servedPath({ photo: join(photos, 'DSC_1.JPG') }, served);

		// Assert
		expect(path).toBe(join(photos, 'DSC_1.JPG'));
	});

	it('should refuse paths outside the folder, however they are spelled', async () => {
		// Act
		const paths = await Promise.all(
			[
				join(base, 'secret.JPG'),
				join(photos, '..', 'secret.JPG'),
				'/etc/hosts',
				join(photos, 'notes.txt')
			].map((photo) => servedPath({ photo }, served))
		);

		// Assert
		expect(paths).toEqual([undefined, undefined, undefined, undefined]);
	});

	it('should serve a symlinked photo only when its target is inside the folder', async () => {
		// Act
		const [inside, outside] = await Promise.all(
			['LINK_IN.JPG', 'LINK_OUT.JPG'].map((name) =>
				servedPath({ photo: join(photos, name) }, served)
			)
		);

		// Assert
		expect(inside).toBe(join(photos, 'LINK_IN.JPG'));
		expect(outside).toBeUndefined();
	});

	it('should serve nothing for a photo that has since gone', async () => {
		// Arrange
		await rm(join(base, 'gone.JPG'));

		// Act
		const path = await servedPath({ photo: join(photos, 'GONE.JPG') }, served);

		// Assert
		expect(path).toBeUndefined();
	});

	it('should serve a photo that landed before it was listed, but never a hidden one or one in an app library', async () => {
		// Arrange: none of these were ever listed; only where they are decides.
		await writeFile(join(photos, 'NEW.JPG'), 'jpeg');

		// Act
		const paths = await Promise.all(
			['NEW.JPG', '.hidden/H.JPG', '.H.JPG', 'Old.photoslibrary/P.JPG'].map((name) =>
				servedPath({ photo: join(photos, name) }, served)
			)
		);

		// Assert
		expect(paths).toEqual([join(photos, 'NEW.JPG'), undefined, undefined, undefined]);
	});

	it('should serve a preview from the cache, and nothing that resolves outside it', async () => {
		// Act
		const paths = await Promise.all(
			[
				join(cacheDir, 'abc.jpg'),
				join(cacheDir, 'out.jpg'),
				join(cacheDir, '..', 'secret.JPG')
			].map((preview) => servedPath({ preview }, served))
		);

		// Assert
		expect(paths).toEqual([join(cacheDir, 'abc.jpg'), undefined, undefined]);
	});

	it('should serve nothing with no folder open or no cache given', async () => {
		// Act
		const photo = await servedPath({ photo: join(photos, 'DSC_1.JPG') }, { cacheDir });
		const preview = await servedPath({ preview: join(cacheDir, 'abc.jpg') }, { root: photos });

		// Assert
		expect(photo).toBeUndefined();
		expect(preview).toBeUndefined();
	});
});

describe('answer', () => {
	it("should give a photo's bytes", async () => {
		// Act
		const reply = await answer({ id: 7, photo: join(photos, 'DSC_1.JPG') }, served);

		// Assert
		expect(reply).toEqual({ id: 7, bytes: await readFile(join(photos, 'DSC_1.JPG')) });
	});

	it("should say only that a file is unreadable, whether it's refused or can't be read", async () => {
		// Act
		const replies = await Promise.all([
			answer({ id: 1, photo: join(base, 'secret.JPG') }, served),
			answer({ id: 2, photo: join(photos, 'LOCKED.JPG') }, served)
		]);

		// Assert
		expect(replies).toEqual([
			{ id: 1, error: 'Unreadable' },
			{ id: 2, error: 'Unreadable' }
		]);
	});
});

describe('serveFiles', () => {
	it('should answer each request on its port, against what is served when it arrives', async () => {
		// Arrange
		const port = new FakeFilesPort();
		let now: Served = {};
		serveFiles(port, () => now);

		// Act
		port.ask({ id: 1, photo: join(photos, 'DSC_1.JPG') });
		const first = await port.reply();
		now = served;
		port.ask({ id: 2, photo: join(photos, 'DSC_1.JPG') });
		const second = await port.reply();

		// Assert
		expect(port.started).toBe(true);
		expect(first).toEqual({ id: 1, error: 'Unreadable' });
		expect(second).toMatchObject({ id: 2, bytes: expect.any(Uint8Array) });
	});
});
