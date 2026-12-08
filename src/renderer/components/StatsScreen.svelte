<script lang="ts">
	import type { Achievement } from '../../shared/achievements.ts';
	import { computeStats, type Breakdown } from '../../shared/stats.ts';
	import type { FolderRecords } from '../../shared/types.ts';
	import * as ToggleGroup from '$lib/components/ui/toggle-group/index.ts';
	import { Button } from '$lib/components/ui/button/index.ts';
	import { decisionLabel, formatBytes, formatDuration, formatPercent } from '$lib/format.ts';

	let {
		folders,
		current,
		achievements,
		unlocked,
		onclose
	}: {
		folders: FolderRecords[];
		/** Path of the open folder, if any, for the "This folder" scope. */
		current: string | undefined;
		achievements: Achievement[];
		unlocked: Record<string, string>;
		onclose: () => void;
	} = $props();

	let scope = $state<'folder' | 'all'>('all');
	$effect.pre(() => {
		if (current) scope = 'folder';
	});

	const records = $derived(
		folders
			.filter((folder) => scope === 'all' || folder.path === current)
			.flatMap((folder) => Object.values(folder.decisions))
	);
	const stats = $derived(computeStats(records));
	const sections: [keyof typeof stats.by, string][] = [
		['camera', 'Camera'],
		['lens', 'Lens'],
		['focalLength', 'Focal length'],
		['aperture', 'Aperture'],
		['iso', 'ISO']
	];
	const sortedAchievements = $derived(
		achievements.toSorted((a, b) => Number(b.id in unlocked) - Number(a.id in unlocked))
	);
</script>

{#snippet table(rows: Breakdown[], label: string)}
	<section class="min-w-0">
		<h3 class="mb-2 text-xs text-neutral-400">{label}</h3>
		{#if rows.length === 0}
			<p class="text-sm text-neutral-400">No data yet</p>
		{:else}
			<ul class="space-y-1.5">
				{#each rows.slice(0, 8) as row (row.key)}
					<li class="grid grid-cols-[1fr_auto] items-center gap-x-3 text-sm">
						<span class="truncate text-neutral-200" title={row.key}>{row.key}</span>
						<span class="text-neutral-400 tabular-nums">{formatPercent(row.keepRate)} of {row.total}</span>
						<span class="col-span-2 h-1 rounded-full bg-white/10">
							<span
								class="block h-full rounded-full bg-white/50"
								style:width={formatPercent(row.keepRate)}
							></span>
						</span>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

<section
	aria-labelledby="stats-title"
	class="absolute inset-0 overflow-y-auto bg-neutral-950 px-6 pt-12 pb-10 text-neutral-100 sm:px-10"
>
	<div class="mx-auto flex max-w-4xl flex-col gap-10">
		<header class="flex flex-wrap items-center justify-between gap-4">
			<h1 id="stats-title" class="text-lg font-medium">Stats</h1>
			<div class="flex items-center gap-3">
				{#if current}
					<ToggleGroup.Root
						type="single"
						size="sm"
						variant="outline"
						bind:value={() => scope, (value) => value && (scope = value as typeof scope)}
						aria-label="Scope"
					>
						<ToggleGroup.Item value="folder">This folder</ToggleGroup.Item>
						<ToggleGroup.Item value="all">All folders</ToggleGroup.Item>
					</ToggleGroup.Root>
				{/if}
				<Button variant="ghost" size="sm" onclick={onclose}>Close <kbd class="font-sans text-xs font-normal text-neutral-400">esc</kbd></Button>
			</div>
		</header>

		{#if stats.total === 0}
			<p class="text-sm text-neutral-400">Decide on a few photos and numbers show up here.</p>
		{:else}
			<dl class="grid grid-cols-2 gap-6 sm:grid-cols-3 lg:grid-cols-6">
				{#each ['super', 'hot', 'not'] as const as decision (decision)}
					<div>
						<dt class="text-xs text-neutral-400">{decisionLabel[decision]}</dt>
						<dd class="text-2xl tabular-nums">{stats.counts[decision]}</dd>
					</div>
				{/each}
				<div>
					<dt class="text-xs text-neutral-400">Kept</dt>
					<dd class="text-2xl tabular-nums">{formatPercent(stats.keepRate)}</dd>
				</div>
				<div>
					<dt class="text-xs text-neutral-400">Per photo</dt>
					<dd class="text-2xl tabular-nums">
						{stats.medianMs === undefined ? '–' : formatDuration(stats.medianMs)}
					</dd>
				</div>
				<div>
					<dt class="text-xs text-neutral-400">Decided</dt>
					<dd class="text-2xl tabular-nums">{stats.total}</dd>
				</div>
			</dl>

			<section>
				<h2 class="mb-3 text-sm font-medium">Disk</h2>
				<dl class="grid grid-cols-2 gap-6 text-sm sm:grid-cols-4">
					<div>
						<dt class="text-xs text-neutral-400">Kept JPEG</dt>
						<dd class="tabular-nums">{formatBytes(stats.kept.jpeg)}</dd>
					</div>
					<div>
						<dt class="text-xs text-neutral-400">Kept RAW</dt>
						<dd class="tabular-nums">{formatBytes(stats.kept.raw)}</dd>
					</div>
					<div>
						<dt class="text-xs text-neutral-400">Not JPEG</dt>
						<dd class="tabular-nums">{formatBytes(stats.notBytes.jpeg)}</dd>
					</div>
					<div>
						<dt class="text-xs text-neutral-400">Not RAW</dt>
						<dd class="tabular-nums">{formatBytes(stats.notBytes.raw)}</dd>
					</div>
				</dl>
				<p class="mt-3 text-sm text-neutral-400">
					Deleting the not pile would free {formatBytes(stats.notBytes.jpeg + stats.notBytes.raw)}.
				</p>
			</section>

			<section>
				<h2 class="mb-3 text-sm font-medium">Keep rate</h2>
				<div class="grid gap-8 sm:grid-cols-2 lg:grid-cols-3">
					{#each sections as [key, label] (key)}
						{@render table(stats.by[key], label)}
					{/each}
				</div>
			</section>
		{/if}

		<section>
			<h2 class="mb-3 text-sm font-medium">
				Achievements <span class="text-neutral-400 tabular-nums">{Object.keys(unlocked).length} of {achievements.length}</span>
			</h2>
			<ul class="grid gap-3 sm:grid-cols-2">
				{#each sortedAchievements as achievement (achievement.id)}
					{@const earned = achievement.id in unlocked}
					<li class="text-sm text-neutral-400">
						<span class:text-neutral-100={earned}>{achievement.title}</span>
						<span class="block text-xs" class:text-neutral-400={earned}>{achievement.description}</span>
					</li>
				{/each}
			</ul>
		</section>
	</div>
</section>
