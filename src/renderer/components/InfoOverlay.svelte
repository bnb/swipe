<script lang="ts">
	import type { Decision, Item, ItemMeta } from '../../shared/types.ts';
	import { decisionLabel, formatBytes, formatCaptured } from '$lib/format.ts';

	let {
		item,
		meta,
		decision
	}: { item: Item; meta: ItemMeta | undefined; decision: Decision | undefined } = $props();

	const exposure = $derived(
		[
			meta?.focalLength !== undefined && `${Math.round(meta.focalLength)} mm`,
			meta?.aperture !== undefined && `f/${meta.aperture}`,
			meta?.shutter && `${meta.shutter} s`,
			meta?.iso !== undefined && `ISO ${meta.iso}`
		]
			.filter(Boolean)
			.join(' · ')
	);

	const rows = $derived(
		[
			['Files', [item.jpeg, item.raw].filter(Boolean).join(' + ')],
			['Camera', meta?.camera],
			['Lens', meta?.lens],
			['Exposure', exposure],
			['Captured', meta?.capturedAt && formatCaptured(meta.capturedAt)],
			['Dimensions', meta?.width && meta.height ? `${meta.width} × ${meta.height}` : undefined],
			['JPEG size', meta?.jpegBytes !== undefined ? formatBytes(meta.jpegBytes) : undefined],
			['RAW size', meta?.rawBytes !== undefined ? formatBytes(meta.rawBytes) : undefined],
			['Decision', decision ? decisionLabel[decision] : 'Undecided']
		].filter((row): row is [string, string] => Boolean(row[1]))
	);
</script>

<!-- Bottom left and narrow, so it never sits over the middle of the frame. -->
<aside
	aria-label="Photo info"
	class="absolute bottom-5 left-5 max-w-80 rounded-lg bg-black/70 px-4 py-3 text-xs leading-5 text-neutral-200 backdrop-blur-sm"
>
	<dl class="grid grid-cols-[auto_1fr] gap-x-4">
		{#each rows as [label, value] (label)}
			<dt class="text-neutral-400">{label}</dt>
			<dd class="truncate" title={value}>{value}</dd>
		{/each}
	</dl>
</aside>

