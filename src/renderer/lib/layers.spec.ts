import { fc, it } from '@fast-check/vitest';
import { assert, describe, expect } from 'vitest';
import { Layers } from './layers.ts';

describe('Layers', () => {
	it('should show a picture drawn ahead without drawing it again', () => {
		// Arrange
		const layers = new Layers<string>(3);
		layers.show('p1');
		const [ahead] = layers.ahead(['p2', 'p0']);
		assert(ahead);

		// Act
		const next = layers.show('p2', ['p3', 'p1']);

		// Assert
		expect(next).toEqual({ layer: ahead.layer, draw: false });
		expect(layers.shown).toBe(ahead.layer);
	});

	it('should draw ahead only what fits beside the picture on screen', () => {
		// Arrange
		const layers = new Layers<string>(3);
		const { layer } = layers.show('p1');

		// Act
		const draws = layers.ahead(['p2', 'p0', 'p3']);

		// Assert
		expect(draws.map((draw) => draw.picture)).toEqual(['p2', 'p0']);
		expect(draws.map((draw) => draw.layer)).not.toContain(layer);
		expect(layers.ahead(['p2', 'p0'])).toEqual([]);
	});

	it('should give up a kept picture when no other layer is free', () => {
		// Arrange
		const layers = new Layers<string>(2);
		const { layer: first } = layers.show('a');
		layers.ahead(['b']);

		// Act
		const next = layers.show('c', ['b']);

		// Assert
		expect(next.draw).toBe(true);
		expect(next.layer).not.toBe(first);
		expect(layers.show('b').draw).toBe(true);
	});

	it('should draw again after a resize clears every layer', () => {
		// Arrange
		const layers = new Layers<string>(3);
		layers.show('p1');
		layers.ahead(['p2']);

		// Act
		layers.clear();

		// Assert
		expect(layers.shown).toBeUndefined();
		expect(layers.show('p2').draw).toBe(true);
	});

	it('should keep what it holds while nothing shows', () => {
		// Arrange
		const layers = new Layers<string>(2);
		layers.show('p1');

		// Act
		layers.hide();

		// Assert
		expect(layers.shown).toBeUndefined();
		expect(layers.show('p1').draw).toBe(false);
	});

	const picture = fc.constantFrom('a', 'b', 'c', 'd', 'e');
	const step = fc.oneof(
		fc.record({ show: picture, keep: fc.array(picture, { maxLength: 2 }) }),
		fc.record({ ahead: fc.array(picture, { maxLength: 3 }) }),
		fc.constant({ hide: true }),
		fc.constant({ clear: true })
	);

	it.prop([fc.integer({ min: 2, max: 4 }), fc.array(step, { maxLength: 40 })])(
		'should never draw over the canvas on screen, and show what each canvas holds',
		(count, steps) => {
			// Arrange
			const layers = new Layers<string>(count);
			const held = new Map<number, string>();

			for (const next of steps) {
				// Act
				if ('show' in next) {
					const { layer, draw } = layers.show(next.show, next.keep);
					// Assert
					expect(layer).toBeLessThan(count);
					expect(draw).toBe(held.get(layer) !== next.show);
					if (!draw) expect([...held.values()]).toContain(next.show);
					held.set(layer, next.show);
					expect(layers.shown).toBe(layer);
				} else if ('ahead' in next) {
					const shown = layers.shown;
					const draws = layers.ahead(next.ahead);
					expect(draws.map((draw) => draw.layer)).not.toContain(shown);
					expect(new Set(draws.map((draw) => draw.layer)).size).toBe(draws.length);
					for (const draw of draws) {
						expect([...held.values()]).not.toContain(draw.picture);
						held.set(draw.layer, draw.picture);
					}
					expect(layers.shown).toBe(shown);
				} else if ('hide' in next) layers.hide();
				else {
					layers.clear();
					held.clear();
				}
			}
		}
	);
});
