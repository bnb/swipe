// Builds photo folders for tests and the harness from a small declarative spec, so no binary
// fixtures live in the repo. JPEGs carry their file name drawn on them, RAWs carry an embedded
// preview drawn in a different colour, so a screenshot shows which one is on screen.
import { chmod, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ExifTool, type WriteTags } from 'exiftool-vendored';
import sharp from 'sharp';
import { elementAt } from '../../src/shared/element-at.ts';
import { jpegExtensions, rawExtensions } from '../../src/shared/pairing.ts';
import { cloneFile } from './clone.ts';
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
	/** Where it was taken, in signed degrees. */
	gps?: { latitude: number; longitude: number };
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
	card?: CardSpec;
}

export type CardLayout = 'paired' | 'jpeg' | 'raw';

/**
 * A memory card at scale, laid out as a camera writes it (`DCIM/100MSDCF`, `101MSDCF`...), with
 * every file a clone of a few camera-size sources, so 50,000 photos cost almost no disk.
 */
export interface CardSpec {
	/** Photos, not files: a paired photo is two files. */
	count: number;
	/** `paired` has a JPEG-only photo every 20th frame and a RAW-only one every 25th, as cards do. */
	layout: CardLayout;
	/** Photos per DCIM folder. 1,000 by default, as cameras number them. */
	perFolder?: number;
	/**
	 * A folder of JPEG and RAW pairs to clone, like a few real shots, for numbers closer to a real
	 * card. By default 15 pairs are generated: 33 MP JPEGs and TIFF RAWs with a 1616 px preview.
	 */
	sources?: string;
}

export interface CardFile {
	/** Path inside the card, like `DCIM/100MSDCF/DSC00001.JPG`. */
	name: string;
	kind: 'jpeg' | 'raw';
	/** Which source pair the file is cloned from. */
	source: number;
}

/** The files a card holds, given how many source pairs there are to clone. */
export function cardFiles(card: CardSpec, sources: number): CardFile[] {
	const perFolder = card.perFolder ?? 1000;
	return Array.from({ length: card.count }, (_, n): CardFile[] => {
		const name = `DCIM/${100 + Math.floor(n / perFolder)}MSDCF/DSC${String(n + 1).padStart(5, '0')}`;
		const source = n % sources;
		// These two never fall on the same frame, so every photo has at least one file.
		const jpeg = card.layout === 'jpeg' || (card.layout === 'paired' && n % 25 !== 12);
		const raw = card.layout === 'raw' || (card.layout === 'paired' && n % 20 !== 19);
		return [
			...(jpeg ? [{ name: `${name}.JPG`, kind: 'jpeg' as const, source }] : []),
			...(raw ? [{ name: `${name}.ARW`, kind: 'raw' as const, source }] : [])
		];
	}).flat();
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

/** A camera-size JPEG with sensor-like noise, so decoding it costs what a real one does. */
function cameraPicture(label: string): Promise<Buffer> {
	const [width, height] = [7008, 4672];
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<text x="50%" y="50%" font-family="Helvetica, Arial, sans-serif" font-size="${height / 8}"
			fill="white" text-anchor="middle" dominant-baseline="middle">${escapeXml(label)}</text>
	</svg>`;
	const noise = { type: 'gaussian' as const, mean: 110, sigma: 8 };
	return sharp({ create: { width, height, channels: 3, background: '#3a5a7a', noise } })
		.composite([{ input: Buffer.from(svg) }])
		.jpeg({ quality: 90 })
		.toBuffer();
}

const extension = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();

/** Source pairs for a card: the given folder's pairs, or 15 generated ones in `dir`. */
async function cardSources(card: CardSpec, dir: string): Promise<{ jpeg: string; raw: string }[]> {
	if (card.sources) {
		const names = await readdir(card.sources);
		const byBase = Map.groupBy(names, (name) => name.slice(0, name.lastIndexOf('.')));
		const pairs = [...byBase.values()].flatMap((group) => {
			const jpeg = group.find((name) => jpegExtensions.has(extension(name)));
			const raw = group.find((name) => rawExtensions.has(extension(name)));
			return jpeg && raw
				? [{ jpeg: join(card.sources!, jpeg), raw: join(card.sources!, raw) }]
				: [];
		});
		if (pairs.length === 0) throw new Error(`no JPEG and RAW pairs in ${card.sources}`);
		return pairs;
	}
	await mkdir(dir, { recursive: true });
	return Promise.all(
		Array.from({ length: 15 }, async (_, index) => {
			const label = `SOURCE ${index + 1}`;
			const jpeg = join(dir, `SRC${index}.JPG`);
			const raw = join(dir, `SRC${index}.ARW`);
			await writeFile(jpeg, await cameraPicture(label));
			const preview = await picture(`${label} RAW`, 1616, 1080, '#7a2e2e');
			const thumbnail = await picture('thumb', 160, 107, '#222');
			const tiff = { jpgFromRaw: preview, preview: thumbnail, width: 7008, height: 4672 };
			await writeFile(raw, buildTiffRaw({ ...tiff, make: 'SONY', model: 'ILCE-7M4' }));
			return { jpeg, raw };
		})
	);
}

/** Clones a card's files into `dir`, with generated sources beside it, never inside. */
async function writeCard(dir: string, card: CardSpec): Promise<void> {
	const sources = await cardSources(card, `${dir}-sources`);
	const files = cardFiles(card, sources.length);
	for (const folder of new Set(files.map((file) => dirname(file.name)))) {
		await mkdir(join(dir, folder), { recursive: true });
	}
	for (let start = 0; start < files.length; start += 256) {
		await Promise.all(
			files
				.slice(start, start + 256)
				.map((file) => cloneFile(elementAt(sources, file.source)[file.kind], join(dir, file.name)))
		);
	}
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
		'Orientation#': exif.orientation,
		...(exif.gps && {
			GPSLatitude: Math.abs(exif.gps.latitude),
			GPSLatitudeRef: exif.gps.latitude < 0 ? 'S' : 'N',
			GPSLongitude: Math.abs(exif.gps.longitude),
			GPSLongitudeRef: exif.gps.longitude < 0 ? 'W' : 'E'
		})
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
	if (file.exif)
		await exiftool.write(path, exifTags(file.exif), { writeArgs: ['-overwrite_original'] });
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
	if (spec.card) await writeCard(dir, spec.card);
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
