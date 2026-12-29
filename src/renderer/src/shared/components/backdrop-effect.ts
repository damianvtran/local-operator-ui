import type { BackdropEffect } from "../../../../shared/backdrops";

const glyphs = "0123456789ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎ";
const maxPixels = 2_100_000;

// Give each column its own repeatable phase. A resize, new preview or still
// frame never has to grow rain from an empty screen. Time advances separately.
function noise(index: number) {
	const wave = Math.sin(index * 78.233 + 15.47) * 43758.5453;
	return wave - Math.floor(wave);
}

/** The canvas is always clipped to its host. Keep the work per frame bounded
 * even on a 6K display with a dense, small-type user recipe. */
export function mountBackdropEffect(
	canvas: HTMLCanvasElement,
	recipe: BackdropEffect,
	still: boolean,
) {
	const context = canvas.getContext("2d");
	if (!context) return;
	const {
		type,
		density = 68,
		size = 16,
		speed = 1,
		color,
		characters,
	} = recipe;
	const alphabet = Array.from(characters ?? glyphs);
	let width = 0;
	let height = 0;
	let elapsed = 0;
	let last = 0;
	let frame = 0;
	let inView = false;

	// Canvas2D in the desktop renderer can resolve the literal "currentColor"
	// to black. Read the concrete token on *this* canvas (a preview can have
	// a different palette from the window). Keep style reads off the frame path.
	const accent = () => {
		const style = window.getComputedStyle(canvas);
		return style.getPropertyValue("--lo-accent").trim() || style.color;
	};
	let ink = color ?? accent();

	function rain(ctx: CanvasRenderingContext2D) {
		const columns = Math.min(180, Math.ceil(width / (size * 1.25)));
		ctx.font = `${size * 0.88}px ui-monospace, monospace`;
		ctx.textAlign = "center";
		for (let column = 0; column < columns; column++) {
			const seed = 7 * column;
			if (noise(seed) * 100 >= density) continue;
			const x = ((column + 0.5) * width) / columns;
			const length = Math.ceil(8 + 16 * noise(seed + 1));
			const period = height + length * size;
			const distance =
				elapsed * (40 + noise(seed + 2) * 66) + noise(seed + 3) * period;
			const head = distance % period;
			// Stagger the glyph changes along each trail instead of flashing
			// a whole column together every time the head moves one cell.
			const phase = distance / size;
			for (let row = 0; row < length; row++) {
				const y = head - row * size;
				if (y < 0) break;
				if (y > height + size) continue;
				const character = noise(
					column * 4099 + row * 73 + Math.floor(phase / (1 + row / 2)),
				);
				ctx.globalAlpha = row === 0 ? 1 : 0.85 * (1 - row / length) ** 1.2;
				ctx.fillText(
					alphabet[Math.floor(character * alphabet.length)],
					x,
					y,
					size,
				);
			}
		}
	}

	function stars(ctx: CanvasRenderingContext2D) {
		const count = Math.min(480, Math.ceil((width * height * density) / 300000));
		for (let i = 0; i < count; i++) {
			const seed = i * 5;
			const depth = noise(seed);
			const x = (noise(seed + 1) * width + elapsed * (1 + depth * 6)) % width;
			const y = noise(seed + 2) * height;
			const radius = ((0.55 + depth ** 3 * 1.35) * size) / 16;
			ctx.globalAlpha =
				0.66 + 0.3 * Math.sin(elapsed * (0.5 + noise(seed + 3)) + seed);
			ctx.beginPath();
			ctx.arc(x, y, radius, 0, 2 * Math.PI);
			ctx.fill();
		}
	}

	function paint() {
		if (!context || !width || !height) return;
		context.clearRect(0, 0, width, height);
		context.fillStyle = ink;
		if (type === "rain") rain(context);
		else stars(context);
	}

	function tick(now: number) {
		// Cap the decorative layer at 24 fps. Never fast-forward across sleep.
		const delta = now - last;
		if (delta >= 1000 / 24) {
			if (last) elapsed += (speed * Math.min(delta, 100)) / 1000;
			last = now;
			paint();
		}
		frame = requestAnimationFrame(tick);
	}

	function schedule() {
		cancelAnimationFrame(frame);
		last = 0;
		if (!document.hidden && inView && width && height && !still && speed) {
			frame = requestAnimationFrame(tick);
		}
	}

	function resize() {
		width = canvas.clientWidth;
		height = canvas.clientHeight;
		if (width && height) {
			const scale = Math.min(
				window.devicePixelRatio,
				1.5,
				Math.sqrt(maxPixels / (width * height)),
			);
			canvas.width = Math.floor(width * scale);
			canvas.height = Math.floor(height * scale);
			context?.setTransform(scale, 0, 0, scale, 0, 0);
			paint();
		}
		schedule();
	}

	// A still frame must also respond when the user switches themes. Observe
	// the preview host even when its "current" option removes data-theme.
	const palette = color
		? null
		: new window.MutationObserver(() => {
				ink = accent();
				paint();
			});
	const options = { attributes: true, attributeFilter: ["data-theme"] };
	palette?.observe(document.documentElement, options);
	const preview = canvas.closest("[data-backdrop-preview]");
	if (preview) palette?.observe(preview, options);
	const resizeObserver = new ResizeObserver(resize);
	const visibility = new IntersectionObserver(([entry]) => {
		inView = entry.isIntersecting;
		schedule();
	});
	resizeObserver.observe(canvas);
	visibility.observe(canvas);
	document.addEventListener("visibilitychange", schedule);
	resize();
	return () => {
		palette?.disconnect();
		resizeObserver.disconnect();
		visibility.disconnect();
		document.removeEventListener("visibilitychange", schedule);
		cancelAnimationFrame(frame);
	};
}
