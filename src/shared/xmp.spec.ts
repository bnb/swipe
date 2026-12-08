import { describe, expect, it } from 'vitest';
import { ratingFor, sidecarName } from './xmp.ts';

describe('ratingFor', () => {
	it('should map super to 5 stars, hot to 4 and not to the reject flag', () => {
		// Assert
		expect(ratingFor).toEqual({ super: 5, hot: 4, not: -1 });
	});
});

describe('sidecarName', () => {
	it('should name the sidecar after the RAW of a pair', () => {
		// Act
		const name = sidecarName({
			id: 'dsc_0012',
			name: 'DSC_0012',
			jpeg: 'DSC_0012.JPG',
			raw: 'dsc_0012.nef'
		});

		// Assert
		expect(name).toBe('dsc_0012.xmp');
	});

	it('should name the sidecar after the JPEG when there is no RAW', () => {
		// Act
		const name = sidecarName({ id: 'img_1', name: 'IMG_1', jpeg: 'IMG_1.jpeg' });

		// Assert
		expect(name).toBe('IMG_1.xmp');
	});

	it('should fall back to the item name for an item without files', () => {
		// Act
		const name = sidecarName({ id: 'dsc_1', name: 'DSC_1' });

		// Assert
		expect(name).toBe('DSC_1.xmp');
	});

	it('should keep dots inside the basename', () => {
		// Act
		const name = sidecarName({ id: 'a.b', name: 'a.b', raw: 'a.b.ARW' });

		// Assert
		expect(name).toBe('a.b.xmp');
	});
});
