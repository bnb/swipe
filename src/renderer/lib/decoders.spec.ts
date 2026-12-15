import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DecodeRequest, FilesPortMessage } from './decode.worker.ts';
import { decoderPool } from './decoders.ts';

/** Stands in for a decode worker: answers each request on the next tick, failing for "bad" files. */
class FakeWorker extends EventTarget {
	static all: FakeWorker[] = [];
	terminated = false;
	handled: string[] = [];
	ports: MessagePort[] = [];

	constructor() {
		super();
		FakeWorker.all.push(this);
	}

	postMessage(message: DecodeRequest | FilesPortMessage): void {
		if ('port' in message) {
			this.ports.push(message.port);
			return;
		}
		const { id, file } = message;
		const url = 'photo' in file ? file.photo : file.preview;
		this.handled.push(url);
		setTimeout(() => {
			const data = url.includes('bad')
				? { id, error: 'Unreadable' }
				: { id, bitmap: { url, worker: FakeWorker.all.indexOf(this) } };
			this.dispatchEvent(new MessageEvent('message', { data }));
		}, 0);
	}

	terminate(): void {
		this.terminated = true;
	}
}

const request = (photo: string) => ({ file: { photo }, box: { width: 10, height: 10 } });
/** The other ends of the channels the pool handed on, one per worker it gave a port. */
let connected: MessagePort[] = [];
const connect = (port: MessagePort) => void connected.push(port);
const realWorker = globalThis.Worker;

beforeEach(() => {
	FakeWorker.all = [];
	connected = [];
	globalThis.Worker = FakeWorker as unknown as typeof Worker;
});
afterEach(() => {
	globalThis.Worker = realWorker;
	for (const port of [...connected, ...FakeWorker.all.flatMap((worker) => worker.ports)])
		port.close();
});

describe('decoderPool', () => {
	it('should start no workers until the first picture', () => {
		// Act
		decoderPool(2, connect);

		// Assert
		expect(FakeWorker.all).toHaveLength(0);
	});

	it('should spread pictures across its workers and answer each one', async () => {
		// Arrange
		const { decode } = decoderPool(2, connect);

		// Act
		const bitmaps = await Promise.all(['a', 'b', 'c', 'd'].map((url) => decode(request(url))));

		// Assert
		expect(bitmaps.map((bitmap) => (bitmap as unknown as { url: string }).url)).toEqual([
			'a',
			'b',
			'c',
			'd'
		]);
		expect(FakeWorker.all.map((worker) => worker.handled)).toEqual([
			['a', 'c'],
			['b', 'd']
		]);
	});

	it('should turn a worker error into a rejection', async () => {
		// Arrange
		const { decode } = decoderPool(1, connect);

		// Act and assert
		await expect(decode(request('bad'))).rejects.toThrow('Unreadable');
	});

	it('should replace an idle worker once it has decoded its share', async () => {
		// Arrange
		const { decode } = decoderPool(1, connect, 2);
		await decode(request('a'));
		await decode(request('b'));

		// Act
		await decode(request('c'));

		// Assert
		expect(FakeWorker.all).toHaveLength(2);
		expect(FakeWorker.all[0]?.terminated).toBe(true);
		expect(FakeWorker.all[1]?.handled).toEqual(['c']);
	});

	it('should never retire a worker with pictures in flight', async () => {
		// Arrange
		const { decode } = decoderPool(1, connect, 1);

		// Act
		const both = Promise.all([decode(request('a')), decode(request('b'))]);

		// Assert
		await expect(both).resolves.toHaveLength(2);
		expect(FakeWorker.all).toHaveLength(1);
		expect(FakeWorker.all[0]?.terminated).toBe(false);
	});

	it('should give each worker it hires a port, and hand on the other end', async () => {
		// Arrange
		const { decode } = decoderPool(2, connect, 1);

		// Act: the third picture retires a worker and hires another.
		await Promise.all([decode(request('a')), decode(request('b'))]);
		await decode(request('c'));

		// Assert
		expect(FakeWorker.all.map((worker) => worker.ports.length)).toEqual([1, 1, 1]);
		expect(connected).toHaveLength(3);
	});

	it('should give every worker a new port when asked to reconnect', async () => {
		// Arrange
		const pool = decoderPool(2, connect);
		pool.reconnect();
		await pool.decode(request('a'));

		// Act
		pool.reconnect();

		// Assert: none before the workers started, then one more each.
		expect(FakeWorker.all.map((worker) => worker.ports.length)).toEqual([2, 2]);
		expect(connected).toHaveLength(4);
	});
});
