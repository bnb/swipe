import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFsLogs } from 'evlog/fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { emit, initLog } from './log.ts';

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'swipe-log-'));
	vi.spyOn(console, 'log').mockImplementation(() => undefined);
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
	initLog(dir, true);
});

afterAll(async () => {
	vi.restoreAllMocks();
	await rm(dir, { recursive: true, force: true });
});

describe('emit', () => {
	it('should write one wide event with its grouped fields', async () => {
		// Act
		emit({ folder: { action: 'open', items: 12 } });

		// Assert
		await vi.waitFor(async () =>
			expect(await events()).toContainEqual(
				expect.objectContaining({ folder: { action: 'open', items: 12 } })
			)
		);
	});

	it('should tag events from a packaged app as production', async () => {
		// Assert
		await vi.waitFor(async () =>
			expect((await events()).every((event) => event.environment === 'production')).toBe(true)
		);
	});

	it('should record errors at error level', async () => {
		// Act
		emit({ store: { file: 'settings.json' } }, new Error('disk full'));
		emit({ export: { failed: 1 } }, 'not an Error');

		// Assert
		await vi.waitFor(async () => {
			const errors = (await events()).filter((event) => event.level === 'error');
			expect(errors).toHaveLength(2);
		});
	});
});

// Helpers

async function events() {
	const all = [];
	for await (const event of readFsLogs({ dir })) all.push(event);
	return all;
}
