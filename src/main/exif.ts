import { availableParallelism } from 'node:os';
import {
	BinaryField,
	CapturedAtTagNames,
	ExifDateTime,
	ExifTool,
	extractTzOffsetFromTags,
	extractZone,
	isUTC,
	TimezoneOffsetTagnames,
	type PreviewTag,
	type Tags
} from 'exiftool-vendored';
import type { ItemMeta } from '../shared/types.ts';

export function createExifTool(exiftoolPath: string): ExifTool {
	return new ExifTool({
		exiftoolPath,
		// Half the cores: enough to stay ahead of a fast culler without starving the renderer.
		maxProcs: Math.max(2, Math.floor(availableParallelism() / 2)),
		// By default a new process starts at most every 1.5 s, and calls queue behind the first one
		// meanwhile, so a photo waited behind the whole window when a folder opened.
		minDelayBetweenSpawnMillis: 0,
		taskTimeoutMillis: 20_000
	});
}

/** What exiftool is asked for: a picture the window is waiting on, or metadata to show or save. */
export type ExifWork = 'picture' | 'meta';

interface Waiting {
	id: string;
	work: ExifWork;
	order: number;
	start: () => void;
}

/**
 * Runs exiftool calls nearest the cursor first, pictures before metadata, so the photo about to
 * show never waits behind ones the cursor has passed. exiftool's own queue is first come, first
 * served, so this hands it only as many calls as it has processes.
 */
export class ExifQueue {
	readonly exiftool: ExifTool;
	readonly #slots: number;
	#running = 0;
	#waiting: Waiting[] = [];
	#rank = new Map<string, number>();
	#order = 0;

	constructor(exiftool: ExifTool, slots = exiftool.options.maxProcs) {
		this.exiftool = exiftool;
		this.#slots = slots;
	}

	/**
	 * Starts exiftool's processes before the first photo needs one, which saves their start
	 * (about 70 ms each), so the calls this hands out each find a process waiting.
	 */
	async warm(): Promise<void> {
		await Promise.all(Array.from({ length: this.#slots }, () => this.exiftool.version()));
	}

	/** Sets which photos come first: `ids` from the cursor outwards. Anything else waits. */
	focus(ids: readonly string[]): void {
		this.#rank = new Map(ids.map((id, index) => [id, index]));
	}

	run<T>(id: string, work: ExifWork, call: (exiftool: ExifTool) => Promise<T>): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const start = () => {
			call(this.exiftool)
				.then(resolve, reject)
				.finally(() => {
					this.#running--;
					this.#next();
				});
		};
		this.#waiting.push({ id, work, order: this.#order++, start });
		this.#next();
		return promise;
	}

	#next(): void {
		const rank = ({ id, work, order }: Waiting): [number, number, number] => [
			Number(work === 'meta'),
			this.#rank.get(id) ?? Infinity,
			order
		];
		// Two photos outside the window rank Infinity apart (NaN), so the earlier ask goes first.
		const sooner = (a: Waiting, b: Waiting) => {
			const [x, y] = [rank(a), rank(b)];
			return (x[0] - y[0] || x[1] - y[1] || x[2] - y[2]) < 0;
		};
		while (this.#running < this.#slots && this.#waiting.length > 0) {
			const best = this.#waiting.reduce((found, waiting) =>
				sooner(waiting, found) ? waiting : found
			);
			this.#waiting.splice(this.#waiting.indexOf(best), 1);
			this.#running++;
			best.start();
		}
	}
}

/** Embedded JPEGs a RAW may carry, by the names exiftool reports them under. */
const previewTags = [
	'JpgFromRaw',
	'PreviewImage',
	'OtherImage',
	'ThumbnailImage'
] as const satisfies readonly PreviewTag[];

/**
 * The tags `readTags` asks for, as exiftool prints them: binary tags read
 * "(Binary data 360898 bytes, use -b option to extract)", dates "2026:12:04 08:50:13-05:00".
 */
export interface ReadTags extends ZoneTags {
	Make?: string;
	Model?: string;
	LensModel?: string;
	LensID?: string;
	Lens?: string;
	FocalLength?: string;
	FNumber?: number;
	ExposureTime?: string | number;
	ISO?: number;
	DateTimeOriginal?: string;
	ImageSize?: string;
	ImageWidth?: number;
	ImageHeight?: number;
	Orientation?: number;
	JpgFromRaw?: string;
	PreviewImage?: string;
	OtherImage?: string;
	ThumbnailImage?: string;
	GPSLatitude?: string;
	GPSLongitude?: string;
	GPSPosition?: string;
	errors?: string[];
	/** The zone `read` placed the capture time in by its GPS position; see `readTags`. */
	zone?: string;
}

/**
 * Where `read` finds a capture time's zone when DateTimeOriginal carries none: offset tags, the GPS
 * position, then another capture time that has one.
 */
const zoneTags = [...TimezoneOffsetTagnames, 'DaylightSavings', ...CapturedAtTagNames] as const;

const gpsTags = ['GPSLatitude', 'GPSLongitude', 'GPSPosition'] as const;

