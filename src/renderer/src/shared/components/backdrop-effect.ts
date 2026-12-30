import type { BackdropEffect } from "../../../../shared/backdrops";
import { windowAttention } from "../lib/window-attention";

const glyphs = "0123456789ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎ";
const maxPixels = 2_100_000;
const FRAME_MS = 1000 / 24;
const RAF_LEEWAY_MS = 2;
const RAIN_ALPHA_BUCKETS = 12;
const RAIN_MIN_TRAIL_ALPHA = 0.06;
const RAIN_MAX_TRAIL_ALPHA = 0.85;
const STAR_ALPHA_BUCKETS = 8;
const STAR_MIN_ALPHA = 0.36;
const STAR_ALPHA_SPAN = 0.6;

const RAIN_BUCKET_ALPHAS = Float32Array.from(
	{ length: RAIN_ALPHA_BUCKETS },
	(_, index) =>
		index === RAIN_ALPHA_BUCKETS - 1
			? 1
			: RAIN_MIN_TRAIL_ALPHA +
				(index / (RAIN_ALPHA_BUCKETS - 2)) *
					(RAIN_MAX_TRAIL_ALPHA - RAIN_MIN_TRAIL_ALPHA),
);

const STAR_BUCKET_ALPHAS = Float32Array.from(
	{ length: STAR_ALPHA_BUCKETS },
	(_, index) =>
		STAR_MIN_ALPHA + (index / (STAR_ALPHA_BUCKETS - 1)) * STAR_ALPHA_SPAN,
);

type RainColumn = {
	column: number;
	x: number;
	length: number;
	period: number;
	speedPx: number;
	baseOffset: number;
	rowBuckets: Uint8Array;
};

