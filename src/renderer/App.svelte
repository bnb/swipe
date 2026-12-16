<script lang="ts">
	import { onMount } from 'svelte';
	import type { Stats } from '../shared/stats.ts';
	import type { Decision, Filter, MenuAction } from '../shared/types.ts';
	import { Toaster } from '$lib/components/ui/sonner/index.ts';
	import { achievements } from '$lib/achievements.ts';
	import type { Culler } from '$lib/culler.svelte.ts';
	import { emptyFilterTitle, windowTitle } from '$lib/format.ts';
	import { exposeHarness } from '$lib/harness.ts';
	import { modKey } from '$lib/platform.ts';
	import { toast } from 'svelte-sonner';
	import ExportDialog from './components/ExportDialog.svelte';
	import MoveDialog from './components/MoveDialog.svelte';
	import Hud from './components/Hud.svelte';
	import InfoOverlay from './components/InfoOverlay.svelte';
	import StatsScreen from './components/StatsScreen.svelte';
	import StatusScreen from './components/StatusScreen.svelte';
	import Viewer from './components/Viewer.svelte';

	let { culler }: { culler: Culler } = $props();

	const filters: Filter[] = ['all', 'undecided', 'super', 'hot', 'not'];

	let stats = $state.raw<{ folder?: Stats; all: Stats }>();
	let dragging = $state(false);

	const status = $derived(culler.status);
	const item = $derived(culler.current);
	const decidedCount = $derived(culler.decisions.size);
	const kept = $derived(culler.session.count('hot') + culler.session.count('super'));

	async function toggleStats() {
		if (culler.showStats) {
			culler.showStats = false;
			return;
		}
		stats = await culler.stats();
		culler.showStats = true;
	}

	function openExport() {
		if (culler.folderPath) culler.confirmExport = true;
	}

	function openMove() {
		if (culler.folderPath && !culler.move) void culler.previewMove();
	}

	function run(action: MenuAction) {
		if (action === 'open') void culler.pick();
		else if (action === 'export') openExport();
		else if (action === 'move') openMove();
		else if (action === 'undo-move') {
			if (culler.canUndoMove) void culler.runMove(true);
		}
		else if (action === 'stats') void toggleStats();
		else if (action === 'undo') culler.undo(performance.now());
		else if (action === 'info') culler.showInfo = !culler.showInfo;
		else if (action.startsWith('decide:'))
			culler.choose(action.slice('decide:'.length) as Decision, performance.now());
		else culler.setFilter(action.slice('filter:'.length) as Filter);
	}

	const decisionKeys: Record<string, 'hot' | 'not' | 'super'> = {
		ArrowRight: 'hot',
		ArrowLeft: 'not',
		ArrowUp: 'super'
	};

	function onkeydown(event: KeyboardEvent) {
		if (culler.confirmExport || culler.move) return;
		const mod = event.metaKey || event.ctrlKey;
		const key = event.key.toLowerCase();
		const filter = /^[1-5]$/.test(key) ? filters[Number(key) - 1] : undefined;
		const decision = decisionKeys[event.key];
		if (mod && key === 'o') run('open');
		else if (mod && key === 'e') run('export');
		else if (mod && event.shiftKey && key === 'm') run('move');
		else if (mod && filter) culler.setFilter(filter);
		else if (mod || event.altKey) return;
		else if (key === 'escape') {
			culler.showStats = false;
			culler.showInfo = false;
		} else if (key === 's') void toggleStats();
		else if (culler.showStats) return;
		else if (decision) {
			if (!event.repeat) culler.choose(decision, event.timeStamp);
		} else if (key === ' ') {
			if (!event.repeat) culler.holdRaw(true, event.timeStamp);
		} else if (key === 'i') culler.showInfo = !culler.showInfo;
		else if (key === 'z' || key === 'backspace') culler.undo(event.timeStamp);
		else return;
		event.preventDefault();
	}

	function onkeyup(event: KeyboardEvent) {
		if (event.key === ' ') culler.holdRaw(false, event.timeStamp);
	}

	function ondrop(event: DragEvent) {
		event.preventDefault();
		dragging = false;
		const file = event.dataTransfer?.files[0];
		if (file) void culler.open(culler.api.pathForFile(file));
	}

	async function showNotices() {
		for (const notice of await culler.api.notices()) toast(notice.message);
	}

	onMount(() => {
		if (culler.api.harness) exposeHarness(culler);
		const offMenu = culler.api.onMenu(run);
		const offOpen = culler.api.onOpenPath((path) => void culler.open(path));
		const offChanged = culler.api.onFolderChanged((changes) => culler.folderChanged(changes));
		const offItems = culler.api.onFolderItems((batch) => culler.folderItems(batch));
		const offFiles = culler.api.onFilesReset(() => culler.reconnectFiles());
		void showNotices();
		return () => {
			offMenu();
			offOpen();
			offChanged();
			offItems();
			offFiles();
			culler.cache?.dispose();
		};
	});
