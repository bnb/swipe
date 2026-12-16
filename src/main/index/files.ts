// Serves the bytes of photos and RAW previews to the window's decode workers, each over a port of
// its own, so no photo passes through the main process. Streamed through a swipe:// handler in main,
// a burst of camera JPEGs cost main a second of JS and held its event loop up to 127 ms in garbage
// collection at 50,000 photos.
import { readFile, realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { itemId } from '../../shared/pairing.ts';
import type { FileReply, FileRequest, PictureFile } from '../../shared/types.ts';
import { isWithin } from '../confine.ts';
import { packageExtensions } from './list.ts';

/** What may be read: photos in the open folder, and previews in the preview cache. */
export interface Served {
	root?: string;
	cacheDir?: string;
}

/** The part of Electron's MessagePortMain this uses. */
export interface FilesPort {
	on(event: 'message', listener: (event: { data: FileRequest }) => void): unknown;
	postMessage(reply: FileReply): void;
	start(): void;
}

/**
 * Whether `path`, as written, is a photo the listing of `root` holds: under it, in no hidden folder
 * or app library, not hidden itself, and a photo by its extension. Whether it has been listed yet
 * doesn't matter; a photo that just landed is served before the watcher passes it on.
 */
function listable(root: string, path: string): boolean {
	if (!isWithin(root, path)) return false;
	const parts = relative(root, path).split(sep);
	const hiddenFolder = parts
		.slice(0, -1)
		.some((part) => part.startsWith('.') || packageExtensions.test(part));
	return !hiddenFolder && itemId(parts.join('/')) !== undefined;
}

/** Whether `path` really sits in `dir` once symlinks on both sides resolve, which it must exist for. */
async function inside(dir: string, path: string): Promise<boolean> {
	const real = await Promise.all([realpath(dir), realpath(path)]).catch(() => undefined);
	return real !== undefined && isWithin(...real);
}

/**
 * The path `file` may be read from, or undefined. A photo is served only from the open folder, and
 * a symlinked one only when it points inside it: links are listed, so they move, but what they
 * point at elsewhere is never shown. A preview is served only from the cache.
 */
export async function servedPath(
	file: PictureFile,
	{ root, cacheDir }: Served
): Promise<string | undefined> {
	if ('photo' in file) {
		const allowed =
			root !== undefined && listable(root, file.photo) && (await inside(root, file.photo));
		return allowed ? file.photo : undefined;
	}
	return cacheDir !== undefined && (await inside(cacheDir, file.preview))
		? file.preview
		: undefined;
}

/** One request's answer: the file's bytes, or "Unreadable" for anything it may not or can't read. */
export async function answer({ id, ...file }: FileRequest, served: Served): Promise<FileReply> {
	const path = await servedPath(file, served);
	const bytes = path === undefined ? undefined : await readFile(path).catch(() => undefined);
	return bytes ? { id, bytes } : { id, error: 'Unreadable' };
}

/** Answers what comes in on `port`, against what is served at the time each request arrives. */
export function serveFiles(port: FilesPort, served: () => Served): void {
	port.on('message', ({ data }) => {
		void answer(data, served()).then((reply) => port.postMessage(reply));
	});
	port.start();
}
