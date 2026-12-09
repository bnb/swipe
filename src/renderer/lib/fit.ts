export interface Size {
	width: number;
	height: number;
}

/** Decode options that scale `size` down to fit `box`, never up, so a bitmap holds screen pixels only. */
export function fit(size: Partial<Size>, box: Size): ImageBitmapOptions {
	const { width, height } = size;
	if (!width || !height) return {};
	const scale = Math.min(1, box.width / width, box.height / height);
	return {
		resizeWidth: Math.max(1, Math.round(width * scale)),
		resizeHeight: Math.max(1, Math.round(height * scale)),
		resizeQuality: 'high'
	};
}

/** Whether an EXIF orientation turns a picture a quarter, so its width and height swap. */
export const quarterTurn = (orientation?: number): boolean =>
	orientation !== undefined && orientation >= 5 && orientation <= 8;

/**
 * The canvas transform that draws a picture stored in `orientation` upright on a canvas of
 * `width` x `height`, the size it's displayed at. Draw it at its stored size after this.
 */
export function orient(
	orientation: number | undefined,
	width: number,
	height: number
): [number, number, number, number, number, number] {
	switch (orientation) {
		case 2:
			return [-1, 0, 0, 1, width, 0];
		case 3:
			return [-1, 0, 0, -1, width, height];
		case 4:
			return [1, 0, 0, -1, 0, height];
		case 5:
			return [0, 1, 1, 0, 0, 0];
		case 6:
			return [0, 1, -1, 0, width, 0];
		case 7:
			return [0, -1, -1, 0, width, height];
		case 8:
			return [0, -1, 1, 0, 0, height];
		default:
			return [1, 0, 0, 1, 0, 0];
	}
}
