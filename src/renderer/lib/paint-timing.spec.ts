import { fc, it } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { TimingBuffer, type LongAnimationFrame } from './paint-timing.ts';

const event = (startTime: number, duration: number) => ({
	name: 'keydown',
	entryType: 'event',
	startTime,
	duration,
	processingStart: startTime + 1,
	processingEnd: startTime + 2,
	interactionId: 7,
	cancelable: true,
	target: null
});

const script = (sourceFunctionName: string, duration: number) => ({
	sourceURL: 'app://index.js',
	sourceFunctionName,
	invoker: 'FrameRequestCallback',
	duration,
	executionStart: 0,
	window: null
});

const frame = (startTime: number, duration: number, scripts = [script('draw', 40)]) => ({
	name: 'long-animation-frame',
	startTime,
	duration,
	blockingDuration: duration - 50,
	renderStart: startTime + duration - 10,
	styleAndLayoutStart: startTime + duration - 5,
	firstUIEventTimestamp: 0,
	scripts
});

describe('TimingBuffer', () => {
	it('should return only entries that overlap the paint window', () => {
		// Arrange
		const buffer = new TimingBuffer();
		buffer.addEvents([event(0, 16), event(90, 24), event(130, 16), event(200, 16)]);
		buffer.addFrames([frame(40, 55), frame(110, 60), frame(300, 70)]);

		// Act
		const timings = buffer.during(100, 150);

		// Assert
		expect(timings.events.map((entry) => entry.startTime)).toEqual([90, 130]);
		expect(timings.frames.map((entry) => entry.startTime)).toEqual([110]);
	});

	it('should keep only the fields that explain a slow paint', () => {
		// Arrange
		const buffer = new TimingBuffer();
		buffer.addEvents([event(100, 24)]);
		buffer.addFrames([
			frame(100, 80, [script('a', 5), script('b', 30), script('c', 10), script('d', 20)])
		]);

		// Act
		const timings = buffer.during(100, 124);

		// Assert
		expect(timings).toEqual({
			events: [
				{
					name: 'keydown',
					startTime: 100,
					duration: 24,
					processingStart: 101,
					processingEnd: 102,
					interactionId: 7
				}
			],
			frames: [
				{
					startTime: 100,
					duration: 80,
					blockingDuration: 30,
					renderStart: 170,
					styleAndLayoutStart: 175,
					scripts: [
						{
							sourceURL: 'app://index.js',
							sourceFunctionName: 'b',
							invoker: 'FrameRequestCallback',
							duration: 30
						},
						{
							sourceURL: 'app://index.js',
							sourceFunctionName: 'd',
							invoker: 'FrameRequestCallback',
							duration: 20
						},
						{
							sourceURL: 'app://index.js',
							sourceFunctionName: 'c',
							invoker: 'FrameRequestCallback',
							duration: 10
						}
					]
				}
			]
		});
	});

	it.prop([fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 1000 })])(
		'should keep the newest 200 entries of each kind however many arrive',
		(eventCount, frameCount) => {
			// Arrange
			const buffer = new TimingBuffer();
			const frames: LongAnimationFrame[] = Array.from({ length: frameCount }, (_, index) =>
				frame(index, 60)
			);

			// Act
			for (let index = 0; index < eventCount; index++) buffer.addEvents([event(index, 16)]);
			buffer.addFrames(frames);

			// Assert
			const timings = buffer.during(0, 2000);
			expect(timings.events.map((entry) => entry.startTime)).toEqual(
				Array.from(
					{ length: Math.min(eventCount, 200) },
					(_, index) => Math.max(0, eventCount - 200) + index
				)
			);
			expect(timings.frames).toHaveLength(Math.min(frameCount, 200));
			expect(timings.frames.at(-1)?.startTime).toBe(frames.at(-1)?.startTime);
		}
	);
});
