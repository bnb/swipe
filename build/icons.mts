// The app icon in every format the makers take, drawn from build/icon.svg when the app is
// packaged, so the SVG is the only image in the repo.
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import generateIcon from 'icon-gen';
import sharp from 'sharp';

export const iconSource = join(import.meta.dirname, 'icon.svg');
export const iconDir = join(import.meta.dirname, 'icons');
/** The hicolor sizes Linux desktops look icons up at. */
export const linuxSizes = [16, 32, 48, 64, 128, 256, 512, 1024];

/**
 * Writes icon.icns, icon.ico, icon-<size>.png for each Linux size and Squirrel's loading.gif into
 * `dir`. Skips the work when they're newer than the SVG: `pnpm dev` runs this on every start.
 */
export async function writeIcons(source = iconSource, dir = iconDir): Promise<void> {
	const last = join(dir, 'loading.gif');
	const [svg, written] = await Promise.all([stat(source), stat(last).catch(() => undefined)]);
	if (written && written.mtimeMs >= svg.mtimeMs) return;
	await mkdir(dir, { recursive: true });
	await generateIcon(source, dir, { report: false, icns: { name: 'icon' }, ico: { name: 'icon' } });
	await Promise.all(
		linuxSizes.map((size) =>
			sharp(source)
				.resize(size, size)
				.png()
				.toFile(join(dir, `icon-${size}.png`))
		)
	);
	// Written last, so a run cut off partway is redone next time.
	await sharp(source).resize(256, 256).gif().toFile(last);
}
