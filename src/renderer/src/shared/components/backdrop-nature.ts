import type { ResolvedEffect } from "../../../../shared/backdrops";
import { type Painter, randomSequence, texture } from "./backdrop-painter";

const tau = Math.PI * 2;

// A maple and an almond-shaped leaf share a central rib, with the stem
// pointing down in local space. Paint six detailed sprites at palette change
// so the hot path only has to project and blit each tumbling leaf.
function autumn(tone: (name: string) => string): Painter {
	const atlas = texture(384, 64);
	if (!atlas) return () => {};
	const shapes = [
		new Path2D(
			"M32 50 Q24 47 16 49 L18 43 4 33 9 31 5 20 15 23 17 18 25 29 21 10 27 13 32 1 37 13 44 8 40 28 49 17 50 23 61 18 56 30 61 32 46 43 48 49 Q39 47 32 50Z",
		),
		new Path2D("M32 52 Q8 44 18 21 Q23 10 35 2 Q35 7 43 17 Q57 39 32 52Z"),
	];
	const veins = [
		new Path2D(
			"M32 49 L32 12 M32 43 L13 27 M32 43 L52 26 M32 37 L24 20 M32 37 L40 18 M32 47 L20 43 M32 47 L43 42",
		),
		new Path2D(
			"M32 51 Q28 26 35 8 M31 41 L20 31 M31 41 L43 28 M31 31 L23 20 M31 31 L40 18",
		),
	];
	const stem = new Path2D("M32 49 Q32 57 36 62");
	const red = tone("danger");
	const gold = tone("warning");
	// i18n: ignore Canvas color formula, never displayed as text
	const colors = [red, `color-mix(in oklch, ${red} 48%, ${gold})`, gold];
	for (let i = 0; i < 6; i++) {
		const pigment = colors[i % 3];
		const glaze = atlas.createLinearGradient(13, 9, 50, 49);
		glaze.addColorStop(0, pigment);
		glaze.addColorStop(0.5, `oklch(from ${pigment} l calc(c * 1.45) h)`);
		glaze.addColorStop(1, `oklch(from ${pigment} calc(l * .65) c h)`);
		atlas.fillStyle = glaze;
		atlas.fill(shapes[i % 2]);
		atlas.strokeStyle = tone("sunken");
		atlas.lineWidth = 1.6;
		atlas.globalAlpha = 0.48;
		atlas.stroke(veins[i % 2]);
		atlas.globalAlpha = 1;
		atlas.strokeStyle = pigment;
		atlas.lineWidth = 2.5;
		atlas.stroke(stem);
		atlas.translate(64, 0);
	}

	const random = randomSequence();
	const leaves = Array.from({ length: 72 }, (_, i) => ({
		x: random(),
		y: random(),
		depth: random(),
		phase: random() * tau,
		rate: 0.8 + random() * 0.85,
		angle: random() * tau,
		cell: (i % 6) * 64,
	}));
	return (ctx, t, w, h, scale) => {
		const count = Math.min(leaves.length, Math.ceil((w * h) / 19000) + 4);
		const gust = 36 * Math.sin(t * 0.45);
		ctx.save();
		for (let i = 0; i < count; i++) {
			const leaf = leaves[i];
			const swing = t * leaf.rate + leaf.phase;
			const flutter = Math.sin(swing);
			const angle = leaf.angle + flutter * 1.12 + 0.36 * Math.sin(2.2 * swing);
			// Foreshortening describes the face turning edge-on. Each swing
			// also briefly slows the fall as the blade catches the air.
			const roll = Math.cos(1.37 * swing);
			const span = 0.19 + 0.81 * Math.abs(roll);
			const dx =
				gust + t * (7 + leaf.depth * 11) + (22 + leaf.depth * 15) * flutter;
			const dy = t * (16 + leaf.depth * 32) + 5 * Math.sin(2 * swing);
			const x = ((leaf.x * (w + 48) + dx + w + 96) % (w + 48)) - 24;
			const y = ((leaf.y * (h + 48) + dy + h + 48) % (h + 48)) - 24;
			const size = 13 + leaf.depth * 19;
			const c = scale * Math.cos(angle);
			const s = scale * Math.sin(angle);
			ctx.setTransform(c * span, s * span, -s, c, scale * x, scale * y);
			// Give the central reading column quieter leaves. This depends
			// only on the projected position, never on measuring text.
			const margin = Math.min(
				1,
				6 *
					Math.max(
						0,
						Math.abs(x / w - 0.5) - 0.33,
						Math.abs(y / h - 0.5) - 0.23,
					),
			);
			ctx.globalAlpha =
				(0.55 + leaf.depth * 0.45) *
				(0.9 + roll * 0.1) *
				(0.31 + 0.69 * margin);
			ctx.drawImage(
				atlas.canvas,
				leaf.cell,
				0,
				64,
				64,
				-size / 2,
				-size / 2,
				size,
				size,
			);
		}
		ctx.restore();
	};
}