type GlyphAtlas = {
	canvas: HTMLCanvasElement;
	cellPxW: number;
	cellPxH: number;
	drawW: number;
	drawH: number;
	halfDrawW: number;
	baselineY: number;
};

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
	const canUseAtlas =
		type === "rain" &&
		typeof document !== "undefined" &&
		typeof document.createElement === "function" &&
		typeof context.drawImage === "function";

	let width = 0;
	let height = 0;
	let prevWidth = 0;
	let prevHeight = 0;
	let prevPixelWidth = 0;
	let prevPixelHeight = 0;
	let prevScale = 0;
	let initialized = false;
	let elapsed = 0;
	let last = 0;
	let frame = 0;
	let timer: ReturnType<typeof setTimeout> | 0 = 0;
	let inView = false;
	let attended = windowAttention.attended();
	let disposed = false;

	// Canvas2D in the desktop renderer can resolve the literal "currentColor"
	// to black. Read the concrete token on *this* canvas (a preview can have
	// a different palette from the window). Keep style reads off the frame path.
	const accent = () => {
		const style = window.getComputedStyle(canvas);
		return style.getPropertyValue("--lo-accent").trim() || style.color;
	};
	let ink = color ?? accent();

	// Pre-rendered sprite sheet for rain glyphs so frames blit cached textures
	// via drawImage instead of re-shaping/rasterizing thousands of fillText calls.
	let atlas: GlyphAtlas | null = null;
	let atlasInk = "";
	let atlasScale = 0;

	// Precomputed geometry & zero-allocation per-frame bucket buffers.
	let rainColumns: RainColumn[] = [];
	let rainDrawGlyph = new Uint16Array(0);
	let rainDrawX = new Float32Array(0);
	let rainDrawY = new Float32Array(0);
	let rainDrawNext = new Int32Array(0);
	const rainBucketHead = new Int32Array(RAIN_ALPHA_BUCKETS);

	let starCount = 0;
	let starX0 = new Float32Array(0);
	let starY = new Float32Array(0);
	let starSpeed = new Float32Array(0);
	let starRadius = new Float32Array(0);
	let starSeed = new Float32Array(0);
	let starTwinkle = new Float32Array(0);
	let starCurX = new Float32Array(0);
	let starNext = new Int32Array(0);
	const starBucketHead = new Int32Array(STAR_ALPHA_BUCKETS);

	function ensureAtlas(scale: number) {
		if (!canUseAtlas || !scale || alphabet.length === 0) {
			atlas = null;
			return;
		}
		if (atlas && atlasInk === ink && atlasScale === scale) return;
		const atlasCanvas = document.createElement("canvas");
		const atlasCtx = atlasCanvas.getContext?.("2d");
		if (!atlasCtx) {
			atlas = null;
			return;
		}
		const cellW = Math.ceil(size * 1.25);
		const cellH = Math.ceil(size * 1.45);
		const baselineY = Math.ceil(size * 1.05);
		const cellPxW = Math.max(1, Math.ceil(cellW * scale));
		const cellPxH = Math.max(1, Math.ceil(cellH * scale));
		const drawW = cellPxW / scale;
		const drawH = cellPxH / scale;
		atlasCanvas.width = cellPxW * alphabet.length;
		atlasCanvas.height = cellPxH;
		if (typeof atlasCtx.setTransform === "function") {
			atlasCtx.setTransform(scale, 0, 0, scale, 0, 0);
		}
		atlasCtx.font = `${size * 0.88}px ui-monospace, monospace`;
		atlasCtx.textAlign = "center";
		atlasCtx.fillStyle = ink;
		for (let i = 0; i < alphabet.length; i++) {
			atlasCtx.fillText(alphabet[i], i * drawW + drawW / 2, baselineY, size);
		}
		atlas = {
			canvas: atlasCanvas,
			cellPxW,
			cellPxH,
			drawW,
			drawH,
			halfDrawW: drawW / 2,
			baselineY,
		};
		atlasInk = ink;
		atlasScale = scale;
	}

	function rebuildGeometry() {
		if (type === "rain") {
			const columns = Math.min(180, Math.ceil(width / (size * 1.25)));
			const active: RainColumn[] = [];
			let maxDraws = 0;
			for (let column = 0; column < columns; column++) {
				const seed = 7 * column;
				if (noise(seed) * 100 >= density) continue;
				const length = Math.ceil(8 + 16 * noise(seed + 1));
				const period = height + length * size;
				const rowBuckets = new Uint8Array(length);
				rowBuckets[0] = RAIN_ALPHA_BUCKETS - 1;
				for (let row = 1; row < length; row++) {
					const raw = RAIN_MAX_TRAIL_ALPHA * (1 - row / length) ** 1.2;
					const normalized =
						(raw - RAIN_MIN_TRAIL_ALPHA) /
						(RAIN_MAX_TRAIL_ALPHA - RAIN_MIN_TRAIL_ALPHA);
					rowBuckets[row] = Math.max(
						0,
						Math.min(
							RAIN_ALPHA_BUCKETS - 2,
							Math.round(normalized * (RAIN_ALPHA_BUCKETS - 2)),
						),
					);
				}
				active.push({
					column,
					x: ((column + 0.5) * width) / columns,
					length,
					period,
					speedPx: 40 + noise(seed + 2) * 66,
					baseOffset: noise(seed + 3) * period,
					rowBuckets,
				});
				maxDraws += length;
			}
			rainColumns = active;
			if (rainDrawGlyph.length < maxDraws) {
				rainDrawGlyph = new Uint16Array(maxDraws);
				rainDrawX = new Float32Array(maxDraws);
				rainDrawY = new Float32Array(maxDraws);
				rainDrawNext = new Int32Array(maxDraws);
			}
			return;
		}

		starCount = Math.min(480, Math.ceil((width * height * density) / 300000));
		starX0 = new Float32Array(starCount);
		starY = new Float32Array(starCount);
		starSpeed = new Float32Array(starCount);
		starRadius = new Float32Array(starCount);
		starSeed = new Float32Array(starCount);
		starTwinkle = new Float32Array(starCount);
		starCurX = new Float32Array(starCount);
		starNext = new Int32Array(starCount);
		for (let i = 0; i < starCount; i++) {
			const seed = i * 5;
			const depth = noise(seed);
			starX0[i] = noise(seed + 1) * width;
			starY[i] = noise(seed + 2) * height;
			starSpeed[i] = 1 + depth * 6;
			starRadius[i] = ((0.55 + depth ** 3 * 1.35) * size) / 16;
			starSeed[i] = seed;
			starTwinkle[i] = 0.5 + noise(seed + 3);
		}
	}

	function rain(ctx: CanvasRenderingContext2D) {
		const alphabetLen = alphabet.length;
		if (!alphabetLen) return;
		rainBucketHead.fill(-1);
		let drawCount = 0;
		const limitY = height + size;
		for (let i = 0; i < rainColumns.length; i++) {
			const col = rainColumns[i];
			const distance = elapsed * col.speedPx + col.baseOffset;
			const head = distance % col.period;
			// Stagger the glyph changes along each trail instead of flashing
			// a whole column together every time the head moves one cell.
			const phase = distance / size;
			const colSeedBase = col.column * 4099;
			for (let row = 0; row < col.length; row++) {
				const y = head - row * size;
				if (y < 0) break;
				if (y > limitY) continue;
				const character = noise(
					colSeedBase + row * 73 + Math.floor(phase / (1 + row / 2)),
				);
				const bucket = col.rowBuckets[row];
				const idx = drawCount++;
				rainDrawGlyph[idx] = Math.floor(character * alphabetLen);
				rainDrawX[idx] = col.x;
				rainDrawY[idx] = y;
				rainDrawNext[idx] = rainBucketHead[bucket];
				rainBucketHead[bucket] = idx;
			}
		}

		if (atlas) {
			const sheet = atlas.canvas;
			const cellPxW = atlas.cellPxW;
			const cellPxH = atlas.cellPxH;
			const drawW = atlas.drawW;
			const drawH = atlas.drawH;
			const halfDrawW = atlas.halfDrawW;
			const baselineY = atlas.baselineY;
			for (let b = 0; b < RAIN_ALPHA_BUCKETS; b++) {
				let idx = rainBucketHead[b];
				if (idx === -1) continue;
				ctx.globalAlpha = RAIN_BUCKET_ALPHAS[b];
				while (idx !== -1) {
					ctx.drawImage(
						sheet,
						rainDrawGlyph[idx] * cellPxW,
						0,
						cellPxW,
						cellPxH,
						rainDrawX[idx] - halfDrawW,
						rainDrawY[idx] - baselineY,
						drawW,
						drawH,
					);
					idx = rainDrawNext[idx];
				}
			}
		} else {
			ctx.font = `${size * 0.88}px ui-monospace, monospace`;
			ctx.textAlign = "center";
			for (let b = 0; b < RAIN_ALPHA_BUCKETS; b++) {
				let idx = rainBucketHead[b];
				if (idx === -1) continue;
				ctx.globalAlpha = RAIN_BUCKET_ALPHAS[b];
				while (idx !== -1) {
					ctx.fillText(
						alphabet[rainDrawGlyph[idx]],
						rainDrawX[idx],
						rainDrawY[idx],
						size,
					);
					idx = rainDrawNext[idx];
				}
			}
		}
		ctx.globalAlpha = 1;
	}

	function stars(ctx: CanvasRenderingContext2D) {
		starBucketHead.fill(-1);
		const maxBucket = STAR_ALPHA_BUCKETS - 1;
		for (let i = 0; i < starCount; i++) {
			starCurX[i] = (starX0[i] + elapsed * starSpeed[i]) % width;
			const alpha =
				0.66 + 0.3 * Math.sin(elapsed * starTwinkle[i] + starSeed[i]);
			const bucket = Math.max(
				0,
				Math.min(
					maxBucket,
					Math.round(((alpha - STAR_MIN_ALPHA) / STAR_ALPHA_SPAN) * maxBucket),
				),
			);
			starNext[i] = starBucketHead[bucket];
			starBucketHead[bucket] = i;
		}
		const hasMoveTo = typeof ctx.moveTo === "function";
		const fullCircle = 2 * Math.PI;
		for (let b = 0; b < STAR_ALPHA_BUCKETS; b++) {
			let idx = starBucketHead[b];
			if (idx === -1) continue;
			ctx.globalAlpha = STAR_BUCKET_ALPHAS[b];
			ctx.beginPath();
			while (idx !== -1) {
				const x = starCurX[idx];
				const y = starY[idx];
				const r = starRadius[idx];
				if (hasMoveTo) ctx.moveTo(x + r, y);
				ctx.arc(x, y, r, 0, fullCircle);
				idx = starNext[idx];
			}
			ctx.fill();
		}
		ctx.globalAlpha = 1;
	}

	function paint() {
		if (!context || !width || !height) return;
		context.clearRect(0, 0, width, height);
		context.fillStyle = ink;
		if (type === "rain") rain(context);
		else stars(context);
	}

	function canAnimate() {
		return (
			!disposed &&
			!document.hidden &&
			attended &&
			inView &&
			width > 0 &&
			height > 0 &&
			!still &&
			Boolean(speed)
		);
	}

	function clearScheduled() {
		if (frame) {
			cancelAnimationFrame(frame);
			frame = 0;
		}
		if (timer) {
			clearTimeout(timer);
			timer = 0;
		}
	}

	function scheduleNextFrame(delayMs: number) {
		if (!canAnimate()) return;
		// Wake on a 24Hz timer instead of spinning rAF at 120Hz between paints.
		if (typeof setTimeout === "function") {
			timer = setTimeout(() => {
				timer = 0;
				if (canAnimate()) frame = requestAnimationFrame(tick);
			}, delayMs);
		} else {
			frame = requestAnimationFrame(tick);
		}
	}

	function tick(now: number) {
		frame = 0;
		if (!canAnimate()) return;
		// Cap the decorative layer at 24 fps. Never fast-forward across sleep.
		const delta = last ? now - last : FRAME_MS;
		if (delta < FRAME_MS - RAF_LEEWAY_MS) {
			scheduleNextFrame(Math.max(0, FRAME_MS - delta - 4));
			return;
		}
		if (last) elapsed += (speed * Math.min(delta, 100)) / 1000;
		last = now;
		const startMs =
			typeof performance !== "undefined" ? performance.now() : now;
		paint();
		const spent =
			typeof performance !== "undefined"
				? Math.max(0, performance.now() - startMs)
				: 0;
		scheduleNextFrame(Math.max(0, FRAME_MS - spent - 4));
	}

	function schedule() {
		if (!canAnimate()) {
			clearScheduled();
			last = 0;
			return;
		}
		if (frame || timer) return;
		last = 0;
		frame = requestAnimationFrame(tick);
	}

	function resize() {
		width = canvas.clientWidth;
		height = canvas.clientHeight;
		if (width && height) {
			const scale = Math.min(
				window.devicePixelRatio || 1,
				1.5,
				Math.sqrt(maxPixels / (width * height)),
			);
			const nextPixelWidth = Math.floor(width * scale);
			const nextPixelHeight = Math.floor(height * scale);
			const dimsChanged =
				!initialized ||
				width !== prevWidth ||
				height !== prevHeight ||
				nextPixelWidth !== prevPixelWidth ||
				nextPixelHeight !== prevPixelHeight ||
				scale !== prevScale;
			if (dimsChanged) {
				initialized = true;
				prevWidth = width;
				prevHeight = height;
				prevPixelWidth = nextPixelWidth;
				prevPixelHeight = nextPixelHeight;
				prevScale = scale;
				canvas.width = nextPixelWidth;
				canvas.height = nextPixelHeight;
				context?.setTransform(scale, 0, 0, scale, 0, 0);
				rebuildGeometry();
				if (type === "rain") ensureAtlas(scale);
				paint();
			}
		}
		schedule();
	}

	// A still frame must also respond when the user switches themes. Observe
	// the preview host even when its "current" option removes data-theme.
	const palette = color
		? null
		: new window.MutationObserver(() => {
				ink = accent();
				if (type === "rain" && atlasInk !== ink) ensureAtlas(prevScale);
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
	const unsubAttention = windowAttention.subscribe((next) => {
		attended = next;
		schedule();
	});
	resizeObserver.observe(canvas);
	visibility.observe(canvas);
	document.addEventListener("visibilitychange", schedule);
	resize();
	return () => {
		disposed = true;
		unsubAttention();
		palette?.disconnect();
		resizeObserver.disconnect();
		visibility.disconnect();
		document.removeEventListener("visibilitychange", schedule);
		clearScheduled();
		atlas = null;
	};
}
