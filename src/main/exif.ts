import { availableParallelism } from 'node:os';
import { BinaryField, ExifDateTime, ExifTool, type Tags } from 'exiftool-vendored';
import type { ItemMeta } from '../shared/types.ts';

export function createExifTool(exiftoolPath: string): ExifTool {
	return new ExifTool({
		exiftoolPath,
		// Half the cores: enough to stay ahead of a fast culler without starving the renderer.
		maxProcs: Math.max(2, Math.floor(availableParallelism() / 2)),
		taskTimeoutMillis: 20_000
	});
}

/** Embedded JPEGs a RAW may carry, by the names exiftool reports them under. */
const previewTags = ['JpgFromRaw', 'PreviewImage', 'OtherImage', 'ThumbnailImage'] as const;

/** The embedded JPEG with the most bytes, which is the largest picture in every format we know. */
export function largestPreviewTag(tags: Tags): string | undefined {
	let best: { tag: string; bytes: number } | undefined;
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
