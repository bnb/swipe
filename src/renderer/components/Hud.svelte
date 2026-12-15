<script lang="ts">
	import type { Culler } from '$lib/culler.svelte.ts';
	import { filterLabel } from '$lib/format.ts';

	let { culler }: { culler: Culler } = $props();

	/** How long the counters stay up after the last key, so a pause clears the screen. */
	const visibleMs = 2500;

	let active = $state(false);
	let flourish = $state(0);

	const decided = $derived(culler.session.count('listed'));
	const progress = $derived(culler.list.length === 0 ? 0 : decided / culler.list.length);
	const position = $derived(Math.min(culler.cursor + 1, culler.list.length));
	// "+" while the folder is still being listed.
	const total = $derived(`${culler.list.length}${culler.complete ? "" : "+"}`);
	const showHint = $derived(culler.settings?.hintSeen === false);
	const counters = $derived(
		[
			culler.streak > 1 && `${culler.streak} without an undo`,
			culler.pace > 0 && `${Math.round(culler.pace)}/min`,
			`${position} of ${total}`
		]
			.filter(Boolean)
			.join(' · ')
	);

	$effect(() => {
		const supers = culler.supers;
		if (supers === 0) return;
		// Like the counters, the glow starts once the next photo is on screen.
		let live = true;
		culler.whenPainted(() => {
			if (live) flourish = supers;
		});
		return () => {
			live = false;
		};
	});

	$effect(() => {
		if (culler.lastActive === 0) return;
		// Showing the counters waits for the next photo to be on screen: their first appearance
		// costs a layer and fresh glyphs, which would otherwise land on that frame.
		let live = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		culler.whenPainted(() => {
			if (!live) return;
			active = true;
			timer = setTimeout(() => (active = false), visibleMs);
		});
		return () => {
			live = false;
			clearTimeout(timer);
		};
	});
</script>

{#key flourish}
	{#if flourish > 0}
		<div class="flourish pointer-events-none absolute inset-0" aria-hidden="true"></div>
	{/if}
{/key}

{#if culler.filter !== 'all'}
	<p
		class="absolute top-3 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs whitespace-nowrap text-neutral-300"
	>
		{filterLabel[culler.filter]} · {position} of {total}
	</p>
{/if}

<!-- Screen readers misread a bare arrow, so they get its name instead. -->
{#snippet arrow(glyph: string, name: string)}
	<span aria-hidden="true">{glyph}</span><span class="sr-only">{name}</span>
{/snippet}

{#if showHint}
	<p
		class="absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs tracking-wide whitespace-nowrap text-neutral-300"
	>
		{@render arrow('→', 'Right arrow')} keep · {@render arrow('←', 'Left arrow')} reject ·
		{@render arrow('↑', 'Up arrow')} super · hold Space for RAW · I info · Z undo
	</p>
{/if}

<p
	class="counters absolute right-5 bottom-4 rounded-full bg-black/60 px-3 py-1 text-xs whitespace-nowrap text-neutral-300 tabular-nums"
	class:active
	aria-live="off"
>
	{counters}
</p>

<div
	class="absolute inset-x-0 bottom-0 h-0.5 bg-white/5"
	role="progressbar"
	aria-label="Photos decided"
	aria-valuemin={0}
	aria-valuemax={culler.list.length}
	aria-valuenow={decided}
>
	<div class="h-full origin-left bg-white/40" style:transform="scaleX({progress})"></div>
</div>

<style>
	.counters {
		opacity: 0;
		transition: opacity 400ms ease-out;
	}

	.counters.active {
		opacity: 1;
		transition-duration: 100ms;
	}

	/* A gradient, not a blurred shadow: it draws in a fraction of the time on a full screen. */
	.flourish {
		background: radial-gradient(ellipse at center, transparent 55%, rgb(250 204 21 / 0.28) 100%);
		will-change: opacity;
		animation: flourish 600ms ease-out both;
	}

	@keyframes flourish {
		from {
			opacity: 1;
		}
		to {
			opacity: 0;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.flourish {
			animation-duration: 1ms;
		}
	}
</style>
