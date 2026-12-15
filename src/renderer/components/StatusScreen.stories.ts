import type { Meta, StoryObj } from '@storybook/svelte-vite';
import StatusScreen from './StatusScreen.svelte';

const meta = {
	title: 'States/StatusScreen',
	component: StatusScreen
} satisfies Meta<typeof StatusScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => undefined;

export const Start: Story = {
	args: {
		title: 'Open a folder to start culling',
		detail: 'Or drop one here.',
		actions: [
			{ label: 'Open folder', keys: 'Meta+O', onclick: noop },
			{ label: 'Reopen Iceland 2026', onclick: noop }
		]
	}
};

export const Loading: Story = { args: { title: 'Opening Iceland 2026', busy: true } };

export const Empty: Story = {
	args: {
		title: 'No photos in Downloads',
		detail: 'swipe shows JPEG and RAW files.',
		actions: [{ label: 'Open another folder', keys: 'Meta+O', onclick: noop }]
	}
};

export const FolderError: Story = {
	name: 'Error',
	args: {
		title: "Can't open Card 2",
		detail: "swipe isn't allowed to read this folder. Check its permissions.",
		actions: [{ label: 'Open another folder', keys: 'Meta+O', onclick: noop }]
	}
};

export const Done: Story = {
	args: {
		title: 'All done',
		detail: '212 kept of 640 decided.',
		actions: [
			{ label: 'Export ratings', keys: 'Meta+E', onclick: noop },
			{ label: 'Stats', keys: 'S', onclick: noop }
		]
	}
};
