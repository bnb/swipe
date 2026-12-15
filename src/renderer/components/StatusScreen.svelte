<script lang="ts">
	import { Button } from '$lib/components/ui/button/index.ts';
	import { shortcutLabel } from '$lib/format.ts';
	import { isMac } from '$lib/platform.ts';

	export interface Action {
		label: string;
		onclick: () => void;
		/** Shortcut shown next to the label, in aria-keyshortcuts form like "Meta+O". */
		keys?: string;
	}

	let {
		title,
		detail,
		actions = [],
		busy = false
	}: { title: string; detail?: string; actions?: Action[]; busy?: boolean } = $props();
</script>

<section
	class="absolute inset-0 grid place-items-center bg-neutral-950 px-6 text-center"
	aria-busy={busy}
	aria-labelledby="status-title"
>
	<div class="flex max-w-md flex-col items-center gap-3">
		<h1 id="status-title" class="text-lg font-medium text-neutral-100" class:busy>{title}</h1>
		{#if detail}
			<p class="text-sm text-neutral-400">{detail}</p>
		{/if}
		{#if actions.length > 0}
			<div class="mt-3 flex flex-wrap justify-center gap-2">
				{#each actions as action, index (action.label)}
					<Button
						variant={index === 0 ? 'default' : 'secondary'}
						onclick={action.onclick}
						aria-keyshortcuts={action.keys}
					>
						{action.label}
						<!-- The shortcut is in aria-keyshortcuts, so the button's name stays just its label. -->
						{#if action.keys}
							<kbd class="ml-1 font-sans text-xs font-normal" aria-hidden="true">{shortcutLabel(action.keys, isMac)}</kbd>
						{/if}
					</Button>
				{/each}
			</div>
		{/if}
	</div>
</section>

<style>
	/* A slow breathe instead of a spinner; quiet enough to sit through a large folder. */
	.busy {
		animation: breathe 1.6s ease-in-out infinite;
	}

	@keyframes breathe {
		50% {
			opacity: 0.5;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.busy {
			animation: none;
		}
	}
</style>