// Refracted light and sunbeams have the same geometry: a fan of light
// spreads as it travels, then scatters away. Cache one feathered wedge
// instead of constructing a gradient or blurring each shaft on every frame.
function shaft(light: string) {
	const ctx = texture(96, 384);
	if (!ctx) return;
	ctx.fillStyle = light;
	ctx.globalAlpha = 0.12;
	for (let i = 1; i <= 18; i++) {
		const radius = (46 * i) / 18;
		ctx.beginPath();
		ctx.moveTo(48 - radius * 0.23, 0);
		ctx.lineTo(48 + radius * 0.23, 0);
		ctx.lineTo(48 + radius, 384);
		ctx.lineTo(48 - radius, 384);
		ctx.fill();
	}
	ctx.globalAlpha = 1;
	ctx.globalCompositeOperation = "destination-in";
	const fade = ctx.createLinearGradient(0, 0, 0, 384);
	fade.addColorStop(0, light);
	fade.addColorStop(0.46, `color-mix(in srgb, ${light} 36%, transparent)`);
	fade.addColorStop(1, "transparent");
	ctx.fillStyle = fade;
	ctx.fillRect(0, 0, 96, 384);
	return ctx.canvas;
}

function bloom(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	color: string,
	opacity: number,
) {
	ctx.save();
	ctx.translate(x, y);
	ctx.scale(w, h);
	const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
	glow.addColorStop(0, color);
	glow.addColorStop(1, "transparent");
	ctx.fillStyle = glow;
	ctx.globalAlpha = opacity;
	ctx.fillRect(-1, -1, 2, 2);
	ctx.restore();
}

// Looking up from below the waterline, the nearest wavelets occupy the
// top strip. Compress the glints toward the distance and light the ones
// facing the sun. Two independently moving layers break up the reflection.
function ripples(
	ctx: CanvasRenderingContext2D,
	random: () => number,
	light: string,
	sun: number,
) {
	ctx.fillStyle = light;
	for (let i = 0; i < 640; i++) {
		const x = random() * 1024;
		const distance = random();
		const y = distance * distance * 156;
		const width = (9 + random() * 96) * (1 - distance * 0.76);
		const slope = (random() - 0.5) * width * 0.22;
		const bend = width * 0.14 * (random() - 0.5);
		const thickness = 0.4 + random() * width * 0.08;
		const intensity = Math.exp(-(((x - 1024 * sun) / 200) ** 2));
		ctx.globalAlpha =
			(0.08 + 0.38 * intensity) * (1 - distance) * (0.2 + random() * 0.8);
		ctx.beginPath();
		ctx.moveTo(x - width / 2, y - slope);
		ctx.quadraticCurveTo(x, y + bend - thickness, x + width / 2, y + slope);
		ctx.quadraticCurveTo(
			x + width * 0.18,
			y + bend + thickness,
			x - width / 2,
			y - slope,
		);
		ctx.fill();
		// Catch the sun on the crest of existing wavelets. Keep the glints
		// in the drifting surface texture: a separate bright disk below the
		// waterline looks like a lamp hanging in the water.
		if (intensity > 0.65 && distance < 0.53 && slope > 0) {
			ctx.globalAlpha *= 1.65;
			ctx.beginPath();
			ctx.moveTo(x - width * 0.32, y - slope * 0.64);
			ctx.quadraticCurveTo(
				x,
				y + bend - 1.5,
				x + width * 0.32,
				y + slope * 0.64,
			);
			ctx.quadraticCurveTo(
				x,
				y + bend + 1.5,
				x - width * 0.32,
				y - slope * 0.64,
			);
			ctx.fill();
		}
	}
}

