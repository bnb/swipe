import { BinaryField, type Tags } from 'exiftool-vendored';
import { describe, expect, it } from 'vitest';
import { displaySize, largestPreviewTag, toMeta } from './exif.ts';

describe('largestPreviewTag', () => {
	it('should pick the embedded JPEG with the most bytes', () => {
		// Arrange
		const tags: Tags = {
			ThumbnailImage: binary(9_000),
			PreviewImage: binary(800_000),
			JpgFromRaw: binary(4_000_000)
		};

		// Act
		const tag = largestPreviewTag(tags);

		// Assert
		expect(tag).toBe('JpgFromRaw');
	});

	it('should pick the bigger preview whatever its tag name', () => {
		// Arrange: some cameras keep a small JpgFromRaw and a full-size PreviewImage.
		const tags: Tags = { JpgFromRaw: binary(200_000), PreviewImage: binary(3_000_000) };

		// Act
		const tag = largestPreviewTag(tags);

		// Assert
		expect(tag).toBe('PreviewImage');
	});

	it('should find nothing in a file without embedded images', () => {
		// Act
		const tag = largestPreviewTag({ Make: 'Canon' });

		// Assert
		expect(tag).toBeUndefined();
	});
});

describe('displaySize', () => {
	it('should swap width and height for quarter-turn orientations', () => {
		// Assert
		expect(displaySize({ ImageWidth: 6000, ImageHeight: 4000, Orientation: 6 })).toEqual({
			width: 4000,
			height: 6000
		});
		expect(displaySize({ ImageWidth: 6000, ImageHeight: 4000, Orientation: 3 })).toEqual({
			width: 6000,
			height: 4000
		});
	});

	it("should prefer exiftool's composite size over a RAW's thumbnail width", () => {
		// Assert
		expect(displaySize({ ImageSize: '6048x4024', ImageWidth: 160, ImageHeight: 120 })).toEqual({
			width: 6048,
			height: 4024
		});
	});

	it('should know nothing without both dimensions', () => {
		// Assert
		expect(displaySize({ ImageWidth: 6000 })).toEqual({});
	});
});

describe('toMeta', () => {
	it('should not repeat the maker when the model already names it', () => {
		// Assert
		expect(toMeta({ Make: 'NIKON CORPORATION', Model: 'NIKON Z 6' }).camera).toBe('NIKON Z 6');
		expect(toMeta({ Make: 'Canon', Model: 'Canon EOS R5' }).camera).toBe('Canon EOS R5');
	});

	it('should put the maker in front of a bare model code', () => {
		// Assert
		expect(toMeta({ Make: 'SONY', Model: 'ILCE-7M4' }).camera).toBe('SONY ILCE-7M4');
		expect(toMeta({ Make: 'FUJIFILM', Model: 'X-T5' }).camera).toBe('FUJIFILM X-T5');
	});

	it('should fall back to the maker, then to nothing', () => {
		// Assert
		expect(toMeta({ Make: 'Leica ' }).camera).toBe('Leica');
		expect(toMeta({ Model: 'Q3' }).camera).toBe('Q3');
		expect(toMeta({}).camera).toBeUndefined();
	});

	it('should prefer the lens model over older lens tags', () => {
		// Assert
		expect(toMeta({ LensModel: 'RF24-70mm F2.8 L IS USM', Lens: 'RF24-70mm' }).lens).toBe(
			'RF24-70mm F2.8 L IS USM'
		);
		expect(toMeta({ LensID: 'AF-S Nikkor 35mm f/1.8G' }).lens).toBe('AF-S Nikkor 35mm f/1.8G');
	});

	it('should read focal length as millimetres and ignore junk', () => {
		// Assert
		expect(toMeta({ FocalLength: '23.0 mm' }).focalLength).toBe(23);
		expect(toMeta({ FocalLength: 'unknown' }).focalLength).toBeUndefined();
	});

	it('should keep a capture time exiftool could not parse as it was written', () => {
		// Assert
		expect(toMeta({ DateTimeOriginal: '0000:00:00 00:00:00' }).capturedAt).toBe(
			'0000:00:00 00:00:00'
		);
	});
});

// Helpers

function binary(bytes: number): BinaryField {
	return new BinaryField(bytes, `(Binary data ${bytes} bytes, use -b option to extract)`);
}
