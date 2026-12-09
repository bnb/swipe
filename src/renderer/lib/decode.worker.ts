// Fetches, decodes and scales pictures, so a 33 MP camera JPEG holds this thread and never the
// one that draws. Scaling is most of the cost: on the main thread it held frames for 80 to 90 ms.
import { fit, type Size } from './fit.ts';

export interface DecodeRequest {
	id: number;
	url: string;
	/** The picture's size, when known, so it can be decoded straight to the box. */
	size?: Partial<Size>;
	box: Size;
}

export type DecodeResponse = { id: number; bitmap: ImageBitmap } | { id: number; error: string };

async function decode({ url, size, box }: DecodeRequest): Promise<ImageBitmap> {
	const response = await fetch(url);
	if (!response.ok) throw new Error('Unreadable');
	const type = response.headers.get('content-type') ?? 'image/jpeg';
	const data = await response.arrayBuffer();
	// Everything here is released by hand: a worker collects garbage rarely, and the bytes of
	// every photo it read would otherwise pile up, in the worker or as Blobs in the main process.
	const decoder = new ImageDecoder({ data, type, transfer: [data], ...desired(size, box) });
	try {
		const { image } = await decoder.decode();
		try {
			const { displayWidth: width, displayHeight: height } = image;
			const { resizeWidth = width, resizeHeight = height } = fit(
				size?.width ? size : { width, height },
				box
			);
			// Drawn on a canvas here, the bitmap comes back on the GPU, so showing it doesn't
			// upload 22 MB in the frame a decision is waiting on.
			const canvas = new OffscreenCanvas(resizeWidth, resizeHeight);
			const context = canvas.getContext('2d');
			if (!context) throw new Error('No canvas to decode into');
			context.imageSmoothingQuality = 'high';
			context.drawImage(image, 0, 0, resizeWidth, resizeHeight);
			return canvas.transferToImageBitmap();
		} finally {
			image.close();
		}
	} finally {
		decoder.close();
	}
}

/** Asks the decoder for the box size, so a JPEG can scale while it decodes. */
function desired(size: Partial<Size> | undefined, box: Size) {
	const { resizeWidth, resizeHeight } = fit(size ?? {}, box);
	return resizeWidth ? { desiredWidth: resizeWidth, desiredHeight: resizeHeight } : {};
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
