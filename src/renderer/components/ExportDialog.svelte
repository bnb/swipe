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
		/** Sidecars an earlier export wrote; with no decisions left, exporting resets them. */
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
					No decisions now. This resets the {exported} sidecar{exported === 1 ? '' : 's'} the last export wrote.
				{:else if count === 0}
					No decisions in this folder yet.
				{:else}
					Writes {count} XMP sidecar{count === 1 ? '' : 's'} next to your photos: super 5 stars, hot 4,
					not rejected. The photos themselves aren't changed.
				{/if}
			</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Dialog.Close>
				{#snippet child({ props })}
					<Button variant="secondary" {...props}>Cancel</Button>
				{/snippet}
			</Dialog.Close>
			<Button disabled={count === 0 && exported === 0} onclick={onconfirm}>Write sidecars</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
