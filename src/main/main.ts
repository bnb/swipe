import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	net,
	protocol,
	type MenuItemConstructorOptions
} from 'electron';
import started from 'electron-squirrel-startup';
import type { DecisionRecord, MenuAction, MoveFolders, Settings } from '../shared/types.ts';
import { PreviewCache } from './cache.ts';
import { createExifTool } from './exif.ts';
import { emit, initLog } from './log.ts';
import { Shoot } from './shoot.ts';
import { Store } from './store.ts';

// Tests and the harness run with their own data directory so they never touch real culls.
if (process.env.SWIPE_USER_DATA) app.setPath('userData', process.env.SWIPE_USER_DATA);

// Squirrel runs the app with install/uninstall flags on Windows; nothing to show then. The
// single-instance lock is per data directory, so it comes after the harness picks one.
if (started || !app.requestSingleInstanceLock()) app.quit();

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
const cache = new PreviewCache(join(userData, 'previews'), 2 * 1024 ** 3);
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

const shoot = new Shoot({
	store,
	exiftool,
	cache,
	urls: { urlFor, previewUrlFor },
	journals: join(userData, 'moves'),
	onChanged: (items) => window?.webContents.send('folder-changed', items),
	onMoveProgress: (done, total) => window?.webContents.send('move-progress', done, total),
	moveStepDelayMs: process.env.SWIPE_HARNESS ? Number(process.env.SWIPE_MOVE_STEP_DELAY_MS ?? 0) : 0
});

const isInside = (parent: string, child: string) => {
	const path = relative(parent, child);
	return path !== '' && !path.startsWith('..') && !isAbsolute(path);
};

ipcMain.handle('pick-folder', async () => {
	const options = { properties: ['openDirectory' as const] };
	const result = window
		? await dialog.showOpenDialog(window, options)
		: await dialog.showOpenDialog(options);
	return result.canceled ? undefined : result.filePaths[0];
});
ipcMain.handle('open-folder', (_event, path: string) => shoot.open(path));
ipcMain.handle('prepare', (_event, path: string, id: string) => shoot.current(path).prepare(id));
ipcMain.handle(
	'decide',
	async (_event, path: string, id: string, record: Omit<DecisionRecord, 'meta'> | null) => {
		await shoot.decide(path, id, record);
	}
);
ipcMain.handle('export', (_event, path: string) => shoot.exportRatings(path));
ipcMain.handle('preview-move', (_event, path: string, folders: MoveFolders) =>
	shoot.previewMove(path, folders)
);
ipcMain.handle('move', (_event, path: string) => shoot.move(path));
ipcMain.handle('undo-move', (_event, path: string) => shoot.undoMove(path));
ipcMain.handle('notices', () => shoot.notices());
ipcMain.handle('all-records', async () =>
	(await store.allFolders()).map(({ path, itemCount, decisions }) => ({
		path,
		itemCount,
		decisions
	}))
);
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
		{ label: 'Edit', submenu: [menuItem('Undo', 'undo', 'Z')] },
		{
			label: 'View',
			submenu: [
				menuItem('Stats', 'stats', 'S'),
				{ type: 'separator' },
				menuItem('All Photos', 'filter:all', 'CmdOrCtrl+1'),
				menuItem('Undecided', 'filter:undecided', 'CmdOrCtrl+2'),
				menuItem('Super', 'filter:super', 'CmdOrCtrl+3'),
				menuItem('Hot', 'filter:hot', 'CmdOrCtrl+4'),
				menuItem('Not', 'filter:not', 'CmdOrCtrl+5'),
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
		webPreferences: {
			preload: join(__dirname, 'preload.cjs'),
			// The harness drives a window that may sit behind others; it still needs real frames.
			backgroundThrottling: !process.env.SWIPE_HARNESS,
			additionalArguments: process.env.SWIPE_HARNESS ? ['--swipe-harness'] : []
		}
	});
	window.once('ready-to-show', () => window?.show());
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
	protocol.handle(scheme, async (request) => {
		const params = new URL(request.url).searchParams;
		const preview = params.get('preview');
		// RAW previews are looked up per request, so one the cache evicted is extracted again.
		const { folder } = shoot;
		const path =
			(preview === null
				? params.get('path')
				: await folder?.preview(preview).catch(() => undefined)) ?? '';
		// Only the open folder and the preview cache are served, never arbitrary files.
		const allowed = (folder && isInside(folder.path, path)) || isInside(cache.dir, path);
		if (!allowed) return new Response('Not found', { status: 404 });
		const file = await net.fetch(pathToFileURL(path).toString());
		// The page loads from file:// in production and http://localhost in dev; both may read these.
		const headers = new Headers(file.headers);
		headers.set('access-control-allow-origin', '*');
		return new Response(file.body, { status: file.status, headers });
	});
	buildMenu();
	createWindow();
	app.on('activate', () => {
		if (!window) createWindow();
	});
}

// Moves a crash cut off are settled before the window can show the folder they touched.
void shoot
	.recover()
	.catch((error: unknown) => emit({ move: { action: 'recover' } }, error))
	.then(() => app.whenReady())
	.then(start);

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
		.then(() => store.flush())
		.then(() => exiftool.end())
		.catch(() => undefined)
		.then(() => app.quit());
});
