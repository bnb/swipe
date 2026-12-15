// Reads, decodes and scales pictures, so a 33 MP camera JPEG holds this thread and never the one
// that draws. Scaling is most of the cost: on the main thread it held frames for 80 to 90 ms.
import type { FileReply, FileRequest, PictureFile } from '../../shared/types.ts';
import { fit, orient, quarterTurn, type Size } from './fit.ts';

export interface DecodeRequest {
	id: number;
	/** The picture, which the folder index process reads for this worker. */
	file: PictureFile;
	/** The picture's size as displayed, when known, so it can be decoded straight to the box. */
	size?: Partial<Size>;
	/** An EXIF orientation to turn the picture by, one it doesn't carry itself. */
	orientation?: number;
	box: Size;
}

export type DecodeResponse = { id: number; bitmap: ImageBitmap } | { id: number; error: string };

/** A port to the folder index process: the first, or one to a process that replaced it. */
export interface FilesPortMessage {
	port: MessagePort;
}

/** Reads asked of the index process and not answered yet, by id, asked again on a new port. */
const reading = new Map<number, { file: PictureFile; done: (reply: FileReply) => void }>();
let files: MessagePort | undefined;
let nextRead = 0;

/** A picture's bytes, from the index process; a photo never passes through main. */
function read(file: PictureFile): Promise<Uint8Array<ArrayBuffer>> {
	const id = ++nextRead;
	return new Promise((resolve, reject) => {
		reading.set(id, {
			file,
			done: (reply) => ('bytes' in reply ? resolve(reply.bytes) : reject(new Error(reply.error)))
		});
		files?.postMessage({ id, ...file } satisfies FileRequest);
	});
}

function connect(port: MessagePort): void {
	files = port;
	port.addEventListener('message', ({ data }: MessageEvent<FileReply>) => {
		const pending = reading.get(data.id);
		reading.delete(data.id);
		pending?.done(data);
	});
	port.start();
	// What the process before this one never answered is asked of this one.
	for (const [id, { file }] of reading) port.postMessage({ id, ...file } satisfies FileRequest);
}

/** Width and height swapped by a quarter turn, from stored to displayed or back. */
const turned = ({ width, height }: Size, orientation?: number): Size =>
	quarterTurn(orientation) ? { width: height, height: width } : { width, height };

async function decode({ file, size, orientation, box }: DecodeRequest): Promise<ImageBitmap> {
	const data = await read(file);
	// Everything here is released by hand: a worker collects garbage rarely, and the bytes of
	// every photo it read would otherwise pile up, in the worker or as Blobs in the main process.
	const decoder = new ImageDecoder({
		data,
		// Camera JPEGs and the JPEG previews RAWs carry: swipe shows nothing else.
		type: 'image/jpeg',
		transfer: [data.buffer],
		...desired(size, box, orientation)
	});
	try {
		const { image } = await decoder.decode();
		try {
			const { displayWidth, displayHeight } = image;
			const shown = turned({ width: displayWidth, height: displayHeight }, orientation);
			const { resizeWidth = shown.width, resizeHeight = shown.height } = fit(
				size?.width ? size : shown,
				box
			);
			// Drawn on a canvas here, the bitmap comes back on the GPU, so showing it doesn't
			// upload 22 MB in the frame a decision is waiting on.
			const canvas = new OffscreenCanvas(resizeWidth, resizeHeight);
			const context = canvas.getContext('2d');
			if (!context) throw new Error('No canvas to decode into');
			context.imageSmoothingQuality = 'high';
			context.setTransform(...orient(orientation, resizeWidth, resizeHeight));
			const drawn = turned({ width: resizeWidth, height: resizeHeight }, orientation);
			context.drawImage(image, 0, 0, drawn.width, drawn.height);
			return canvas.transferToImageBitmap();
		} finally {
			image.close();
		}
	} finally {
		decoder.close();
	}
}

/** Asks the decoder for the box size as stored, so a JPEG can scale while it decodes. */
function desired(size: Partial<Size> | undefined, box: Size, orientation?: number) {
	const { resizeWidth, resizeHeight } = fit(size ?? {}, box);
	if (!resizeWidth || !resizeHeight) return {};
	const { width, height } = turned({ width: resizeWidth, height: resizeHeight }, orientation);
	return { desiredWidth: width, desiredHeight: height };
}
self.addEventListener('message', (event: MessageEvent<DecodeRequest | FilesPortMessage>) => {
	if ('port' in event.data) return connect(event.data.port);
	const { id } = event.data;
	decode(event.data).then(
		(bitmap) => self.postMessage({ id, bitmap } satisfies DecodeResponse, { transfer: [bitmap] }),
		(error: unknown) =>
			self.postMessage({
				id,
				error: error instanceof Error ? error.message : String(error)
			} satisfies DecodeResponse)
	);
});
