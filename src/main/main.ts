import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	net,
	protocol,
	utilityProcess,
	type MenuItemConstructorOptions
} from 'electron';
import started from 'electron-squirrel-startup';
import { ExifDateTime } from 'exiftool-vendored';
import type { DecisionRecord, MenuAction, MoveFolders, Settings } from '../shared/types.ts';
import { PreviewCache } from './cache.ts';
import { createExifTool, ExifQueue } from './exif.ts';
import { Indexer } from './index/indexer.ts';
import { emit, initLog } from './log.ts';
import { Shoot } from './shoot.ts';
import { servedPath } from './serve.ts';
import { startup } from './startup.ts';
import { Store } from './store.ts';

// Set by every harness, e2e and perf launch (harness/session.ts).
const harness = Boolean(process.env.SWIPE_HARNESS);

// Tests and the harness run with their own data directory so they never touch real culls.
if (process.env.SWIPE_USER_DATA) app.setPath('userData', process.env.SWIPE_USER_DATA);

// A harness run stays behind whatever is in use: no Dock icon, and the app never becomes the
// active one. It has to be set before launch finishes, or macOS has already activated the app.
if (harness && process.platform === 'darwin') app.setActivationPolicy('accessory');

// Squirrel runs the app with install/uninstall flags on Windows; nothing to show then. The
// single-instance lock is per data directory, so it comes after the harness picks one.
const primary = !started && app.requestSingleInstanceLock();

const userData = app.getPath('userData');
initLog(join(userData, 'logs'), app.isPackaged);

const vendored =
	process.platform === 'win32'
		? ['exiftool-vendored.exe', 'bin', 'exiftool.exe']
		: ['exiftool-vendored.pl', 'bin', 'exiftool'];
// Perl can't run from inside the asar, so packaged builds carry exiftool as an extra resource.
const exiftool = createExifTool(
	app.isPackaged
		? join(process.resourcesPath, ...vendored)
		: join(app.getAppPath(), 'node_modules', ...vendored)
);
const exif = new ExifQueue(exiftool);
void exif.warm();
const cache = new PreviewCache(join(userData, 'previews'), 2 * 1024 ** 3);
void cache.load();
const store = new Store(userData, (error, file) => emit({ store: { file } }, error));

const scheme = 'swipe';
protocol.registerSchemesAsPrivileged([
	{
		scheme,
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			stream: true,
			corsEnabled: true
		}
	}
]);
const urlFor = (path: string) => `${scheme}://file/?path=${encodeURIComponent(path)}`;
const previewUrlFor = (id: string) => `${scheme}://file/?preview=${encodeURIComponent(id)}`;

let window: BrowserWindow | undefined;

const indexer = new Indexer(() =>
	utilityProcess.fork(join(__dirname, 'worker.cjs'), [], { serviceName: 'swipe folder index' })
);

const shoot = new Shoot({
	store,
	exiftool,
	exif,
	cache,
	urls: { urlFor, previewUrlFor },
	journals: join(userData, 'moves'),
	index: indexer,
	onItems: (batch) => window?.webContents.send('folder-items', batch),
	onChanged: (changes) => window?.webContents.send('folder-changed', changes),
	onMoveProgress: (done, total) => window?.webContents.send('move-progress', done, total),
	onExportProgress: (done, total) => window?.webContents.send('export-progress', done, total),
	moveStepDelayMs: harness ? Number(process.env.SWIPE_MOVE_STEP_DELAY_MS ?? 0) : 0
});

