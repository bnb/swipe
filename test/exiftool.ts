import { join } from 'node:path';
import { createExifTool } from '../src/main/exif.ts';

/** The app's own exiftool setup, pointed at the vendored copy in node_modules. */
export function testExifTool() {
	return createExifTool(
		join(import.meta.dirname, '../node_modules/exiftool-vendored.pl/bin/exiftool')
	);
}
