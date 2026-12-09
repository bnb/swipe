// Fetches, decodes and scales pictures, so a 33 MP camera JPEG holds this thread and never the
// one that draws. Scaling is most of the cost: on the main thread it held frames for 80 to 90 ms.
import { fit, orient, quarterTurn, type Size } from './fit.ts';

export interface DecodeRequest {
	id: number;
	url: string;
	/** The picture's size as displayed, when known, so it can be decoded straight to the box. */
	size?: Partial<Size>;
	/** An EXIF orientation to turn the picture by, one it doesn't carry itself. */
	orientation?: number;
	box: Size;
}

export type DecodeResponse = { id: number; bitmap: ImageBitmap } | { id: number; error: string };

/** Width and height swapped by a quarter turn, from stored to displayed or back. */
const turned = ({ width, height }: Size, orientation?: number): Size =>
	quarterTurn(orientation) ? { width: height, height: width } : { width, height };

async function decode({ url, size, orientation, box }: DecodeRequest): Promise<ImageBitmap> {
	const response = await fetch(url);
	if (!response.ok) throw new Error('Unreadable');
	const type = response.headers.get('content-type') ?? 'image/jpeg';
	const data = await response.arrayBuffer();
	// Everything here is released by hand: a worker collects garbage rarely, and the bytes of
	// every photo it read would otherwise pile up, in the worker or as Blobs in the main process.
	const decoder = new ImageDecoder({
		data,
		type,
		transfer: [data],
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
self.addEventListener('message', (event: MessageEvent<DecodeRequest>) => {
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
