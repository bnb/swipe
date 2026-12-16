import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExifTool } from 'exiftool-vendored';
import pMap from 'p-map';
import writeFileAtomic from 'write-file-atomic';
import type { Decision, ExportResult, Item } from '../shared/types.ts';
import { own, setOwn } from '../shared/own.ts';
import { clearedRating, ratingFor, ratingPacket, sidecarName } from '../shared/xmp.ts';

/** New sidecars written at once. Each is one small file, so the disk sets the pace. */
const newAtOnce = 32;

/** Progress goes out at most this often, in ms, plus once at the end. */
const progressEveryMs = 100;

/**
 * Writes each decision as an XMP sidecar next to its photo, and resets sidecars written by an
 * earlier export whose photo has no decision any more. Only .xmp files are written; the
 * photos themselves are never opened for writing. A sidecar that isn't there yet is written
 * whole; one that is, which may hold another app's edits, gets only its rating changed, by
 * exiftool, one call per exiftool process at a time. `exported` is kept current as sidecars are
 * written and reset.
 */
export async function exportRatings(
	exiftool: ExifTool,
	folder: string,
	items: Item[],
	decisions: ReadonlyMap<string, Decision>,
	exported: Record<string, number>,
	onProgress?: (done: number, total: number) => void
): Promise<ExportResult> {
	const result: ExportResult = { written: 0, cleared: 0, failed: [] };
	const jobs = items.flatMap((item) => {
		const decision = decisions.get(item.id);
		const rating = decision
			? ratingFor[decision]
			: own(exported, item.id) !== undefined
				? clearedRating
				: undefined;
		return rating === undefined ? [] : [{ item, rating }];
	});
	let done = 0;
	let reportedAt = 0;
	const write = async (
		job: (typeof jobs)[number],
		how: (path: string, rating: number) => Promise<unknown>
	) => {
		const { item, rating } = job;
		try {
			await how(join(folder, sidecarName(item)), rating);
			if (rating === clearedRating) {
				delete exported[item.id];
				result.cleared++;
			} else {
				setOwn(exported, item.id, rating);
				result.written++;
			}
		} catch (error) {
			result.failed.push({
				name: sidecarName(item),
				reason: error instanceof Error ? error.message : String(error)
			});
		}
		done++;
		const now = performance.now();
		if (done < jobs.length && now - reportedAt < progressEveryMs) return;
		reportedAt = now;
		onProgress?.(done, jobs.length);
	};
	// lstat, not readdir, so a sidecar named in another case counts on a case-insensitive disk.
	const present = await pMap(
		jobs,
		({ item }) =>
			lstat(join(folder, sidecarName(item))).then(
				() => true,
				(error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
			),
		{ concurrency: newAtOnce }
	);
	await Promise.all([
		pMap(
			jobs.filter((_, index) => !present[index]),
			(job) =>
				// No fsync, like exiftool's own writes: a sidecar isn't the only copy of a decision.
				write(job, (path, rating) => writeFileAtomic(path, ratingPacket(rating), { fsync: false })),
			{ concurrency: newAtOnce }
		),
		pMap(
			jobs.filter((_, index) => present[index]),
			(job) =>
				write(job, (path, rating) =>
					exiftool.write(path, { Rating: rating }, { writeArgs: ['-overwrite_original'] })
				),
			{ concurrency: exiftool.options.maxProcs }
		)
	]);
	return result;
}
