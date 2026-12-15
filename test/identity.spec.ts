import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerAppImage } from '@reforged/maker-appimage';
import { describe, expect, it } from 'vitest';
import identity from '../build/identity.json' with { type: 'json' };
import config from '../forge.config.mts';
import packageJson from '../package.json' with { type: 'json' };

// userData, the macOS bundle id and the installers' names all come from these. Once a release
// ships, changing one strands every install, so fix the config, never identity.json.
describe('app identity', () => {
	it('should match build/identity.json', async () => {
		// Arrange
		const makers = config.makers ?? [];
		const squirrel = makers.find((maker) => maker instanceof MakerSquirrel);
		const deb = makers.find((maker) => maker instanceof MakerDeb);
		const rpm = makers.find((maker) => maker instanceof MakerRpm);
		const appImage = makers.find((maker) => maker instanceof MakerAppImage);
		if (!squirrel || !deb || !rpm || !appImage) throw new Error('a maker is missing');
		await Promise.all([squirrel, deb, rpm, appImage].map((maker) => maker.prepareConfig('x64')));
		const packager = config.packagerConfig;

		// Act
		const actual = {
			package: { name: packageJson.name, productName: packageJson.productName },
			packager: {
				executableName: packager?.executableName,
				appBundleId: packager?.appBundleId,
				appCategoryType: packager?.appCategoryType
			},
			squirrel: {
				name: squirrel.config.name,
				exe: squirrel.config.exe,
				setupExe: squirrel.config.setupExe?.replace(packageJson.version, '<version>'),
				noMsi: squirrel.config.noMsi
			},
			linux: {
				// deb and rpm are named after package.json's name, the AppImage after the product name.
				deb: deb.config.options?.name ?? packageJson.name,
				rpm: rpm.config.options?.name ?? packageJson.name,
				appImage: appImage.config.options?.productName ?? packageJson.productName,
				bin: deb.config.options?.bin,
				mimeType: deb.config.options?.mimeType
			}
		};

		// Assert
		expect(actual).toEqual(identity);
	});
});