ipcMain.handle('pick-folder', async () => {
	const options = { properties: ['openDirectory' as const] };
	const result = window
		? await dialog.showOpenDialog(window, options)
		: await dialog.showOpenDialog(options);
	return result.canceled ? undefined : result.filePaths[0];
});
ipcMain.handle('open-folder', (_event, path: string) => shoot.open(path, true));
ipcMain.on('shown', (_event, path: string) => shoot.shown(path));
ipcMain.handle('decision-meta', (_event, path: string) => shoot.decisionMeta(path));
ipcMain.handle('prepare', (_event, path: string, id: string) => shoot.current(path).prepare(id));
ipcMain.handle('raw-preview', (_event, path: string, id: string) =>
	shoot.current(path).rawPreview(id)
);
ipcMain.handle('meta', (_event, path: string, id: string) => shoot.current(path).meta(id));
ipcMain.on('focus', (_event, path: string, ids: string[]) => {
	if (shoot.folder?.path === path) exif.focus(ids);
});
ipcMain.handle(
	'decide',
	async (_event, path: string, id: string, record: Omit<DecisionRecord, 'meta'> | null) => {
		try {
			await shoot.decide(path, id, record);
		} catch (error) {
			emit({ decide: { item: id, decision: record?.decision ?? null } }, error);
			throw error;
		}
	}
);
ipcMain.handle('export', (_event, path: string) => shoot.exportRatings(path));
ipcMain.handle('preview-move', (_event, path: string, folders: MoveFolders) =>
	shoot.previewMove(path, folders)
);
ipcMain.handle('move', (_event, path: string) => shoot.move(path));
ipcMain.handle('undo-move', (_event, path: string) => shoot.undoMove(path));
ipcMain.handle('notices', () => shoot.notices());
ipcMain.handle('all-records', async (_event, except?: string) =>
	(await store.allFolders(except)).map(({ path, itemCount, decisions }) => ({
		path,
		itemCount,
		decisions
	}))
);
ipcMain.handle('folder-totals', () => store.totals());
ipcMain.handle('settings', () => store.settings());
ipcMain.handle('save-settings', (_event, patch: Partial<Settings>) => store.saveSettings(patch));
ipcMain.on('log', (_event, fields: Record<string, unknown>) => emit(fields));

function send(action: MenuAction) {
	window?.webContents.send('menu', action);
}

// The renderer handles these keys itself; the menu lists them so they can be found.
function menuItem(
	label: string,
	action: MenuAction,
	accelerator?: string
): MenuItemConstructorOptions {
	return { label, accelerator, registerAccelerator: false, click: () => send(action) };
}

