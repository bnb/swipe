import { availableParallelism } from 'node:os';
import { BinaryField, ExifDateTime, ExifTool, type PreviewTag, type Tags } from 'exiftool-vendored';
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
		const rank = ({ id, work, order }: Waiting) => [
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
			const best = this.#waiting.reduce(
				(found, waiting, index) => (sooner(waiting, this.#waiting[found]) ? index : found),
				0
			);
			const [chosen] = this.#waiting.splice(best, 1);
			this.#running++;
			chosen.start();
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

/** The embedded JPEG with the most bytes, which is the largest picture in every format we know. */
export function largestPreviewTag(tags: Tags): (typeof previewTags)[number] | undefined {
	let best: { tag: (typeof previewTags)[number]; bytes: number } | undefined;
	for (const tag of previewTags) {
		const field: unknown = tags[tag];
		if (!(field instanceof BinaryField)) continue;
		if (!best || field.bytes > best.bytes) best = { tag, bytes: field.bytes };
	}
	return best?.tag;
}

/**
 * Width and height as displayed, after EXIF orientation turns portraits upright. exiftool's
 * composite ImageSize comes first: in many RAWs ImageWidth describes a thumbnail, not the photo.
 */
export function displaySize(tags: Tags): { width?: number; height?: number } {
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

function capturedAt(value: ExifDateTime | string | undefined): string | undefined {
	if (value instanceof ExifDateTime) return value.toISOString() ?? value.rawValue;
	return value;
}

export function toMeta(tags: Tags): ItemMeta {
	const focal = tags.FocalLength === undefined ? Number.NaN : Number.parseFloat(tags.FocalLength);
	return {
		camera: camera(tags.Make, tags.Model),
		lens: tags.LensModel ?? tags.LensID ?? tags.Lens,
		focalLength: Number.isFinite(focal) ? focal : undefined,
		aperture: tags.FNumber,
		shutter: tags.ExposureTime === undefined ? undefined : String(tags.ExposureTime),
		iso: tags.ISO,
		capturedAt: capturedAt(tags.DateTimeOriginal),
		...displaySize(tags)
	};
}
