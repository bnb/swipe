import { describe, expect, it } from 'vitest';
import { formatBytes, formatCaptured, formatDuration, formatPercent } from './format.ts';

describe('formatBytes', () => {
	it('should use decimal units like Finder', () => {
		// Assert
		expect(formatBytes(999)).toBe('999 B');
		expect(formatBytes(52_000)).toBe('52 KB');
		expect(formatBytes(24_830_000)).toBe('24.8 MB');
		expect(formatBytes(1_250_000_000)).toBe('1.3 GB');
		expect(formatBytes(312_000_000)).toBe('312 MB');
	});
});

describe('formatPercent', () => {
	it('should round to whole percent', () => {
		// Assert
		expect(formatPercent(2 / 3)).toBe('67%');
	});
});

describe('formatDuration', () => {
	it('should show tenths under ten seconds and whole seconds after', () => {
		// Assert
		expect(formatDuration(1234)).toBe('1.2 s');
		expect(formatDuration(12_600)).toBe('13 s');
	});
});

describe('formatCaptured', () => {
	it('should pass through a value that is not a date', () => {
		// Assert
		expect(formatCaptured('0000:00:00')).toBe('0000:00:00');
	});

	it('should format a capture time with date and time', () => {
		// Act
		const text = formatCaptured('2026-11-01T10:00:00');

		// Assert
		expect(text).toMatch(/2026/);
		expect(text).toMatch(/10:00|10.00/);
	});
});
