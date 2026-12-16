import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
	filesPortMessage,
	type FolderChanges,
	type FolderItems,
	type FolderRecords,
	type MenuAction,
	type SwipeApi
} from './shared/types.ts';

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
	const handler = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
	ipcRenderer.on(channel, handler);
	return () => ipcRenderer.off(channel, handler);
}

/** A subscription to a long job's progress: how many of how many are done. */
function progress(channel: string): SwipeApi['onMoveProgress'] {
	return (listener) => {
		const handler = (_event: Electron.IpcRendererEvent, done: number, total: number) =>
			listener(done, total);
		ipcRenderer.on(channel, handler);
		return () => ipcRenderer.off(channel, handler);
	};
}

// The preload runs in the page's renderer, but is type-checked with main, which has no DOM types.
declare const window: {
	addEventListener(
		type: 'message',
		listener: (event: { source: unknown; data: unknown; ports: readonly MessagePort[] }) => void
	): void;
};

// Each decode worker's channel to the index process goes to main from here. Ports can't cross the
// context bridge, so the page posts them to its own window.
window.addEventListener('message', (event) => {
	if (event.source === window && event.data === filesPortMessage)
		ipcRenderer.postMessage('files-port', null, [...event.ports]);
});

// A folder from the command line can arrive before the page has subscribed; hold it until then.
const openPaths: string[] = [];
let openPathListener: ((path: string) => void) | undefined;
ipcRenderer.on('open-path', (_event, path: string) => {
	if (openPathListener) openPathListener(path);
	else openPaths.push(path);
});

const api: SwipeApi = {
	pickFolder: () => ipcRenderer.invoke('pick-folder'),
	openFolder: (path) => ipcRenderer.invoke('open-folder', path),
	shown: (folder) => ipcRenderer.send('shown', folder),
	decisionMeta: (folder) => ipcRenderer.invoke('decision-meta', folder),
	prepare: (folder, id) => ipcRenderer.invoke('prepare', folder, id),
	rawPreview: (folder, id) => ipcRenderer.invoke('raw-preview', folder, id),
	meta: (folder, id) => ipcRenderer.invoke('meta', folder, id),
	focus: (folder, ids) => ipcRenderer.send('focus', folder, ids),
	decide: (folder, id, record) => ipcRenderer.invoke('decide', folder, id, record),
	exportRatings: (folder) => ipcRenderer.invoke('export', folder),
	previewMove: (folder, folders) => ipcRenderer.invoke('preview-move', folder, folders),
	move: (folder) => ipcRenderer.invoke('move', folder),
	undoMove: (folder) => ipcRenderer.invoke('undo-move', folder),
	notices: () => ipcRenderer.invoke('notices'),
	// JSON from main, which never parses it.
	allRecords: async (except) =>
		JSON.parse(await ipcRenderer.invoke('all-records', except)) as FolderRecords[],
	folderTotals: () => ipcRenderer.invoke('folder-totals'),
	settings: () => ipcRenderer.invoke('settings'),
	saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
	log: (event) => ipcRenderer.send('log', event),
	pathForFile: (file) => webUtils.getPathForFile(file),
	onMenu: (listener) => subscribe<MenuAction>('menu', listener),
	onOpenPath: (listener) => {
		openPathListener = listener;
		for (const path of openPaths.splice(0)) listener(path);
		return () => {
			openPathListener = undefined;
		};
	},
	onFolderChanged: (listener) => subscribe<FolderChanges>('folder-changed', listener),
	onFolderItems: (listener) => subscribe<FolderItems>('folder-items', listener),
	onFilesReset: (listener) => subscribe('files-reset', () => listener()),
	onMoveProgress: progress('move-progress'),
	onExportProgress: progress('export-progress'),
	harness: process.argv.includes('--swipe-harness')
};

contextBridge.exposeInMainWorld('swipe', api);
