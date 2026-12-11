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
			// Just under the lowest of three runs (99.88, 98.29, 99.76, 100). The watcher tests reach a few
			// branches only when file events arrive in a given order, so watch for a run that dips.
			thresholds: { statements: 99.87, branches: 98.3, functions: 99.75, lines: 99.92 }
		}
	}
});
