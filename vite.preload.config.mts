import { defineConfig } from 'vite';
import { chromeTarget } from './vite.targets.mts';

export default defineConfig(({ mode }) => ({
	build: {
		target: chromeTarget,
		// An inline map would ship inside preload.cjs, so production writes a .map file the packager strips.
		sourcemap: mode === 'production' ? true : 'inline'
	}
}));
