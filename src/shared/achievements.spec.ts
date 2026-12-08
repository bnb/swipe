import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { metricNames, newlyUnlocked, type Achievement, type Metrics } from './achievements.ts';

const directory = join(import.meta.dirname, '../../achievements');

describe('newlyUnlocked', () => {
	it('should unlock an achievement once its threshold is reached', () => {
		// Arrange
		const hundred = achievement('hundred', [{ metric: 'totalCulls', atLeast: 100 }]);

		// Act
		const before = newlyUnlocked([hundred], metrics({ totalCulls: 99 }), {});
		const after = newlyUnlocked([hundred], metrics({ totalCulls: 100 }), {});

		// Assert
		expect(before).toEqual([]);
		expect(after).toEqual([hundred]);
	});

	it('should not unlock an achievement twice', () => {
		// Arrange
		const first = achievement('first-cull', [{ metric: 'totalCulls', atLeast: 1 }]);

		// Act
		const unlocked = newlyUnlocked([first], metrics({ totalCulls: 5 }), {
			'first-cull': '2026-11-01'
		});

		// Assert
		expect(unlocked).toEqual([]);
	});

	it('should need every condition to hold at once', () => {
		// Arrange
		const decisive = achievement('decisive', [
			{ metric: 'sessionCulls', atLeast: 100 },
			{ metric: 'sessionUndoRate', atMost: 0.02 }
		]);

		// Act
		const sloppy = newlyUnlocked(
			[decisive],
			metrics({ sessionCulls: 120, sessionUndoRate: 0.1 }),
			{}
		);
		const clean = newlyUnlocked(
			[decisive],
			metrics({ sessionCulls: 120, sessionUndoRate: 0.01 }),
			{}
		);

		// Assert
		expect(sloppy).toEqual([]);
		expect(clean).toEqual([decisive]);
	});
});

describe('achievements.json', () => {
	it('should match its schema', async () => {
		// Arrange
		const schema = (await readJson('schema.json')) as object;
		const validate = new Ajv2020({ allErrors: true }).compile(schema);

		// Act
		const valid = validate(await readJson('achievements.json'));

		// Assert
		expect(validate.errors ?? []).toEqual([]);
		expect(valid).toBe(true);
	});

	it('should give every achievement its own id', async () => {
		// Act
		const { achievements } = (await readJson('achievements.json')) as {
			achievements: Achievement[];
		};

		// Assert
		const ids = achievements.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('should offer the schema exactly the metrics the app computes', async () => {
		// Arrange
		const schema = (await readJson('schema.json')) as {
			properties: {
				achievements: {
					items: {
						properties: { when: { items: { properties: { metric: { enum: string[] } } } } };
					};
				};
			};
		};

		// Act
		const offered =
			schema.properties.achievements.items.properties.when.items.properties.metric.enum;

		// Assert
		expect(offered.toSorted()).toEqual([...metricNames].toSorted());
	});
});

// Helpers

function achievement(id: string, when: Achievement['when']): Achievement {
	return { id, title: id, description: id, when };
}

function metrics(values: Partial<Metrics>): Metrics {
	return { ...Object.fromEntries(metricNames.map((name) => [name, 0])), ...values } as Metrics;
}

async function readJson(file: string): Promise<unknown> {
	return JSON.parse(await readFile(join(directory, file), 'utf8'));
}
