import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DecodeRequest } from './decode.worker.ts';
import { decoderPool } from './decoders.ts';

/** Stands in for a decode worker: answers each request on the next tick, failing for "bad" URLs. */
class FakeWorker extends EventTarget {
	static all: FakeWorker[] = [];
	terminated = false;
	handled: string[] = [];

	constructor() {
		super();
		FakeWorker.all.push(this);
	}

	postMessage({ id, url }: DecodeRequest): void {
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

const request = (url: string) => ({ url, box: { width: 10, height: 10 } });
const realWorker = globalThis.Worker;

beforeEach(() => {
	FakeWorker.all = [];
	globalThis.Worker = FakeWorker as unknown as typeof Worker;
});
afterEach(() => {
	globalThis.Worker = realWorker;
});

describe('decoderPool', () => {
	it('should start no workers until the first picture', () => {
		// Act
		decoderPool(2);

		// Assert
		expect(FakeWorker.all).toHaveLength(0);
	});

	it('should spread pictures across its workers and answer each one', async () => {
		// Arrange
		const decode = decoderPool(2);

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
		const decode = decoderPool(1);

		// Act and assert
		await expect(decode(request('bad'))).rejects.toThrow('Unreadable');
	});

	it('should replace an idle worker once it has decoded its share', async () => {
		// Arrange
		const decode = decoderPool(1, 2);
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
		const decode = decoderPool(1, 1);

		// Act
		const both = Promise.all([decode(request('a')), decode(request('b'))]);

		// Assert
		await expect(both).resolves.toHaveLength(2);
		expect(FakeWorker.all).toHaveLength(1);
		expect(FakeWorker.all[0]?.terminated).toBe(false);
	});
});
