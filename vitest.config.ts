import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
		environment: 'node',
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
			// Just under the lowest of repeated runs (99.77, 97.05, 99.56, 100); the watcher tests reach a
			// few branches only when file events arrive in a given order.
			thresholds: { statements: 99.7, branches: 97, functions: 99.5, lines: 99.9 }
		}
	}
});
