import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [tailwindcss(), svelte()],
	// Electron ships a current Chromium, so modern syntax like top-level await needs no lowering.
	build: { target: 'esnext' },
	resolve: {
		alias: { $lib: fileURLToPath(new URL('./src/renderer/lib', import.meta.url)) }
	}
});
