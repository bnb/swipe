import type { Meta, StoryObj } from '@storybook/svelte-vite';
import type { Decision, DecisionRecord, FolderRecords, ItemMeta } from '../../shared/types.ts';
import { achievements } from '$lib/achievements.ts';
import StatsScreen from './StatsScreen.svelte';

const cameras: ItemMeta[] = [
	{ camera: 'NIKON Z 6', lens: 'NIKKOR Z 50mm f/1.8 S', focalLength: 50, aperture: 1.8, iso: 400 },
	{ camera: 'NIKON Z 6', lens: 'NIKKOR Z 24-70mm f/4 S', focalLength: 35, aperture: 4, iso: 800 },
	{ camera: 'FUJIFILM X-T5', lens: 'XF23mmF1.4 R LM WR', focalLength: 23, aperture: 2, iso: 200 }
];
const cycle: Decision[] = ['hot', 'not', 'not', 'super', 'hot', 'not'];

function folder(path: string, count: number): FolderRecords {
	const decisions: Record<string, DecisionRecord> = {};
	for (let index = 0; index < count; index++) {
		decisions[`dsc_${index}`] = {
			decision: cycle[index % cycle.length],
			at: Date.UTC(2026, 10, 1) + index * 2000,
			ms: 900 + (index % 7) * 250,
			meta: { ...cameras[index % cameras.length], jpegBytes: 9_400_000, rawBytes: 24_800_000 }
		};
	}
	return { path, itemCount: count + 20, decisions };
}

const meta = {
	title: 'Screens/StatsScreen',
	component: StatsScreen,
	args: {
		folders: [folder('/Volumes/Card/Iceland', 240), folder('/Users/me/Pictures/Wedding', 600)],
		current: '/Volumes/Card/Iceland',
		achievements,
		unlocked: { 'first-cull': '2026-11-01', hundred: '2026-11-01', 'first-super': '2026-11-01' },
		onclose: () => undefined
	}
} satisfies Meta<typeof StatsScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ThisFolder: Story = {};

export const Empty: Story = { args: { folders: [], current: undefined, unlocked: {} } };
