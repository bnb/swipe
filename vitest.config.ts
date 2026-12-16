import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
		environment: 'node',
		globalSetup: ['test/temp-root.ts'],
		coverage: {
			provider: 'v8',
			// UI and Electron wiring are exercised by the Playwright harness, not unit tests.
			include: [
				'src/shared/**/*.ts',
				'src/main/**/*.ts',
				'src/renderer/lib/decoders.ts',
				'src/renderer/lib/fit.ts',
				'src/renderer/lib/format.ts',
				'src/renderer/lib/images.ts',
				'src/renderer/lib/layers.ts',
				'src/renderer/lib/paint-timing.ts'
			],
			exclude: [
				'src/main/main.ts',
				'src/main/index/worker.ts',
				'src/shared/types.ts',
				'src/shared/harness.ts',
				'**/*.spec.ts'
			],
			// Just under the lowest of three runs (100, 98.47, 100, 100).
			thresholds: { statements: 99.95, branches: 98.45, functions: 99.95, lines: 99.95 }
		}
	}
});