// Draw a few branching sprays in front of the skylight. The nearest leaves
// are dark, while finer translucent foliage catches light around each gap.
function canopy(
	ctx: CanvasRenderingContext2D,
	random: () => number,
	tone: (name: string) => string,
	light: string,
) {
	const shade = tone("sunken");
	const green = tone("success");
	// i18n: ignore Canvas color formula, never displayed as text
	const olive = `color-mix(in srgb, ${green} 50%, ${tone("warning")})`;
	const leaf = new Path2D("M0 0 Q.26 -.4 1 0 Q.43 .42 0 0Z");
	for (let i = 0; i < 72; i++) {
		const x = random() * 1024;
		const y = random() ** 2 * 120;
		bloom(
			ctx,
			x,
			y,
			4 + random() * 10,
			5 + random() * 8,
			light,
			(1 - y / 120) * 0.4,
		);
	}
	for (let n = 0; n < 23; n++) {
		const root = random() * 1024;
		const dir = root < 600 ? 1 : -1;
		const length = (80 + random() * 190) * dir;
		const reach =
			(60 + random() * 90) *
			(0.52 + Math.min(1, Math.abs(root - 610) / 250) * 0.48);
		ctx.strokeStyle = shade;
		ctx.lineWidth = 2.5;
		ctx.globalAlpha = 0.82;
		ctx.beginPath();
		ctx.moveTo(root, -10);
		ctx.quadraticCurveTo(
			root + length * 0.25,
			reach * 0.8,
			root + length,
			reach,
		);
		ctx.stroke();
		for (let j = 0; j < 9; j++) {
			const progress = j / 8;
			const x = root + length * (0.5 * progress + 0.5 * progress ** 2);
			const y =
				reach * (1.6 * progress - 0.6 * progress ** 2) -
				10 * (1 - progress) ** 2;
			const tx = x + dir * (16 + random() * 56);
			const ty = y + (random() - 0.48) * 72;
			ctx.globalAlpha = 0.68;
			ctx.lineWidth = 1.3;
			ctx.beginPath();
			ctx.moveTo(x, y);
			ctx.lineTo(tx, ty);
			ctx.stroke();
			for (let k = 0; k < 7; k++) {
				const size = 9 + random() * 25;
				const placement = 0.4 + random() * 0.6;
				ctx.save();
				ctx.translate(x + (tx - x) * placement, y + (ty - y) * placement);
				ctx.rotate(Math.atan2(ty - y, tx - x) + (random() - 0.5) * 2.9);
				ctx.scale(size, size * (0.75 + random()));
				ctx.globalAlpha = 0.52 + random() * 0.46;
				const lit = random() >= 0.84;
				ctx.fillStyle = lit ? olive : shade;
				if (lit) ctx.globalAlpha *= 0.24;
				ctx.fill(leaf);
				ctx.restore();
			}
		}
	}
}

