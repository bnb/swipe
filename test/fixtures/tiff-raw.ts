// Builds a tiny TIFF-based RAW file (NEF, ARW, DNG and friends share this container) holding
// embedded JPEGs, so tests take the same exiftool path real camera files take. There's no sensor
// data: nothing here decodes it, only the previews matter.

type Entry =
	| { tag: number; type: 2; value: string }
	| { tag: number; type: 1 | 3 | 4; value: number[] };

export interface RawOptions {
	/** Small JPEG in IFD0; exiftool reports it as ThumbnailImage. */
	preview?: Uint8Array;
	/** Large JPEG in a SubIFD; exiftool reports it as JpgFromRaw. */
	jpgFromRaw?: Uint8Array;
	make: string;
	model: string;
	/** Sensor size the file claims. */
	width: number;
	height: number;
	dng?: boolean;
}

const typeSize = { 1: 1, 2: 1, 3: 2, 4: 4 } as const;

function encode(entry: Entry): Uint8Array {
	if (entry.type === 2) return new TextEncoder().encode(`${entry.value}\0`);
	const size = typeSize[entry.type];
	const bytes = new Uint8Array(entry.value.length * size);
	const view = new DataView(bytes.buffer);
	entry.value.forEach((value, index) => {
		if (size === 1) view.setUint8(index, value);
		else if (size === 2) view.setUint16(index * 2, value, true);
		else view.setUint32(index * 4, value, true);
	});
	return bytes;
}

const ifdSize = (count: number) => 2 + count * 12 + 4;

export function buildTiffRaw({
	preview,
	jpgFromRaw,
	make,
	model,
	width,
	height,
	dng
}: RawOptions): Uint8Array {
	const ifd0: Entry[] = [
		{ tag: 0x100, type: 4, value: [width] },
		{ tag: 0x101, type: 4, value: [height] },
		{ tag: 0x103, type: 3, value: [6] },
		{ tag: 0x10f, type: 2, value: make },
		{ tag: 0x110, type: 2, value: model },
		{ tag: 0x14a, type: 4, value: [0] }
	];
	const sub: Entry[] = [
		{ tag: 0xfe, type: 4, value: [0] },
		{ tag: 0x100, type: 4, value: [width] },
		{ tag: 0x101, type: 4, value: [height] }
	];
	if (dng) ifd0.push({ tag: 0xc612, type: 1, value: [1, 4, 0, 0] });
	if (preview)
		ifd0.push(
			{ tag: 0x201, type: 4, value: [0] },
			{ tag: 0x202, type: 4, value: [preview.length] }
		);
	if (jpgFromRaw)
		sub.push(
			{ tag: 0x201, type: 4, value: [0] },
			{ tag: 0x202, type: 4, value: [jpgFromRaw.length] }
		);

	// Lay out: header, IFD0, SubIFD, then every blob too big to sit inside its entry.
	const ifd0At = 8;
	const subAt = ifd0At + ifdSize(ifd0.length);
	let end = subAt + ifdSize(sub.length);
	const blobs: { at: number; bytes: Uint8Array }[] = [];
	const place = (bytes: Uint8Array) => {
		const at = end;
		blobs.push({ at, bytes });
		end += bytes.length + (bytes.length % 2);
		return at;
	};
	const set = (entries: Entry[], tag: number, value: number) => {
		const entry = entries.find((candidate) => candidate.tag === tag);
		if (entry && entry.type !== 2) entry.value = [value];
	};
	set(ifd0, 0x14a, subAt);
	if (preview) set(ifd0, 0x201, place(preview));
	if (jpgFromRaw) set(sub, 0x201, place(jpgFromRaw));
	const encoded = new Map<Entry, Uint8Array>();
	for (const entry of [...ifd0, ...sub]) {
		const bytes = encode(entry);
		encoded.set(entry, bytes);
		if (bytes.length > 4) place(bytes);
	}

	const out = new Uint8Array(end);
	const view = new DataView(out.buffer);
	out.set([0x49, 0x49, 42, 0]);
	view.setUint32(4, ifd0At, true);
	const outOfLine = new Map(blobs.map(({ at, bytes }) => [bytes, at]));
	const writeIfd = (at: number, entries: Entry[]) => {
		const sorted = entries.toSorted((a, b) => a.tag - b.tag);
		view.setUint16(at, sorted.length, true);
		sorted.forEach((entry, index) => {
			const offset = at + 2 + index * 12;
			const bytes = encoded.get(entry) ?? new Uint8Array();
			view.setUint16(offset, entry.tag, true);
			view.setUint16(offset + 2, entry.type, true);
			view.setUint32(offset + 4, bytes.length / typeSize[entry.type], true);
			if (bytes.length <= 4) out.set(bytes, offset + 8);
			else view.setUint32(offset + 8, outOfLine.get(bytes) ?? 0, true);
		});
		view.setUint32(at + 2 + sorted.length * 12, 0, true);
	};
	writeIfd(ifd0At, ifd0);
	writeIfd(subAt, sub);
	for (const { at, bytes } of blobs) out.set(bytes, at);
	return out;
}
