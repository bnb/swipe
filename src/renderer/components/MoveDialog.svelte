<script lang="ts">
	import type {
		Decision,
		MoveFolders,
		MovePreview,
		MoveResult
	} from '../../shared/types.ts';
	import { folderNameProblem, validFolderName } from '../../shared/move-plan.ts';
	import * as Dialog from '$lib/components/ui/dialog/index.ts';
	import { Button } from '$lib/components/ui/button/index.ts';
	import { Input } from '$lib/components/ui/input/index.ts';
	import { Progress } from '$lib/components/ui/progress/index.ts';
	import { decisionLabel, formatBytes, movingLabels, stayPutText } from '$lib/format.ts';

	type State =
		| { step: 'plan'; preview: MovePreview }
		| { step: 'moving'; done: number; total: number; undo: boolean }
		| { step: 'result'; result: MoveResult; undo: boolean };

	let {
		state,
		folders,
		canUndo,
		onrename,
		onconfirm,
		onundo,
		onclose
	}: {
		state: State | undefined;
		folders: MoveFolders;
		canUndo: boolean;
		onrename: (decision: Decision, name: string) => void;
		onconfirm: () => void;
		onundo: () => void;
		onclose: () => void;
	} = $props();

	const decisions: Decision[] = ['super', 'hot', 'not'];
	const total = $derived(
		state?.step === 'plan' ? decisions.reduce((sum, decision) => sum + state.preview.summary[decision].photos, 0) : 0
	);
	const nameProblem = $derived(decisions.map((decision) => folderNameProblem(folders[decision])).find(Boolean));
	const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
</script>

<Dialog.Root open={state !== undefined} onOpenChange={(open) => !open && state?.step !== 'moving' && onclose()}>
	<Dialog.Content showCloseButton={false}>
		{#if state?.step === 'plan'}
			<Dialog.Header>
				<Dialog.Title>Move into folders</Dialog.Title>
				<Dialog.Description>Decided photos move into these folders with their RAWs and sidecars.</Dialog.Description>
			</Dialog.Header>
			<div class="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2 text-sm">
				{#each decisions as decision (decision)}
					<label for="folder-{decision}" class="text-neutral-400">{decisionLabel[decision]}<span class="sr-only"> folder name</span></label>
					<Input
						id="folder-{decision}"
						class="h-8"
						value={folders[decision]}
						aria-invalid={!validFolderName(folders[decision])}
						aria-describedby={validFolderName(folders[decision]) ? undefined : 'folder-hint'}
						onchange={(event) => onrename(decision, event.currentTarget.value.trim())}
					/>
					<span class="text-right text-neutral-300 tabular-nums">
						{plural(state.preview.summary[decision].photos, 'photo')} · {formatBytes(state.preview.summary[decision].bytes)}
					</span>
				{/each}
			</div>
			{#if nameProblem}
				<p id="folder-hint" class="text-destructive text-sm">{nameProblem}</p>
			{/if}
			{@const stayPut = stayPutText(state.preview.undecided, state.preview.inPlace)}
			{#if stayPut}
				<p class="text-sm text-neutral-400">{stayPut}</p>
			{/if}
			{#if state.preview.skipped.length > 0}
				<ul class="max-h-28 overflow-y-auto text-sm text-neutral-300">
					{#each state.preview.skipped as skipped, index (index)}
						<li><span class="text-neutral-100">{skipped.name}</span>: {skipped.reason}</li>
					{/each}
				</ul>
			{/if}
			<Dialog.Footer>
				{#if canUndo}
					<Button variant="ghost" class="sm:mr-auto" onclick={onundo}>Undo move</Button>
				{/if}
				<Button variant="secondary" onclick={onclose}>Cancel</Button>
				<Button disabled={total === 0 || nameProblem !== undefined} onclick={onconfirm}>Move {plural(total, 'photo')}</Button>
			</Dialog.Footer>
		{:else if state?.step === 'moving'}
			<Dialog.Header>
				<Dialog.Title>{movingLabels(state.undo).title}</Dialog.Title>
				<Dialog.Description>{state.done} of {state.total || '…'}</Dialog.Description>
			</Dialog.Header>
			<Progress value={state.done} max={Math.max(1, state.total)} aria-label={movingLabels(state.undo).progress} />
		{:else if state?.step === 'result'}
			<Dialog.Header>
				<Dialog.Title>
					{state.undo ? `Put back ${plural(state.result.moved, 'photo')}` : `Moved ${plural(state.result.moved, 'photo')}`}
				</Dialog.Title>
				{#if state.result.skipped.length > 0}
					<Dialog.Description>{plural(state.result.skipped.length, 'photo')} stayed put:</Dialog.Description>
				{/if}
			</Dialog.Header>
			{#if state.result.skipped.length > 0}
				<ul class="max-h-40 overflow-y-auto text-sm text-neutral-300">
					{#each state.result.skipped as skipped, index (index)}
						<li><span class="text-neutral-100">{skipped.name}</span>: {skipped.reason}</li>
					{/each}
				</ul>
			{/if}
			<Dialog.Footer>
				{#if !state.undo && canUndo && state.result.moved > 0}
					<Button variant="secondary" onclick={onundo}>Undo move</Button>
				{/if}
				<Button onclick={onclose}>Done</Button>
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
