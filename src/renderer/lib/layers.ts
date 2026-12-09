/**
 * Which picture each of a few stacked canvases holds. Pictures next to the cursor are drawn
 * ahead onto canvases that aren't showing, so a decision shows one by swapping layers, and no
 * bitmap upload lands in the decision's frame. The canvas on screen is never drawn over.
 */
export class Layers<T> {
	#held: (T | undefined)[];
	#shown: number | undefined;

	constructor(count: number) {
		this.#held = Array.from({ length: Math.max(2, count) });
	}

	/** The layer on screen, if a picture is showing. */
	get shown(): number | undefined {
		return this.#shown;
	}

	/** Shows `picture`: on the layer that already holds it, or on one it must be drawn onto first. */
	show(picture: T, keep: readonly T[] = []): { layer: number; draw: boolean } {
		const held = this.#held.indexOf(picture);
		if (held !== -1) {
			this.#shown = held;
			return { layer: held, draw: false };
		}
		const layer = this.#free(keep) ?? this.#held.findIndex((_, index) => index !== this.#shown);
		this.#held[layer] = picture;
		this.#shown = layer;
		return { layer, draw: true };
	}

	/** Layers to draw `pictures` onto before they're needed, most wanted first, leaving the one showing. */
	ahead(pictures: readonly T[]): { layer: number; picture: T }[] {
		const draws: { layer: number; picture: T }[] = [];
		for (const picture of pictures) {
			if (this.#held.includes(picture)) continue;
			const layer = this.#free(pictures);
			if (layer === undefined) break;
			this.#held[layer] = picture;
			draws.push({ layer, picture });
		}
		return draws;
	}

	/** Nothing on screen, for a photo that can't be shown. What the layers hold stays. */
	hide(): void {
		this.#shown = undefined;
	}

	/** Forgets every layer, as resizing a canvas clears it. */
	clear(): void {
		this.#held.fill(undefined);
		this.#shown = undefined;
	}

	/** An empty layer, or else one holding nothing in `keep`, never the one on screen. */
	#free(keep: readonly T[]): number | undefined {
		const candidates = this.#held
			.map((picture, index) => ({ picture, index }))
			.filter(({ index }) => index !== this.#shown);
		return (
			candidates.find(({ picture }) => picture === undefined) ??
			candidates.find(({ picture }) => !keep.includes(picture as T))
		)?.index;
	}
}
