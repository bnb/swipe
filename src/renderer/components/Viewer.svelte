<script lang="ts">
	import { untrack } from 'svelte';
	import type { Culler } from '$lib/culler.svelte.ts';
	import { primaryVariant } from '$lib/images.ts';
	import { Layers } from '$lib/layers.ts';

	let { culler }: { culler: Culler } = $props();

	// The previous, current and next photos, each on its own canvas.
	const count = 3;
	let canvases = $state<HTMLCanvasElement[]>([]);
	let size = $state({ width: 0, height: 0 });
	const layers = new Layers<ImageBitmap>(count);
	/** What each canvas holds, `id:variant`, for the harness and `dataset.drawn`. */
	const keys = new Map<ImageBitmap, string>();

	const item = $derived(culler.current);
	const variant = $derived(culler.variant);
	const slot = $derived.by(() => {
		// Reading version subscribes to loads finishing; the cache itself isn't reactive.
		void culler.version;
		return item && variant ? culler.cache?.get(item.id, variant) : undefined;
	});
	const file = $derived(item && (variant === 'raw' ? item.raw : (item.jpeg ?? item.raw)));

	$effect(() => {
		const [first] = canvases;
		if (!first) return;
		// It watches one canvas, so each call has that canvas's entry.
		const observer = new ResizeObserver(([entry]) => {
			if (!entry) return;
			const box = entry.devicePixelContentBoxSize?.[0];
			size = box
				? { width: box.inlineSize, height: box.blockSize }
				: {
						width: Math.round(entry.contentRect.width * devicePixelRatio),
						height: Math.round(entry.contentRect.height * devicePixelRatio)
					};
		});
		observer.observe(first, { box: 'device-pixel-content-box' });
		return () => observer.disconnect();
	});

	/** Draws `bitmap` centred on one canvas, which marks what it now holds. */
	function draw(layer: number, bitmap: ImageBitmap, key: string): void {
		const canvas = canvases[layer];
		const context = canvas?.getContext('2d');
		if (!canvas || !context) return;
		context.clearRect(0, 0, canvas.width, canvas.height);
		const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
		const width = bitmap.width * scale;
		const height = bitmap.height * scale;
		context.imageSmoothingQuality = 'high';
		context.drawImage(bitmap, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
		canvas.dataset.drawn = key;
	}

	/** The ready pictures a decision or an undo moves to next, most likely first. */
	function neighbours(): { bitmap: ImageBitmap; key: string }[] {
		const { list, cursor, cache } = culler;
		return [list[cursor + 1], list[cursor - 1]].flatMap((near) => {
			if (!near) return [];
			const nearVariant = primaryVariant(near);
			const nearSlot = cache?.get(near.id, nearVariant);
			return nearSlot?.state === 'ready'
				? [{ bitmap: nearSlot.bitmap, key: `${near.id}:${nearVariant}` }]
				: [];
		});
	}

	/** Draws the neighbours onto canvases off screen, in a frame no decision is waiting on. */
	function drawAhead(): void {
		const near = neighbours();
		for (const { layer, picture } of layers.ahead(near.map(({ bitmap }) => bitmap))) {
			draw(layer, picture, near.find(({ bitmap }) => bitmap === picture)?.key ?? '');
		}
	}

	$effect(() => {
		if (canvases.length < count || size.width === 0) return;
		if (canvases.some((canvas) => canvas.width !== size.width || canvas.height !== size.height)) {
			// Resizing clears a canvas, so every layer has to be drawn again.
			for (const canvas of canvases) {
				canvas.width = size.width;
				canvas.height = size.height;
				delete canvas.dataset.drawn;
			}
			layers.clear();
		}
		const id = item?.id;
		if (!id || slot?.state !== 'ready') {
			layers.hide();
			for (const canvas of canvases) delete canvas.dataset.shown;
			// A photo that can't be shown is settled too: its note is what the screen shows for it.
			const settled = slot?.state === 'error' || slot?.state === 'missing';
			if (id) untrack(() => culler.painted(id, settled, false));
			return;
		}
		const { bitmap } = slot;
		const near = untrack(neighbours).map((neighbour) => neighbour.bitmap);
		const { layer, draw: fresh } = layers.show(bitmap, near);
		if (fresh) draw(layer, bitmap, `${id}:${variant}`);
		for (const [index, canvas] of canvases.entries()) canvas.toggleAttribute('data-shown', index === layer);
		untrack(() => {
			culler.painted(id, true, fresh);
			culler.whenPainted(drawAhead);
		});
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
	{#each { length: count }, index (index)}
		<canvas
			bind:this={canvases[index]}
			class="absolute inset-0 size-full opacity-0 will-change-[opacity] data-shown:opacity-100"
			aria-hidden="true"
		></canvas>
	{/each}
</div>

{#if item && slot && slot.state !== 'ready'}
	<div class="pointer-events-none absolute inset-0 grid place-items-center">
		{#if slot.state === 'loading'}
			<p class="loading text-sm text-neutral-400">{file}</p>
		{:else if slot.state === 'missing'}
			<p class="text-sm text-neutral-300">No preview in {file}</p>
		{:else}
			<p class="text-sm text-neutral-300">Can't read {file}. The file may be damaged.</p>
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
