import { defineConfig } from 'vite';
import { nodeTarget } from './vite.targets.mts';

// Forge already builds each main entry as `[name].cjs` with Node builtins external. Setting
// build.lib here would replace that for both entries, main and the index worker.
export default defineConfig({
	build: { target: nodeTarget, sourcemap: true }
});
