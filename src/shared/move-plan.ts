import { own } from './own.ts';
import type { Decision, Decisions, Item, MoveFolders } from './types.ts';
import { sidecarName } from './xmp.ts';

export const defaultMoveFolders: MoveFolders = { super: 'super', hot: 'keep', not: 'reject' };

/**
 * Why a decision folder name won't do, as a one-line hint, or undefined when it's fine. A
 * decision folder is one plain folder name inside the shoot: no paths, nothing hidden.
 */
export function folderNameProblem(name: string): string | undefined {
	if (name.length === 0) return 'Give each folder a name';
	if (name.length > 100) return 'Keep folder names to 100 characters';
	if (/[/\\:]/.test(name)) return "Folder names can't have / \\ or :";
	if (name.startsWith('.')) return "Folder names can't start with a dot";
	return undefined;
}

export const validFolderName = (name: string) => folderNameProblem(name) === undefined;

export interface PlannedFile {
	/** Paths relative to the open folder, `/`-separated. */
	from: string;
	to: string;
	/** Size and mtime when planned; the move refuses the photo if either changed. Unset for a sidecar the move writes itself. */
	bytes?: number;
	mtimeMs?: number;
	/** A sidecar: moved if it's there. A JPEG or RAW that's missing stops the photo moving. */
	optional?: boolean;
}

export interface PlannedMove {
	id: string;
	/** The item's id once moved. */
	newId: string;
	name: string;
	decision: Decision;
	files: PlannedFile[];
}

export interface MovePlan {
	moves: PlannedMove[];
	/** Photos that can't move, like two with the same name headed for one folder. */
	skipped: { name: string; reason: string }[];
	/** Per decision: photos moving and their total size. */
	summary: Record<Decision, { photos: number; bytes: number }>;
	/** Decided photos already in their folder. */
	inPlace: number;
	undecided: number;
}

export interface FileInfo {
	bytes: number;
	mtimeMs: number;
}

/** A plain `/`-separated path inside the folder: not absolute, no `..`, no empty parts. */
const safeRelative = (path: string) =>
	!path.startsWith('/') &&
	!/^[a-z]:/i.test(path) &&
	path.split(/[/\\]/).every((part) => part !== '' && part !== '..' && part !== '.');

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const under = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/**
 * A planned file with every field set, in one order, so the move's checks read one shape. Files
 * given only the fields they had came in four shapes. Unset fields stay out of the journal,
 * which is JSON.
 */
const plannedFile = (
	from: string,
	to: string,
	known: FileInfo | undefined,
	optional: boolean
): PlannedFile => ({
	from,
	to,
	bytes: known?.bytes,
	mtimeMs: known?.mtimeMs,
	optional: optional || undefined
});

/** The file a photo is listed under: its JPEG, else its RAW. */
const primaryOf = (item: Item) => item.jpeg ?? item.raw ?? item.name;

/** The AppleDouble file (`._name`) macOS keeps a file's metadata in on exFAT, FAT and the like. */
const appleDoubleOf = (path: string) => under(dirOf(path), `._${baseOf(path)}`);

/** The folder names from before Keep and Reject, which earlier moves used. */
const earlierMoveFolders: MoveFolders = { super: 'super', hot: 'hot', not: 'not' };

/**
 * The folder names a move in this folder uses, per decision. Photos an earlier move put in a
 * top-level folder, under the saved name or the earlier default, keep that folder, so a second
 * move never splits a decision across two names. Otherwise the saved name counts only when
 * someone chose it: before the rename, every preview saved the earlier defaults.
 */
export function resolveMoveFolders(items: Item[], saved: MoveFolders): MoveFolders {
	// Lower case, as macOS folders ignore case. A photo at the top has no folder.
	const topFolders = new Set(
		items.map((item) => dirOf(primaryOf(item)).toLowerCase().split('/', 1).join(''))
	);
	topFolders.delete('');
	const resolved = { ...defaultMoveFolders };
	for (const decision of ['super', 'hot', 'not'] as const) {
		const chosen = saved[decision];
		const earlier = earlierMoveFolders[decision];
		const inUse = [chosen, earlier].find((name) => topFolders.has(name.toLowerCase()));
		resolved[decision] = inUse ?? (chosen === earlier ? defaultMoveFolders[decision] : chosen);
	}
	return resolved;
}

