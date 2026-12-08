import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'e2e',
	globalSetup: './e2e/build.ts',
	timeout: 180_000,
	reporter: [['list']]
});
