import type { ResolvedEffect } from "../../../../shared/backdrops";
import { hexagons } from "./backdrop-hexagons";
import { type Painter, texture } from "./backdrop-painter";

type Tone = (token: string) => string;

// A bundle of threads twists as their two sets of control points cross.
// Bake both the curved linework and its softer shadows into a transparent
// corner texture. The two folds differ so the dock doesn't simply mirror
// the greeting. Neither ribbon passes through the central reading column.
function fold(tone: Tone, light: boolean, lower: boolean) {
	const ctx = texture(960, 600);
	if (!ctx) return;
	const green = tone("accent");
	const gold = tone("warning");
	const ink = tone("ink");
	// i18n: ignore Canvas color formula, never displayed as text
	const sage = `color-mix(in srgb, ${green} 55%, ${ink})`;
	// i18n: ignore Canvas color formula, never displayed as text
	const amber = `color-mix(in srgb, ${gold} 70%, ${ink})`;
	const gradient = ctx.createLinearGradient(0, 0, 888, 0);
	gradient.addColorStop(0, lower ? gold : green);
	gradient.addColorStop(0.28, lower ? amber : sage);
	gradient.addColorStop(0.55, lower ? sage : green);
	gradient.addColorStop(1, lower ? green : gold);
	const pool = ctx.createRadialGradient(130, 70, 0, 130, 70, 500);
	const tint = lower ? gold : green;
	pool.addColorStop(0, tint);
	// i18n: ignore Canvas color formula, never displayed as text
	pool.addColorStop(1, `rgb(from ${tint} r g b / 0)`);
	ctx.fillStyle = pool;
	ctx.globalAlpha = light ? 0.052 : 0.117;
	ctx.fillRect(0, 0, 960, 600);
	const shadow = tone("sunken");
	const count = 38;
	for (let i = 0; i < count; i++) {
		const p = i / count;
		ctx.beginPath();
		if (lower) {
			ctx.moveTo(-12, 515 - 416 * p);
			ctx.bezierCurveTo(
				177,
				482 - 473 * p,
				316,
				238 - 38 * p,
				475,
				199 - 19 * p,
			);
			ctx.bezierCurveTo(629, 161, 692, 195 - 451 * p, 918, -90 - 250 * p);
		} else {
			ctx.moveTo(-12, 515 - 420 * p);
			ctx.bezierCurveTo(
				167,
				497 - 468 * p,
				241,
				155 + 63 * p,
				412,
				162 - 46 * p,
			);
			ctx.bezierCurveTo(
				594,
				170 - 161 * p,
				675,
				244 - 515 * p,
				918,
				-83 - 290 * p,
			);
		}
		const strength = 0.42 + 0.58 * Math.sin(Math.PI * p);
		ctx.strokeStyle = gradient;
		ctx.globalAlpha = (light ? 0.17 : 0.3) * strength;
		ctx.lineWidth = i % 7 === 1 ? 2.1 : 1.5;
		ctx.stroke();
		ctx.strokeStyle = i % 2 ? shadow : gradient;
		ctx.lineWidth = 14;
		ctx.globalAlpha = (light ? 0.016 : 0.028) * strength;
		ctx.stroke();
	}
	return ctx.canvas;
}

function contours(tone: Tone, light: boolean): Painter {
	const top = fold(tone, light, false);
	const bottom = fold(tone, light, true);
	const sheen = texture(256, 128);
	if (!top || !bottom || !sheen) return () => {};
	sheen.scale(2, 1);
	const glow = sheen.createRadialGradient(64, 64, 0, 64, 64, 64);
	// Fall off to the same hue at zero alpha. Canvas interpolation to
	// transparent black would leave a dark spot on the light paper.
	const shine = light ? tone("elevated") : tone("accent");
	glow.addColorStop(0, shine);
	// i18n: ignore Canvas color formula, never displayed as text
	glow.addColorStop(1, `rgb(from ${shine} r g b / 0)`);
	sheen.fillStyle = glow;
	sheen.fillRect(0, 0, 128, 128);
	return (ctx, t, w, h, scale) => {
		ctx.save();
		// Downsample the fine threads together on narrow panes. Bilinear
		// sampling alone makes individual lines wink in and out as they move.
		ctx.imageSmoothingQuality = "medium";
		// Integer harmonics of the same 24-second cycle keep both position
		// and velocity continuous. The folds and the sheen crest at different
		// times, so the whole pattern never stops and changes direction.
		const phase = (2 * Math.PI * t) / 24;
		const a = Math.sin(phase);
		const b = 0.86 * Math.cos(phase) + 0.14 * Math.cos(2 * phase);
		const c = 0.84 * Math.sin(phase + 2) + 0.16 * Math.sin(2 * phase + 2);
		const sx = (scale * w) / 960;
		const sy = (scale * h) / 600;
		// Keep the open ends outside the viewport for any aspect ratio.
		ctx.setTransform(
			(0.82 + 0.035 * b) * sx,
			0.025 * a * sy,
			0.02 * b * sx,
			(0.6 + 0.04 * a) * sy,
			-32 * sx,
			-26 * sy,
		);
		ctx.drawImage(top, 0, 0);
		ctx.globalAlpha = light ? 0.26 : 0.125;
		ctx.drawImage(sheen.canvas, 210 + 167 * c, 68 - 21 * c, 360, 156);
		ctx.globalAlpha = 1;
		ctx.setTransform(
			-(0.63 + 0.036 * c) * sx,
			(0.025 + 0.02 * b) * sy,
			-0.065 * sx,
			-(0.78 + 0.05 * b) * sy,
			1032 * sx,
			638 * sy,
		);
		ctx.drawImage(bottom, 0, 0);
		ctx.restore();
	};
}

export function brandPainter(
	type: ResolvedEffect["type"],
	style: CSSStyleDeclaration,
): Painter | undefined {
	const tone = (name: string) =>
		style.getPropertyValue(`--lo-${name}`).trim() || style.color;
	if (type === "hexagons")
		return hexagons(tone("accent"), tone("elevated"), tone("ink"));
	if (type === "contours") return contours(tone, style.colorScheme === "light");
}
