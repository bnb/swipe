import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { chromeTarget } from './vite.targets.mts';

export default defineConfig({
	plugins: [tailwindcss(), svelte()],
	build: {
		target: chromeTarget,
		sourcemap: true,
		// No asset becomes a data: URL, so the CSP can stop allowing data:.
		assetsInlineLimit: 0
	},
	resolve: {
		alias: { $lib: fileURLToPath(new URL('./src/renderer/lib', import.meta.url)) }
	}
});
