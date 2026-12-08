import type { Meta, StoryObj } from '@storybook/svelte-vite';
import InfoOverlay from './InfoOverlay.svelte';

const meta = {
	title: 'Screens/InfoOverlay',
	component: InfoOverlay,
	args: {
		item: { id: 'dsc_0012', name: 'DSC_0012', jpeg: 'DSC_0012.JPG', raw: 'DSC_0012.NEF' },
		meta: {
			camera: 'NIKON Z 6',
			lens: 'NIKKOR Z 50mm f/1.8 S',
			focalLength: 50,
			aperture: 1.8,
			shutter: '1/250',
			iso: 400,
			capturedAt: '2026-11-01T10:00:00',
			width: 6048,
			height: 4024,
			jpegBytes: 9_412_000,
			rawBytes: 24_830_000
		},
		decision: 'super'
	}
} satisfies Meta<typeof InfoOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Pair: Story = {};

export const RawOnlyUnread: Story = {
	args: {
		item: { id: 'dsc_0013', name: 'DSC_0013', raw: 'DSC_0013.NEF' },
		meta: undefined,
		decision: undefined
	}
};
