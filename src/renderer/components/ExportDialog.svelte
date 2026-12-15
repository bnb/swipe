<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog/index.ts';
	import { Button } from '$lib/components/ui/button/index.ts';

	let {
		open = $bindable(false),
		count,
		exported,
		onconfirm
	}: {
		open: boolean;
		count: number;
		/** Sidecars an earlier export wrote; with no decisions left, exporting clears their ratings. */
		exported: number;
		onconfirm: () => void;
	} = $props();
</script>

<Dialog.Root bind:open>
	<Dialog.Content showCloseButton={false}>
		<Dialog.Header>
			<Dialog.Title>Export ratings</Dialog.Title>
			<Dialog.Description>
				{#if count === 0 && exported > 0}
					No photos are decided now. Exporting clears the ratings on {exported} photo{exported === 1
						? ''
						: 's'} from the last export.
				{:else if count === 0}
					Nothing to export yet. Decide on a photo first.
				{:else}
					Saves ratings in XMP sidecars next to {count} photo{count === 1 ? '' : 's'}: 5 stars for
					Super, 4 for Keep, the reject flag for Reject. Your photos aren't changed.
				{/if}
			</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Dialog.Close>
				{#snippet child({ props })}
					<Button variant="secondary" {...props}>Cancel</Button>
				{/snippet}
			</Dialog.Close>
			<Button disabled={count === 0 && exported === 0} onclick={onconfirm}>Export ratings</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