function buildMenu() {
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
		{
			label: 'File',
			submenu: [
				menuItem('Open Folder…', 'open', 'CmdOrCtrl+O'),
				menuItem('Export Ratings…', 'export', 'CmdOrCtrl+E'),
				menuItem('Move into Folders…', 'move', 'CmdOrCtrl+Shift+M'),
				menuItem('Undo Move', 'undo-move'),
				{ type: 'separator' },
				{ role: process.platform === 'darwin' ? 'close' : 'quit' }
			]
		},
		{
			label: 'Photo',
			submenu: [
				menuItem('Keep', 'decide:hot', 'Right'),
				menuItem('Reject', 'decide:not', 'Left'),
				menuItem('Super', 'decide:super', 'Up'),
				{ type: 'separator' },
				// Only holding the key shows the RAW, so the item lists the key without doing anything.
				{
					label: 'Hold to Show RAW',
					accelerator: 'Space',
					registerAccelerator: false,
					enabled: false
				},
				menuItem('Photo Info', 'info', 'I'),
				{ type: 'separator' },
				menuItem('Undo Decision', 'undo', 'Z')
			]
		},
		{
			label: 'View',
			submenu: [
				menuItem('Stats', 'stats', 'S'),
				{ type: 'separator' },
				menuItem('All Photos', 'filter:all', 'CmdOrCtrl+1'),
				menuItem('Undecided', 'filter:undecided', 'CmdOrCtrl+2'),
				menuItem('Marked Super', 'filter:super', 'CmdOrCtrl+3'),
				menuItem('Marked Keep', 'filter:hot', 'CmdOrCtrl+4'),
				menuItem('Marked Reject', 'filter:not', 'CmdOrCtrl+5'),
				{ type: 'separator' },
				{ role: 'togglefullscreen' }
			]
		},
		{ role: 'windowMenu' }
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// A folder given on the command line, or dropped on the dock icon, opens like a picked one.
let pendingPath: string | undefined;
let loaded = false;

function openPath(path: string | undefined) {
	if (!path) return;
	if (window && loaded) window.webContents.send('open-path', resolve(path));
	else pendingPath = path;
}

const pathFromArgs = (argv: string[]) =>
	argv.slice(app.isPackaged ? 1 : 2).find((arg) => !arg.startsWith('-'));

function createWindow() {
	window = new BrowserWindow({
		width: 1440,
		height: 960,
		minWidth: 480,
		minHeight: 360,
		show: false,
		backgroundColor: '#0a0a0a',
		titleBarStyle: 'hiddenInset',
		// Showing a window puts it on top of every other app's, even without focus. On macOS a
		// harness window sits at the desktop's level instead, behind all of them.
		type: harness && process.platform === 'darwin' ? 'desktop' : undefined,
		webPreferences: {
			preload: join(__dirname, 'preload.cjs'),
			// The harness drives a window that may sit behind others; it still needs real frames.
			backgroundThrottling: !harness,
			additionalArguments: harness ? ['--swipe-harness'] : []
		}
	});
	// A harness window that took focus would get whatever is typed on the desktop as it runs.
	window.once('ready-to-show', () => (harness ? window?.showInactive() : window?.show()));
	window.webContents.once('did-finish-load', () => {
		loaded = true;
		openPath(pendingPath ?? pathFromArgs(process.argv));
		pendingPath = undefined;
	});
	window.on('closed', () => {
		window = undefined;
		loaded = false;
	});
	if (MAIN_WINDOW_VITE_DEV_SERVER_URL) void window.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
	else void window.loadFile(join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
}

app.on('second-instance', (_event, argv) => {
	if (window?.isMinimized()) window.restore();
	window?.focus();
	openPath(pathFromArgs(argv));
});
app.on('open-file', (event, path) => {
	event.preventDefault();
	openPath(path);
});

function start() {
	indexer.start();
	protocol.handle(scheme, async (request) => {
		const path = await servedPath(request.url, shoot.folder, cache.dir);
		if (path === undefined) return new Response('Not found', { status: 404 });
		const file = await net.fetch(pathToFileURL(path).toString());
		// The page loads from file:// in production and http://localhost in dev; both may read these.
		const headers = new Headers(file.headers);
		headers.set('access-control-allow-origin', '*');
		return new Response(file.body, { status: file.status, headers });
	});
	buildMenu();
	createWindow();
	// Two first uses cost main a lot while the first photo of a 50,000-photo folder waited: the first
	// swipe:// request compiles Node's fetch (undici) and Electron's net, 31 to 122 ms, and the first
	// capture date sets up ICU's date formats, 13 to 21 ms. Doing both now, with no folder open, pays
	// for them while the window loads its page and nothing waits on main.
	void net.fetch(urlFor('')).catch(() => undefined);
	ExifDateTime.fromEXIF('2026:01:01 00:00:00');
	app.on('activate', () => {
		if (!window) createWindow();
	});
}

void startup({
	primary,
	recover: () => shoot.recover(),
	ready: () => app.whenReady(),
	start,
	quit: () => app.quit()
});

// Closing the window keeps the app running on macOS, as Mac apps do; elsewhere it quits.
app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit();
});
// On macOS a SIGTERM only closes the windows, which would leave the app running.
process.on('SIGTERM', () => app.quit());

let quitting = false;
app.on('before-quit', (event) => {
	if (quitting) return;
	event.preventDefault();
	quitting = true;
	// A move or export under way and decisions still waiting on metadata all need exiftool, so it
	// ends last.
	void shoot
		.close()
		.then(() => Promise.all([store.close(), cache.flush()]))
		.then(() => exiftool.end())
		.catch(() => undefined)
		.then(() => app.quit());
});
