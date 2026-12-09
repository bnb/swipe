// Copies that cost no disk, so a fixture can hold tens of thousands of camera-size files.
import { constants } from 'node:fs';
import { copyFile, link } from 'node:fs/promises';

/**
 * Makes `to` a copy-on-write clone of `from` (APFS `clonefile`, a reflink on Btrfs or XFS), or
 * a hard link where the volume can't clone. Never a byte copy: at card scale that would fill
 * the disk.
 */
export async function cloneFile(from: string, to: string): Promise<'clone' | 'link'> {
	try {
		await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE);
		return 'clone';
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV' && code !== 'EINVAL')
			throw error;
		await link(from, to);
		return 'link';
	}
}
