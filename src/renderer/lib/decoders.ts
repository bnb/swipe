import type { DecodeRequest, DecodeResponse, FilesPortMessage } from './decode.worker.ts';

export type Decode = (request: Omit<DecodeRequest, 'id'>) => Promise<ImageBitmap>;

export interface DecoderPool {
	decode: Decode;
	/** Gives every worker a new port, once the folder index process behind the old ones ended. */
	reconnect(): void;
}

interface Decoder {
	worker: Worker;
	pending: number;
	served: number;
}

/**
 * Decodes in a few workers, each request going to the one with the fewest in flight. The pool
 * starts on first use and lasts as long as the window. Each worker reads pictures over a channel
 * of its own to the folder index process; `connect` hands the other end on to it. A worker is
 * replaced after `retireAfter` pictures: a worker collects garbage too rarely to give back the
 * bytes of the photos it read, and ending it is the one release that's certain.
 */
export function decoderPool(
	size: number,
	connect: (port: MessagePort) => void,
	retireAfter = 8
): DecoderPool {
	let decoders: Decoder[] | undefined;
	const waiting = new Map<
		number,
		{ resolve: (bitmap: ImageBitmap) => void; reject: (error: Error) => void }
	>();
	let next = 0;
	const link = (worker: Worker) => {
		const { port1, port2 } = new MessageChannel();
		worker.postMessage({ port: port1 } satisfies FilesPortMessage, [port1]);
		connect(port2);
	};
	const hire = (decoder: Decoder) => {
		const worker = new Worker(new URL('decode.worker.ts', import.meta.url), { type: 'module' });
		worker.addEventListener('message', (event: MessageEvent<DecodeResponse>) => {
			decoder.pending--;
			const { id } = event.data;
			const handlers = waiting.get(id);
			waiting.delete(id);
			if ('bitmap' in event.data) handlers?.resolve(event.data.bitmap);
			else handlers?.reject(new Error(event.data.error));
		});
		link(worker);
		Object.assign(decoder, { worker, pending: 0, served: 0 });
	};
	const start = () =>
		Array.from({ length: size }, () => {
			const decoder = { pending: 0, served: 0 } as Decoder;
			hire(decoder);
			return decoder;
		});
	const decode: Decode = (request) => {
		decoders ??= start();
		const decoder = decoders.reduce((least, other) =>
			other.pending < least.pending ? other : least
		);
		// Retire only an idle worker, so nothing in flight is lost.
		if (decoder.served >= retireAfter && decoder.pending === 0) {
			decoder.worker.terminate();
			hire(decoder);
		}
		const id = ++next;
		decoder.pending++;
		decoder.served++;
		return new Promise((resolve, reject) => {
			waiting.set(id, { resolve, reject });
			decoder.worker.postMessage({ ...request, id } satisfies DecodeRequest);
		});
	};
	return { decode, reconnect: () => decoders?.forEach(({ worker }) => link(worker)) };
}
