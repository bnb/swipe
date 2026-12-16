import { describe, expect, it } from 'vitest';
import {
	decisionLabel,
	emptyFilterTitle,
	formatBytes,
	formatCaptured,
	formatDuration,
	formatPercent,
	movingLabels,
	shortcutLabel,
	stayPutText,
	windowTitle
} from './format.ts';

describe('decisionLabel', () => {
	it('should name the decisions Super, Keep and Reject', () => {
		// Assert
		expect(decisionLabel).toEqual({ super: 'Super', hot: 'Keep', not: 'Reject' });
	});
});

describe('emptyFilterTitle', () => {
	it('should say which photos a filter found none of, in a sentence', () => {
		// Assert
		expect(emptyFilterTitle('undecided')).toBe('No undecided photos');
		expect(emptyFilterTitle('super')).toBe('No photos marked Super');
		expect(emptyFilterTitle('hot')).toBe('No photos marked Keep');
		expect(emptyFilterTitle('not')).toBe('No photos marked Reject');
	});
});

describe('stayPutText', () => {
	it('should say nothing when every photo moves', () => {
		// Assert
		expect(stayPutText(0, 0)).toBeUndefined();
	});

	it('should leave out a zero count', () => {
		// Assert
		expect(stayPutText(0, 3)).toBe('3 already in place stay put.');
		expect(stayPutText(2, 0)).toBe('2 undecided photos stay put.');
	});

	it('should count both, with the verb agreeing', () => {
		// Assert
		expect(stayPutText(1, 0)).toBe('1 undecided photo stays put.');
		expect(stayPutText(1, 2)).toBe('1 undecided photo and 2 already in place stay put.');
	});
});

describe('shortcutLabel', () => {
	it("should use the Mac's symbols, modifiers in Apple's order", () => {
		// Assert
		expect(shortcutLabel('Meta+Shift+M', true)).toBe('⇧⌘M');
		expect(shortcutLabel('Meta+O', true)).toBe('⌘O');
		expect(shortcutLabel('S', true)).toBe('S');
	});

	it('should spell out Ctrl and Shift elsewhere', () => {
		// Assert
		expect(shortcutLabel('Control+Shift+M', false)).toBe('Ctrl+Shift+M');
		expect(shortcutLabel('Control+1', false)).toBe('Ctrl+1');
	});
});

describe('movingLabels', () => {
	it('should say whether photos are moving or going back', () => {
		// Assert
		expect(movingLabels(false)).toEqual({ title: 'Moving photos', progress: 'Photos moved' });
		expect(movingLabels(true)).toEqual({
			title: 'Putting photos back',
			progress: 'Photos put back'
		});
	});
});

describe('windowTitle', () => {
	it('should lead with the open folder', () => {
		// Assert
		expect(windowTitle('2026-11-01 wedding')).toBe('2026-11-01 wedding - swipe');
	});

	it('should be just the app with no folder open', () => {
		// Assert
		expect(windowTitle(undefined)).toBe('swipe');
	});
});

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
