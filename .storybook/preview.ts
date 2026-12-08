import type { Preview } from '@storybook/svelte-vite';
import '../src/renderer/app.css';

document.documentElement.classList.add('dark');
document.body.classList.add('bg-neutral-950');

const preview: Preview = {
	parameters: {
		layout: 'fullscreen',
		backgrounds: { disable: true },
		a11y: { test: 'error' }
	}
};

export default preview;
