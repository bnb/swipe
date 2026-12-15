import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { MakerAppImage } from '@reforged/maker-appimage';
import { iconDir, iconSource, linuxSizes, writeIcons } from './build/icons.mts';
import packageJson from './package.json' with { type: 'json' };

// The app identity here is locked by build/identity.json (test/identity.spec.ts): a changed
// bundle id or name would leave earlier installs and their data behind.

const linuxOptions = {
	bin: 'swipe',
	// deb and rpm take one image.
	icon: join(iconDir, 'icon-1024.png'),
	// Forge's deb and rpm types take only main categories, so no Photography.
	categories: ['Graphics' as const]
};
// Lists swipe under Open With for folders in a file manager. The AppImage maker types MIME types
// as IANA ones only, which inode/directory isn't, so it takes linuxOptions alone.
const packageOptions = { ...linuxOptions, mimeType: ['inode/directory'] };

/** Deletes the source maps from a packaged copy. Nothing at runtime reads them, and they'd be most of the asar. */
export async function stripSourceMaps(buildPath: string): Promise<void> {
	const built = join(buildPath, '.vite');
	for (const file of await readdir(built, { recursive: true })) {
		if (file.endsWith('.map')) await rm(join(built, file));
	}
}

const config: ForgeConfig = {
	hooks: {
		generateAssets: () => writeIcons(),
		// The maps stay in the project's own .vite/ for reading packaged stack traces.
		packageAfterCopy: (_config, buildPath) => stripSourceMaps(buildPath)
	},
	packagerConfig: {
		asar: true,
		executableName: 'swipe',
		appBundleId: 'im.bnb.swipe',
		appCategoryType: 'public.app-category.photography',
		// Packager adds .icns or .ico for the platform.
		icon: join(iconDir, 'icon'),
		// Perl can't run exiftool from inside the asar, so it ships beside it as a resource.
		extraResource: [
			process.platform === 'win32'
				? 'node_modules/exiftool-vendored.exe'
				: 'node_modules/exiftool-vendored.pl'
		]
	},
	rebuildConfig: {},
	makers: [
		new MakerSquirrel((arch: string) => ({
			name: 'swipe',
			exe: 'swipe.exe',
			noMsi: true,
			setupIcon: join(iconDir, 'icon.ico'),
			loadingGif: join(iconDir, 'loading.gif'),
			setupExe: `swipe-${packageJson.version}-win32-${arch}-setup.exe`
		})),
		new MakerZIP({}, ['darwin']),
		new MakerRpm({ options: packageOptions }),
		new MakerDeb({ options: packageOptions }),
		new MakerAppImage({
			options: {
				...linuxOptions,
				icon: {
					...Object.fromEntries(
						linuxSizes.map((size) => [`${size}x${size}`, join(iconDir, `icon-${size}.png`)])
					),
					scalable: iconSource
				}
			}
		})
	],
	plugins: [
		new VitePlugin({
			// `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
			// If you are familiar with Vite configuration, it will look really familiar.
			build: [
				{
					// `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
					entry: 'src/main/main.ts',
					config: 'vite.main.config.mts',
					target: 'main'
				},
				{
					// The utility process that lists folders, forked by main as worker.cjs.
					entry: 'src/main/index/worker.ts',
					config: 'vite.main.config.mts',
					target: 'main'
				},
				{
					entry: 'src/preload.ts',
					config: 'vite.preload.config.mts',
					target: 'preload'
				}
			],
			renderer: [
				{
					name: 'main_window',
					config: 'vite.renderer.config.mts'
				}
			]
		}),
		// Fuses are used to enable/disable various Electron functionality
		// at package time, before code signing the application
		new FusesPlugin({
			version: FuseVersion.V1,
			[FuseV1Options.RunAsNode]: false,
			[FuseV1Options.EnableCookieEncryption]: true,
			[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
			[FuseV1Options.EnableNodeCliInspectArguments]: false,
			[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
			[FuseV1Options.OnlyLoadAppFromAsar]: true
		})
	]
};

export default config;
