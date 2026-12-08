// Builds photo folders for tests and the harness from a small declarative spec, so no binary
// fixtures live in the repo. JPEGs carry their file name drawn on them, RAWs carry an embedded
// preview drawn in a different colour, so a screenshot shows which one is on screen.
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ExifTool, type WriteTags } from 'exiftool-vendored';
import sharp from 'sharp';
import { buildTiffRaw } from './tiff-raw.ts';

export interface FixtureExif {
	make?: string;
	model?: string;
	lens?: string;
	focalLength?: number;
	aperture?: number;
	/** Like "1/250". */
	shutter?: string;
	iso?: number;
	/** Like "2026:11:01 10:00:00". */
	capturedAt?: string;
	orientation?: number;
}

export interface FixtureFile {
	name: string;
	/** `corrupt` has an image extension and garbage inside; `unreadable` has no read permission. */
	/** `name` may include folders, like `DCIM/100MSDCF/DSC_0001.JPG`. */
	kind: 'jpeg' | 'raw' | 'corrupt' | 'text' | 'unreadable' | 'symlink';
	/** Symlinks only: what the link points at, relative to the link's folder or absolute. */
	target?: string;
	width?: number;
	height?: number;
	/** CSS colour behind the label. */
	color?: string;
	exif?: FixtureExif;
	/** RAWs only: whether an embedded JPEG preview is present. Defaults to true. */
	preview?: boolean;
}

export interface FixtureSpec {
	files?: FixtureFile[];
	/**
	 * Many generated JPEGs, for scan and prefetch at scale. `{n}` in the pattern becomes 0001,
	 * 0002... With `raw`, each JPEG gets a RAW of that extension beside it. 600 × 400 by default.
	 */
	bulk?: { count: number; pattern: string; width?: number; height?: number; raw?: string };
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

function picture(label: string, width: number, height: number, color: string): Promise<Buffer> {
	const size = Math.round(Math.min(width, height) / 8);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<rect width="100%" height="100%" fill="${color}"/>
		<text x="50%" y="50%" font-family="Helvetica, Arial, sans-serif" font-size="${size}"
			fill="white" text-anchor="middle" dominant-baseline="middle">${escapeXml(label)}</text>
	</svg>`;
	return sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
}

function exifTags(exif: FixtureExif): WriteTags {
	return {
		Make: exif.make,
		Model: exif.model,
		LensModel: exif.lens,
		FocalLength: exif.focalLength === undefined ? undefined : `${exif.focalLength}`,
		FNumber: exif.aperture,
		ExposureTime: exif.shutter,
		ISO: exif.iso,
		DateTimeOriginal: exif.capturedAt,
		'Orientation#': exif.orientation
	};
}

const hue = (index: number) => `hsl(${(index * 47) % 360} 45% 32%)`;

async function writeOne(dir: string, file: FixtureFile, index: number, exiftool: ExifTool) {
	const path = join(dir, file.name);
	await mkdir(dirname(path), { recursive: true });
	if (file.kind === 'symlink') return symlink(file.target ?? '.', path);
	const width = file.width ?? 2400;
	const height = file.height ?? 1600;
	if (file.kind === 'text') return writeFile(path, 'not a photo\n');
	if (file.kind === 'corrupt')
		return writeFile(path, Buffer.from('\xff\xd8\xff\xe0 truncated nonsense'));
	if (file.kind === 'unreadable') {
		await writeFile(path, await picture(file.name, 300, 200, '#444'));
		return chmod(path, 0o000);
	}
	if (file.kind === 'jpeg') {
		await writeFile(path, await picture(file.name, width, height, file.color ?? hue(index)));
	} else {
		const preview =
			file.preview === false
				? undefined
				: await picture(`${file.name} RAW`, width, height, '#7a2e2e');
		const thumbnail = file.preview === false ? undefined : await picture('thumb', 160, 107, '#222');
		const make = file.exif?.make ?? 'NIKON CORPORATION';
		const model = file.exif?.model ?? 'NIKON Z 6';
		await writeFile(
			path,
			buildTiffRaw({
				jpgFromRaw: preview,
				preview: thumbnail,
				make,
				model,
				width,
				height,
				dng: file.name.toLowerCase().endsWith('.dng')
			})
		);
	}
	if (file.exif) await exiftool.write(path, exifTags(file.exif), ['-overwrite_original']);
}

function expandBulk(bulk: FixtureSpec['bulk']): FixtureFile[] {
	if (!bulk) return [];
	const size = { width: bulk.width ?? 600, height: bulk.height ?? 400 };
	return Array.from({ length: bulk.count }, (_, index) => {
		const name = bulk.pattern.replace('{n}', String(index + 1).padStart(4, '0'));
		const jpeg: FixtureFile = { name, kind: 'jpeg', ...size };
		if (!bulk.raw) return [jpeg];
		return [
			jpeg,
			{ name: `${name.slice(0, name.lastIndexOf('.'))}.${bulk.raw}`, kind: 'raw' as const, ...size }
		];
	}).flat();
}

export async function writeFixture(dir: string, spec: FixtureSpec): Promise<void> {
	await mkdir(dir, { recursive: true });
	const exiftool = new ExifTool();
	try {
		const files = [...(spec.files ?? []), ...expandBulk(spec.bulk)];
		// Small batches keep sharp's thread pool busy without holding thousands of buffers.
		for (let start = 0; start < files.length; start += 32) {
			await Promise.all(
				files
					.slice(start, start + 32)
					.map((file, offset) => writeOne(dir, file, start + offset, exiftool))
			);
		}
	} finally {
		await exiftool.end();
	}
}
