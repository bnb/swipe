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
