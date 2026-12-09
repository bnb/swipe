import type { Folder } from './folder.ts';
import { isWithin } from './confine.ts';

/**
 * The file a swipe:// URL may load, or undefined. Only files `Folder.serves` allows are served,
 * by their exact path, and RAW previews from the cache: never a path a URL makes up.
 */
export async function servedPath(
	url: string,
	folder: Folder | undefined,
	cacheDir: string
): Promise<string | undefined> {
	if (!folder) return undefined;
	const params = new URL(url).searchParams;
	const preview = params.get('preview');
	if (preview === null) {
		const path = params.get('path') ?? '';
		return (await folder.serves(path)) ? path : undefined;
	}
	// Looked up per request, so a preview the cache evicted is extracted again.
	const path = await folder.previewFile(preview).catch(() => undefined);
	return path !== undefined && isWithin(cacheDir, path) ? path : undefined;
}
