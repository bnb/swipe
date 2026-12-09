import type { DecodeRequest, DecodeResponse } from './decode.worker.ts';

export type Decode = (request: Omit<DecodeRequest, 'id'>) => Promise<ImageBitmap>;

/**
 * Decodes in a few workers, each request going to the one with the fewest in flight. The pool
 * starts on first use and lasts as long as the window.
 */
export function decoderPool(size: number): Decode {
	let workers: { worker: Worker; pending: number }[] | undefined;
	const waiting = new Map<
		number,
		{ resolve: (bitmap: ImageBitmap) => void; reject: (error: Error) => void }
	>();
	let next = 0;
	const start = () =>
		Array.from({ length: size }, () => {
			const entry = {
				worker: new Worker(new URL('decode.worker.ts', import.meta.url), { type: 'module' }),
				pending: 0
			};
			entry.worker.addEventListener('message', (event: MessageEvent<DecodeResponse>) => {
				entry.pending--;
				const { id } = event.data;
				const handlers = waiting.get(id);
				waiting.delete(id);
				if ('bitmap' in event.data) handlers?.resolve(event.data.bitmap);
				else handlers?.reject(new Error(event.data.error));
			});
			return entry;
		});
	return (request) => {
		workers ??= start();
		const entry = workers.reduce((least, other) => (other.pending < least.pending ? other : least));
		const id = ++next;
		entry.pending++;
		return new Promise((resolve, reject) => {
			waiting.set(id, { resolve, reject });
			entry.worker.postMessage({ ...request, id } satisfies DecodeRequest);
		});
	};
}
