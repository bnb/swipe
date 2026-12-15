import type { Meta, StoryObj } from '@storybook/svelte-vite';
import type { Culler } from '$lib/culler.svelte.ts';
import type { Slot } from '$lib/images.ts';
import { elementAt } from '../../shared/element-at.ts';
import type { Item } from '../../shared/types.ts';
import Viewer from './Viewer.svelte';

/** A 3:2 photo stand-in, decoded the way the app's workers hand pictures over. */
async function photo(label: string, color: string): Promise<ImageBitmap> {
	const canvas = new OffscreenCanvas(1200, 800);
	const context = canvas.getContext('2d')!;
	context.fillStyle = color;
	context.fillRect(0, 0, 1200, 800);
	context.fillStyle = 'white';
	context.font = '96px sans-serif';
	context.textAlign = 'center';
	context.fillText(label, 600, 420);
	return createImageBitmap(canvas);
}

const list: Item[] = ['DSC00011', 'DSC00012', 'DSC00013'].map((name) => ({
	id: name.toLowerCase(),
	name,
	jpeg: `${name}.JPG`,
	raw: `${name}.ARW`
}));

const ready = await Promise.all(
	['#3a5a7a', '#5a3a7a', '#3a7a5a'].map(async (color, index) => ({
		state: 'ready' as const,
		bitmap: await photo(elementAt(list, index).name, color)
	}))
);

/** Just what the viewer reads from the culler: the photo at the cursor and its neighbours' slots. */
function culler(slot: Slot, variant: 'jpeg' | 'raw' = 'jpeg'): Culler {
	return {
		list,
		cursor: 1,
		current: list[1],
		variant,
		version: 0,
		cache: {
			get: (id: string, wanted: string) =>
				id === elementAt(list, 1).id && wanted === variant
					? slot
					: ready[list.findIndex((item) => item.id === id)]
		},
		painted: () => undefined,
		whenPainted: (work: () => void) => requestAnimationFrame(work)
	} as unknown as Culler;
}

const meta = {
	title: 'Screens/Viewer',
	component: Viewer,
	args: { culler: culler(elementAt(ready, 1)) }
} satisfies Meta<typeof Viewer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

export const Loading: Story = { args: { culler: culler({ state: 'loading' }) } };

export const NoRawPreview: Story = { args: { culler: culler({ state: 'missing' }, 'raw') } };

export const Unreadable: Story = {
	args: { culler: culler({ state: 'error', reason: 'Unreadable' }) }
};
