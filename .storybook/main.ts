import type { StorybookConfig } from '@storybook/svelte-vite';

const config: StorybookConfig = {
	stories: ['../src/**/*.stories.ts'],
	addons: ['@storybook/addon-a11y'],
	core: { disableTelemetry: true },
	framework: {
		name: '@storybook/svelte-vite',
		options: { builder: { viteConfigPath: 'vite.renderer.config.mts' } }
	}
};

export default config;
