import { join } from 'node:path';
import type { ExifTool } from 'exiftool-vendored';
import type { ExportResult, Item } from '../shared/types.ts';
import { own, setOwn } from '../shared/own.ts';
import { clearedRating, ratingFor, sidecarName } from '../shared/xmp.ts';
import type { FolderData } from './store.ts';

/**
 * Writes each decision as an XMP sidecar next to its photo, and resets sidecars written by an
 * earlier export whose photo has no decision any more. Only .xmp files are written; the
 * photos themselves are never opened for writing.
 */
export async function exportRatings(
	exiftool: ExifTool,
	folder: string,
	items: Item[],
	data: FolderData
): Promise<ExportResult> {
	const result: ExportResult = { written: 0, cleared: 0, failed: [] };
	const jobs = items.flatMap((item) => {
		const record = own(data.decisions, item.id);
		const rating = record
			? ratingFor[record.decision]
			: own(data.exported, item.id) !== undefined
				? clearedRating
				: undefined;
		return rating === undefined ? [] : [{ item, rating }];
	});
	await Promise.all(
		jobs.map(async ({ item, rating }) => {
			const name = sidecarName(item);
			try {
				await exiftool.write(
					join(folder, name),
					{ Rating: rating },
					{ writeArgs: ['-overwrite_original'] }
				);
			} catch (error) {
				result.failed.push({
					name,
					reason: error instanceof Error ? error.message : String(error)
				});
				return;
			}
			if (rating === clearedRating) {
				delete data.exported[item.id];
				result.cleared++;
			} else {
				setOwn(data.exported, item.id, rating);
				result.written++;
			}
		})
	);
	return result;
}
