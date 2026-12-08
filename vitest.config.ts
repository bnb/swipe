import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
		environment: 'node',
		coverage: {
			provider: 'v8',
			// UI and Electron wiring are exercised by the Playwright harness, not unit tests.
			include: ['src/shared/**/*.ts', 'src/main/**/*.ts', 'src/renderer/lib/format.ts'],
			exclude: ['src/main/main.ts', 'src/shared/types.ts', 'src/shared/harness.ts', '**/*.spec.ts'],
			// Just under the measured numbers (99.63, 96.65, 99.52, 100), so coverage can only go up.
			thresholds: { statements: 99.6, branches: 96.6, functions: 99.5, lines: 99.9 }
		}
	}
});
