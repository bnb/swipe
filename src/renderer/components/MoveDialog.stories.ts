import type { Meta, StoryObj } from '@storybook/svelte-vite';
import { defaultMoveFolders } from '../../shared/move-plan.ts';
import MoveDialog from './MoveDialog.svelte';

const noop = () => undefined;

const meta = {
	title: 'Screens/MoveDialog',
	component: MoveDialog,
	args: {
		folders: defaultMoveFolders,
		canUndo: true,
		onrename: noop,
		onconfirm: noop,
		onundo: noop,
		onclose: noop,
		state: {
			step: 'plan',
			preview: {
				summary: {
					super: { photos: 12, bytes: 410_000_000 },
					hot: { photos: 86, bytes: 2_950_000_000 },
					not: { photos: 301, bytes: 10_400_000_000 }
				},
				skipped: [
					{
						name: 'DSC_0001',
						reason: 'Another photo with this name is going to keep/DCIM/100MSDCF'
					}
				],
				inPlace: 0,
				undecided: 41,
				folders: defaultMoveFolders
			}
		}
	}
} satisfies Meta<typeof MoveDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Plan: Story = {};

export const InvalidName: Story = {
	args: { folders: { ...defaultMoveFolders, hot: 'keep/picks' } }
};

export const Moving: Story = {
	args: { state: { step: 'moving', done: 143, total: 399, undo: false } }
};

export const Result: Story = {
	args: {
		state: {
			step: 'result',
			undo: false,
			result: {
				moved: 397,
				skipped: [
					{ name: 'DSC_0412', reason: 'DSC_0412.NEF is already in keep' },
					{ name: 'DSC_0415', reason: 'The disk is full' },
					{ name: 'DSC_0420', reason: 'DSC_0420.ARW changed. Move again to include it.' }
				],
				folder: {
					path: '/Volumes/Card',
					items: [],
					decisions: {
						ids: [],
						decisions: new Uint8Array(),
						at: new Float64Array(),
						ms: new Float64Array()
					},
					exported: 397,
					canUndoMove: true,
					complete: true
				}
			}
		}
	}
};
