import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

const harness = join(import.meta.dirname, '../harness');

describe('harness scenarios', () => {
	it('should all match the scenario schema', async () => {
		// Arrange
		const schema = JSON.parse(
			await readFile(join(harness, 'scenario.schema.json'), 'utf8')
		) as object;
		const validate = new Ajv2020({ allErrors: true }).compile(schema);
		const files = (await readdir(join(harness, 'scenarios'))).filter((file) =>
			file.endsWith('.json')
		);

		// Act
		const failures = [];
		for (const file of files) {
			const scenario: unknown = JSON.parse(
				await readFile(join(harness, 'scenarios', file), 'utf8')
			);
			if (!validate(scenario)) failures.push({ file, errors: validate.errors });
		}

		// Assert
		expect(files.length).toBeGreaterThan(0);
		expect(failures).toEqual([]);
	});
});
