// File-system side of harness scenarios: checking that moves lose nothing, and setting up the
// conditions moves have to survive (a second volume, a read-only folder, a corrupt store).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { listFiles } from '../src/main/folder.ts';

const run = promisify(execFile);

/** Every photo file under `dir` by name, with a hash of its bytes. Sidecars the app writes are left out. */
export async function photoHashes(dir: string): Promise<Map<string, string[]>> {
	const hashes = new Map<string, string[]>();
	for (const path of await listFiles(dir)) {
		if (path.toLowerCase().endsWith('.xmp')) continue;
		const bytes = await readFile(join(dir, path)).catch(() => undefined);
		const hash = bytes ? createHash('sha256').update(bytes).digest('hex') : 'unreadable';
		const name = basename(path);
		hashes.set(name, [...(hashes.get(name) ?? []), hash]);
	}
	return hashes;
}

/** What differs from `before`: every file must still exist exactly once, byte for byte. */
export async function intactProblems(
	dir: string,
	before: Map<string, string[]>
): Promise<string[]> {
	const after = await photoHashes(dir);
	const problems: string[] = [];
	for (const [name, hashes] of before) {
		const now = after.get(name) ?? [];
		if (now.length === 0) problems.push(`${name} is gone`);
		else if (now.length > hashes.length) problems.push(`${name} exists ${now.length} times`);
		else if (JSON.stringify(now.toSorted()) !== JSON.stringify(hashes.toSorted()))
			problems.push(`${name} changed`);
	}
	for (const name of after.keys()) if (!before.has(name)) problems.push(`${name} appeared`);
	return problems;
}

/**
 * Puts a decision folder on another volume: a small disk image, mounted, with `folder` in the
 * shoot linked to a directory on it. Returns a function that unmounts and removes it.
 */
export async function onOtherVolume(
	base: string,
	photos: string,
	folder: string
): Promise<() => Promise<void>> {
	const image = join(base, 'other-volume.dmg');
	const mount = join(base, 'other-volume');
	await run('hdiutil', [
		'create',
		'-size',
		'32m',
		'-fs',
		'HFS+',
		'-volname',
		'swipe-other',
		'-layout',
		'NONE',
		image
	]);
	await mkdir(mount, { recursive: true });
	await run('hdiutil', [
		'attach',
		'-nobrowse',
		'-noverify',
		'-noautoopen',
		'-mountpoint',
		mount,
		image
	]);
	await mkdir(join(mount, folder));
	await symlink(join(mount, folder), join(photos, folder));
	return async () => {
		await run('hdiutil', ['detach', mount, '-force']).catch(() => undefined);
		await rm(image, { force: true });
	};
}

/** Makes a folder and everything in it read-only, or writable again. */
export async function setReadOnly(dir: string, readOnly: boolean): Promise<void> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	if (!readOnly) await chmod(dir, 0o755).catch(() => undefined);
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await setReadOnly(path, readOnly);
		else if (entry.isFile()) await chmod(path, readOnly ? 0o444 : 0o644).catch(() => undefined);
	}
	if (readOnly) await chmod(dir, 0o555);
}

/** Overwrites every saved folder's decisions with something that isn't JSON. */
export async function corruptDecisions(userData: string): Promise<number> {
	const folders = join(userData, 'folders');
	const files = (await readdir(folders).catch(() => [])).filter((file) =>
		/^[\da-f]{40}\.json$/.test(file)
	);
	for (const file of files) await writeFile(join(folders, file), '{"decisions": {"oops"');
	return files.length;
}

export async function exists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => undefined)) !== undefined;
}