</script>

<svelte:window
	{onkeydown}
	{onkeyup}
	onblur={() => culler.holdRaw(false, performance.now())}
	ondragover={(event) => {
		event.preventDefault();
		dragging = true;
	}}
	ondragleave={(event) => {
		if (!event.relatedTarget) dragging = false;
	}}
	{ondrop}
/>

<svelte:head>
	<title>{windowTitle(status.kind === 'ready' ? culler.folderName : undefined)}</title>
</svelte:head>

<main class="relative h-screen w-screen overflow-hidden bg-neutral-950 select-none">
	{#if status.kind === 'start'}
		<StatusScreen
			title="Open a folder to start culling"
			detail="Or drop one here."
			actions={[
				{ label: 'Open folder', keys: `${modKey}+O`, onclick: () => void culler.pick() },
				...(culler.settings.lastFolder
					? [
							{
								label: `Reopen ${culler.settings.lastFolder.split(/[\\/]/).at(-1)}`,
								onclick: () => void culler.open(culler.settings.lastFolder ?? '')
							}
						]
					: [])
			]}
		/>
	{:else if status.kind === 'loading'}
		<StatusScreen title="Opening {culler.folderName}" busy />
	{:else if status.kind === 'error'}
		<StatusScreen
			title="Can't open {culler.folderName}"
			detail={status.reason}
			actions={[{ label: 'Open another folder', keys: `${modKey}+O`, onclick: () => void culler.pick() }]}
		/>
	{:else if culler.items.length === 0}
		<StatusScreen
			title="No photos in {culler.folderName}"
			detail="swipe shows JPEG and RAW files."
			actions={[{ label: 'Open another folder', keys: `${modKey}+O`, onclick: () => void culler.pick() }]}
		/>
	{:else if culler.list.length === 0}
		<StatusScreen
			title={emptyFilterTitle(culler.filter)}
			actions={[
				{ label: 'Show all photos', keys: `${modKey}+1`, onclick: () => culler.setFilter('all') }
			]}
		/>
	{:else}
		<!-- The viewer stays mounted under the done screen, so undo from there draws at once. -->
		<Viewer {culler} />
		{#if culler.done}
			<StatusScreen
				title="All done"
				detail="{kept} kept of {decidedCount} decided."
				actions={[
					{ label: 'Move into folders', keys: `${modKey}+Shift+M`, onclick: openMove },
					{ label: 'Export ratings', keys: `${modKey}+E`, onclick: openExport },
					{ label: 'Stats', keys: 'S', onclick: () => void toggleStats() }
				]}
			/>
		{:else if culler.showInfo && item}
			<InfoOverlay
				{item}
				meta={culler.currentMeta}
				decision={culler.decisions.get(item.id)?.decision}
			/>
		{/if}
	{/if}

	{#if status.kind === 'ready' && culler.list.length > 0}
		<Hud {culler} />
	{/if}

	{#if culler.showStats && stats}
		<StatsScreen
			folder={stats.folder}
			all={stats.all}
			{achievements}
			unlocked={culler.settings.achievements ?? {}}
			onclose={() => (culler.showStats = false)}
		/>
	{/if}

	{#if dragging}
		<div
			class="pointer-events-none absolute inset-3 grid place-items-center rounded-2xl border border-dashed border-white/30 bg-black/60"
		>
			<p class="text-sm text-neutral-200">Drop a folder to open it</p>
		</div>
	{/if}

	<ExportDialog
		bind:open={culler.confirmExport}
		count={decidedCount}
		exported={culler.exported}
		onconfirm={() => void culler.exportRatings()}
	/>
	<MoveDialog
		state={culler.move}
		folders={culler.moveFolders}
		canUndo={culler.canUndoMove}
		onrename={(decision, name) => culler.setMoveFolder(decision, name)}
		onconfirm={() => void culler.runMove()}
		onundo={() => void culler.runMove(true)}
		onclose={() => (culler.move = undefined)}
	/>
	<Toaster position="top-right" offset={{ top: 40, right: 16 }} />
</main>