type ZoneTags = Pick<Tags, (typeof zoneTags)[number]>;

/** What `toMeta` shows. */
const metaTags = [
	'Make',
	'Model',
	'LensModel',
	'LensID',
	'Lens',
	'FocalLength',
	'FNumber',
	'ExposureTime',
	'ISO',
	'DateTimeOriginal',
	'ImageSize',
	'ImageWidth',
	'ImageHeight'
] as const;

const tagArgs = [...new Set([...metaTags, ...previewTags, ...zoneTags, ...gpsTags])].map(
	(tag) => `-${tag}`
);

/**
 * Reads only the tags swipe uses, unparsed. `read` parses every tag a file has (260 in a Sony
 * ARW), each date through luxon, on the main thread: 4.2 ms per ARW against 0.5 for these, and
 * results landing together held main for 24 to 48 ms while a folder opened.
 */
export async function readTags(
	exiftool: ExifTool,
	path: string,
	fast: '-fast' | '-fast2'
): Promise<ReadTags> {
	// `#` asks for the number: 6, not "Rotate 90 CW". `readRaw` only accepts `Tags` shapes, which
	// ReadTags narrows to the text exiftool prints.
	const tags = await exiftool.readRaw<ReadTags & Tags>(path, {
		readArgs: [fast, ...tagArgs, '-Orientation#']
	});
	const zoned: ZoneTags = tags;
	const placeByGps =
		tags.DateTimeOriginal !== undefined &&
		extractZone(tags.DateTimeOriginal) === undefined &&
		extractTzOffsetFromTags(zoned) === undefined &&
		gpsTags.some((tag) => tags[tag] !== undefined);
	if (!placeByGps) return tags;
	// `read` looks a GPS position up in a map of every time zone. Only files that need it, a capture
	// time with no offset anywhere and a GPS position, are read whole for its answer.
	const { zone } = await exiftool.read(path, { readArgs: [fast] });
	return { ...tags, zone: zone ?? undefined };
}

/** The embedded JPEG with the most bytes, which is the largest picture in every format we know. */
export function largestPreviewTag(tags: ReadTags): (typeof previewTags)[number] | undefined {
	let best: { tag: (typeof previewTags)[number]; bytes: number } | undefined;
	for (const tag of previewTags) {
		const field = BinaryField.fromRawValue(tags[tag] ?? '');
		if (!field) continue;
		if (!best || field.bytes > best.bytes) best = { tag, bytes: field.bytes };
	}
	return best?.tag;
}

/**
 * Width and height as displayed, after EXIF orientation turns portraits upright. exiftool's
 * composite ImageSize comes first: in many RAWs ImageWidth describes a thumbnail, not the photo.
 */
export function displaySize(tags: ReadTags): { width?: number; height?: number } {
	const composite = /^(\d+)[x ](\d+)$/.exec(String(tags.ImageSize ?? ''));
	const width = composite ? Number(composite[1]) : tags.ImageWidth;
	const height = composite ? Number(composite[2]) : tags.ImageHeight;
	if (width === undefined || height === undefined) return {};
	const orientation = tags.Orientation;
	const quarterTurn = orientation !== undefined && orientation >= 5 && orientation <= 8;
	return quarterTurn ? { width: height, height: width } : { width, height };
}

function camera(make: string | undefined, model: string | undefined): string | undefined {
	if (!model) return make?.trim() || undefined;
	const brand = make?.trim().split(/\s+/)[0];
	// "NIKON Z 6" already names its maker; "ILCE-7M4" needs "SONY" in front.
	if (!brand || model.toLowerCase().startsWith(brand.toLowerCase())) return model.trim();
	return `${brand} ${model.trim()}`;
}

/**
 * ISO 8601 in the zone `read` would give it, or as exiftool printed it when it isn't a date, like
 * "0000:00:00 00:00:00".
 */
function capturedAt(tags: ReadTags): string | undefined {
	const value = tags.DateTimeOriginal;
	const zoned: ZoneTags = tags;
	if (value === undefined) return undefined;
	// A UTC offset on another capture time is often added by whatever copied the file, so `read`
	// skips those, and so does this.
	const zone =
		extractTzOffsetFromTags(zoned)?.zone ??
		tags.zone ??
		CapturedAtTagNames.map((name) => extractZone(tags[name])).find(
			(found) => found !== undefined && !isUTC(found.zone)
		)?.zone;
	return ExifDateTime.fromEXIF(value, zone)?.toISOString() ?? value;
}

export function toMeta(tags: ReadTags): ItemMeta {
	const focal = tags.FocalLength === undefined ? Number.NaN : Number.parseFloat(tags.FocalLength);
	return {
		camera: camera(tags.Make, tags.Model),
		lens: tags.LensModel ?? tags.LensID ?? tags.Lens,
		focalLength: Number.isFinite(focal) ? focal : undefined,
		aperture: tags.FNumber,
		shutter: tags.ExposureTime === undefined ? undefined : String(tags.ExposureTime),
		iso: tags.ISO,
		capturedAt: capturedAt(tags),
		...displaySize(tags)
	};
}
