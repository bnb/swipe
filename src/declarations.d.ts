/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />
/// <reference types="vite/client" />
import type { SwipeApi } from './shared/types.ts';

declare global {
	interface Window {
		swipe: SwipeApi;
	}
}
