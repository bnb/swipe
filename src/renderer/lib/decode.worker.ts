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
	const blob = await response.blob();
	if (size?.width && size.height) return createImageBitmap(blob, fit(size, box));
	// Size unknown: decode first, then scale from the decoded size.
	const full = await createImageBitmap(blob);
	const options = fit(full, box);
	if (options.resizeWidth === full.width && options.resizeHeight === full.height) return full;
	const scaled = await createImageBitmap(full, options);
	full.close();
	return scaled;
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
