/** Palette-bound drawing state is independent of the chat surface. The
 * existing effect clock supplies CSS dimensions and the budgeted raster
 * scale so theme changes, pauses and sending a message keep one timeline. */
export type Painter = (
	ctx: CanvasRenderingContext2D,
	seconds: number,
	width: number,
	height: number,
	scale: number,
) => void;

// A fixed seed keeps the resting composition stable across preview, theme
// contrast changes and reduced motion. Never draw randomness on a frame.
export function randomSequence() {
	let seed = 314159;
	return () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 4294967296;
	};
}

export function texture(width: number, height: number) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas.getContext("2d");
}