/**
 * What moving decided photos into their decision's folder would do. Each photo moves whole:
 * JPEG, RAW and sidecars, including the .xmp the move writes first, and their AppleDouble files.
 * Its subfolders come along under the decision folder. Undecided photos and ones already in place
 * stay. Two photos that would land on the same name (folders on macOS ignore
 * case) can't both move, so the later one is skipped. Files already sitting at a target are
 * found when the move runs, which never overwrites.
 */
export function planMoves(
	items: Item[],
	decisions: Decisions,
	folders: MoveFolders,
	info: (path: string) => FileInfo | undefined
): MovePlan {
	const plan: MovePlan = {
		moves: [],
		skipped: [],
		summary: {
			super: { photos: 0, bytes: 0 },
			hot: { photos: 0, bytes: 0 },
			not: { photos: 0, bytes: 0 }
		},
		inPlace: 0,
		undecided: 0
	};
	const taken = new Set<string>();
	const decisionFolders = new Set(Object.values(folders));
	for (const item of items) {
		const decision = own(decisions, item.id)?.decision;
		if (!decision) {
			plan.undecided++;
			continue;
		}
		const primary = primaryOf(item);
		const target = folders[decision];
		// A photo keeps its subfolders under the decision folder, so same-named photos from two
		// card folders both move. One already in a decision folder swaps only that first part.
		// split always gives at least one part, so first is never the default.
		const [first = '', ...rest] = dirOf(primary).split('/');
		if (first === target) {
			plan.inPlace++;
			continue;
		}
		const sub = decisionFolders.has(first) ? rest.join('/') : dirOf(primary);
		const into = sub ? `${target}/${sub}` : target;
		// One entry per file, ignoring case like macOS folders do: an existing DSC_1.XMP is the
		// sidecar export writes as DSC_1.xmp, and listing it twice would collide with itself.
		const byName = new Map<string, string>();
		for (const path of [item.jpeg, item.raw, ...(item.sidecars ?? []), sidecarName(item)]) {
			if (path !== undefined && !byName.has(path.toLowerCase()))
				byName.set(path.toLowerCase(), path);
		}
		const written = sidecarName(item).toLowerCase();
		const files = [...byName].map(([lower, from]): PlannedFile => {
			// The move rewrites this sidecar with the ratings just before it runs, so its size and time
			// are expected to change.
			const known = lower === written ? undefined : info(from);
			return plannedFile(
				from,
				`${into}/${baseOf(from)}`,
				known,
				from !== item.jpeg && from !== item.raw
			);
		});
		// AppleDouble files go last: on macOS, copying a photo onto exFAT can make one for it, which
		// this one then replaces. They change with any metadata write, so size and time aren't kept.
		for (const from of byName.values()) {
			const appleDouble = appleDoubleOf(from);
			if (info(appleDouble))
				files.push(plannedFile(appleDouble, `${into}/${baseOf(appleDouble)}`, undefined, true));
		}
		// Listed paths never climb out of the folder; a plan that does is refused, not trusted.
		if ([...byName.values()].some((path) => !safeRelative(path))) {
			plan.skipped.push({ name: item.name, reason: 'Outside the folder' });
			continue;
		}
		const targets = files.map((file) => file.to.toLowerCase());
		if (targets.some((to) => taken.has(to))) {
			plan.skipped.push({
				name: item.name,
				reason: `Another photo with this name is going to ${into}`
			});
			continue;
		}
		for (const to of targets) taken.add(to);
		plan.moves.push({
			id: item.id,
			newId: `${into}/${item.name}`.toLowerCase(),
			name: item.name,
			decision,
			files
		});
		plan.summary[decision].photos++;
		plan.summary[decision].bytes += files.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
	}
	return plan;
}
