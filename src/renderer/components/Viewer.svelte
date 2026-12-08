<script lang="ts">
	import { untrack } from 'svelte';
	import type { Culler } from '$lib/culler.svelte.ts';

	let { culler }: { culler: Culler } = $props();

	let canvas = $state<HTMLCanvasElement>();
	let size = $state({ width: 0, height: 0 });

	const item = $derived(culler.current);
	const variant = $derived(culler.variant);
	const slot = $derived.by(() => {
		// Reading version subscribes to loads finishing; the cache itself isn't reactive.
		void culler.version;
		return item && variant ? culler.cache?.get(item.id, variant) : undefined;
	});
	const file = $derived(item && (variant === 'raw' ? item.raw : (item.jpeg ?? item.raw)));

	$effect(() => {
		if (!canvas) return;
		const observer = new ResizeObserver(([entry]) => {
			const box = entry.devicePixelContentBoxSize?.[0];
			size = box
				? { width: box.inlineSize, height: box.blockSize }
				: {
						width: Math.round(entry.contentRect.width * devicePixelRatio),
						height: Math.round(entry.contentRect.height * devicePixelRatio)
					};
		});
		observer.observe(canvas, { box: 'device-pixel-content-box' });
		return () => observer.disconnect();
	});

	$effect(() => {
		const context = canvas?.getContext('2d');
		if (!canvas || !context || size.width === 0) return;
		if (canvas.width !== size.width) canvas.width = size.width;
		if (canvas.height !== size.height) canvas.height = size.height;
		context.clearRect(0, 0, size.width, size.height);
		// What the last draw call put on screen, for the harness to check against the cursor.
		delete canvas.dataset.drawn;
		const id = item?.id;
		if (!id) return;
		if (slot?.state !== 'ready') {
			// A photo that can't be shown is settled too: its note is what the screen shows for it.
			const settled = slot?.state === 'error' || slot?.state === 'missing';
			untrack(() => culler.painted(id, settled));
			return;
		}
		const { bitmap } = slot;
		const scale = Math.min(size.width / bitmap.width, size.height / bitmap.height);
		const width = bitmap.width * scale;
		const height = bitmap.height * scale;
		context.imageSmoothingQuality = 'high';
		context.drawImage(bitmap, (size.width - width) / 2, (size.height - height) / 2, width, height);
		canvas.dataset.drawn = `${id}:${variant}`;
		untrack(() => culler.painted(id, true));
	});
</script>

<div
	class="absolute inset-0"
	role="img"
	aria-label={file ? `${file}${variant === 'raw' && item?.jpeg ? ', RAW preview' : ''}` : 'No photo'}
	data-viewer
	data-id={item?.id}
	data-variant={variant}
	data-state={slot?.state ?? 'none'}
>
	<canvas bind:this={canvas} class="size-full" aria-hidden="true"></canvas>
</div>

{#if item && slot && slot.state !== 'ready'}
	<div class="pointer-events-none absolute inset-0 grid place-items-center">
		{#if slot.state === 'loading'}
			<p class="loading text-sm text-neutral-400">{file}</p>
		{:else if slot.state === 'missing'}
			<p class="text-sm text-neutral-300">No preview in {file}</p>
		{:else}
			<p class="text-sm text-neutral-300">Can't show {file}</p>
		{/if}
	</div>
{/if}

<style>
	/* Only show the name if loading takes long enough to notice, so fast loads don't flash. */
	.loading {
		animation: appear 150ms ease-out 400ms both;
	}

	@keyframes appear {
		from {
			opacity: 0;
		}
	}
</style>