function sunbeams(forest: boolean, tone: (name: string) => string): Painter {
	const random = randomSequence();
	const light = forest
		? `color-mix(in srgb, ${tone("warning")} 47%, ${tone("ink")})`
		: `color-mix(in srgb, ${tone("info")} 36%, ${tone("ink")})`;
	// i18n: ignore Canvas color formula, never displayed as text
	const blue = `oklch(from ${tone("info")} calc(l * 0.84) calc(c * 1.65) h)`;
	// i18n: ignore Canvas color formula, never displayed as text
	const green = `color-mix(in srgb, ${tone("success")} 48%, ${forest ? tone("warning") : tone("info")})`;
	const sun = forest ? 0.62 : 0.38;
	const air = texture(640, 384);
	const ceiling = texture(1024, 192);
	const rays = shaft(light);
	if (!air || !ceiling || !rays) return () => {};
	bloom(air, 320, -50, 660, 430, forest ? green : blue, forest ? 0.19 : 0.46);
	bloom(
		air,
		640 * sun,
		-32,
		365,
		235,
		forest ? tone("warning") : green,
		forest ? 0.38 : 0.42,
	);
	if (forest) {
		bloom(air, 640 * sun, 0, 141, 103, light, 0.78);
		bloom(air, 640 * sun, 14, 45, 24, light, 0.85);
		canopy(ceiling, random, tone, light);
		// Scatter sunlight into the translucent leaf edges around a
		// small break in the canopy. The surface moves over this opening.
		bloom(ceiling, 628, 30, 84, 78, light, 0.53);
		bloom(ceiling, 628, 30, 18, 18, light, 0.9);
		bloom(ceiling, 557, 48, 12, 10, light, 0.48);
		bloom(ceiling, 694, 16, 22, 14, light, 0.56);
		bloom(ceiling, 301, 66, 14, 11, light, 0.35);
	} else {
		// Underwater, only diffuse light reaches the air texture. Its
		// source stays outside the frame, above the wavelets.
		bloom(air, 640 * sun, -15, 210, 85, light, 0.44);
		ripples(ceiling, random, light, sun);
	}

	// Protect the first lines of a transcript from bright glints without
	// subduing the rays lower down. Paint this falloff into the texture so
	// it costs no extra compositor or mask pass when the surface moves.
	const shade = ceiling.createLinearGradient(0, 0, 0, 192);
	shade.addColorStop(0.35, tone("canvas"));
	shade.addColorStop(1, "transparent");
	ceiling.globalAlpha = 0.29;
	ceiling.fillStyle = shade;
	ceiling.fillRect(0, 0, 1024, 192);

	const beams = Array.from({ length: forest ? 12 : 19 }, (_, i) => {
		const direction = random() - 0.5;
		return {
			start: sun + direction * (forest ? 0.28 : 0.44),
			dx: direction * (forest ? 0.54 : 0.92) + (forest ? -0.23 : 0.11),
			fraction: i % 3 === 0 ? 0.18 + random() * 0.13 : 0.025 + random() * 0.1,
			speed: (0.25 + random() * 0.44) * (forest ? 0.65 : 1),
			strength:
				((forest ? 0.25 : 0.14) + random() * 0.22) * (1 - Math.abs(direction)),
			length: (forest ? 0.61 : 0.48) + random() * (forest ? 0.48 : 0.56),
			phase: random() * tau,
		};
	});
	const motes = Array.from({ length: 66 }, () => ({
		x: random(),
		y: random(),
		radius: 0.45 + random() * 0.85,
		phase: random() * tau,
		speed: 1.5 + random() * 4,
	}));
	return (ctx, t, w, h, scale) => {
		ctx.save();
		ctx.drawImage(air.canvas, 0, 0, w, h);
		for (let i = 0; i < beams.length; i++) {
			const b = beams[i];
			const phase = t * b.speed + b.phase;
			const x = w * (b.start + 0.009 * Math.sin(phase));
			const length = h * b.length;
			const sway = (forest ? 0.014 : 0.044) * Math.sin(phase * 0.73);
			const offset = w * (b.dx + sway);
			ctx.setTransform(
				scale,
				0,
				(scale * offset) / length,
				scale,
				scale * x,
				0,
			);
			ctx.globalAlpha = b.strength * (0.71 + 0.29 * Math.cos(phase));
			ctx.drawImage(rays, (-w * b.fraction) / 2, 0, w * b.fraction, length);
		}
		ctx.setTransform(scale, 0, 0, scale, 0, 0);
		const ceilingHeight = Math.min(forest ? 215 : 162, h * 0.28, w * 0.3);
		const wind = (forest ? 0.005 : 0.018) * Math.sin(t * 0.46);
		ctx.globalAlpha = 1;
		ctx.drawImage(
			ceiling.canvas,
			w * (wind - 0.04),
			0,
			w * 1.08,
			ceilingHeight,
		);
		if (!forest) {
			ctx.globalAlpha = 0.56;
			ctx.drawImage(
				ceiling.canvas,
				w * (-wind - 0.08),
				0,
				w * 1.16,
				ceilingHeight * (0.72 + 0.12 * Math.cos(t * 0.38)),
			);
		}
		ctx.globalAlpha = 0.14;
		ctx.fillStyle = light;
		ctx.beginPath();
		const count = Math.min(motes.length, Math.ceil((w * h) / 16500));
		for (let i = 0; i < count; i++) {
			const m = motes[i];
			const x =
				((m.x * w + Math.sin(t * 0.6 + m.phase) * 9 + w + 12) % (w + 6)) - 3;
			const y = ((m.y * h + t * m.speed) % (h + 6)) - 3;
			ctx.moveTo(x + m.radius, y);
			ctx.arc(x, y, m.radius, 0, tau);
		}
		ctx.fill();
		ctx.restore();
	};
}

/** Create palette-bound textures once. The caller owns the existing
 * attention/visibility clock and supplies current dimensions on resize. */
export function naturePainter(
	type: ResolvedEffect["type"],
	style: CSSStyleDeclaration,
): Painter | undefined {
	const tone = (name: string) =>
		style.getPropertyValue(`--lo-${name}`).trim() || style.color;
	switch (type) {
		case "leaves":
			return autumn(tone);
		case "ocean":
			return sunbeams(false, tone);
		case "forest":
			return sunbeams(true, tone);
	}
}
