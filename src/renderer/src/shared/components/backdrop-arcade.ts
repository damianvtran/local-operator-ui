import type { ResolvedEffect } from "../../../../shared/backdrops";
import { type Painter, randomSequence, texture } from "./backdrop-painter";

type Tone = (role: string) => string;

// A broad, faint second stroke gives the wires a halo without blurring a
// window-sized layer. Batch an entire plane in the same path.
function neon(
	ctx: CanvasRenderingContext2D,
	color: string | CanvasGradient,
	width: number,
	alpha: number,
) {
	ctx.strokeStyle = color;
	ctx.lineWidth = width * 4;
	ctx.globalAlpha = alpha * 0.13;
	ctx.stroke();
	ctx.lineWidth = width;
	ctx.globalAlpha = alpha;
	ctx.stroke();
}

function sunset(tone: Tone): Painter {
	const pink = tone("accent-active");
	const coral = tone("accent");
	const violet = tone("accent-alt");
	const mint = tone("info");
	const sky = texture(2016, 504);
	if (sky) {
		sky.scale(0.7, 0.7);
		sky.translate(720, 0);
		const random = randomSequence();
		const haze = sky.createRadialGradient(720, 510, 90, 720, 510, 640);
		haze.addColorStop(0, pink);
		haze.addColorStop(1, "transparent");
		sky.fillStyle = haze;
		sky.globalAlpha = 0.72;
		sky.fillRect(0, 0, 1440, 720);
		sky.fillStyle = tone("ink");
		for (let i = 0; i < 140; i++) {
			const size = 0.7 + random() * 2;
			sky.globalAlpha = random();
			sky.fillRect(random() * 2880 - 720, random() * 540, size, size);
		}
		const disc = sky.createLinearGradient(0, 196, 0, 586);
		disc.addColorStop(0, tone("warning"));
		disc.addColorStop(0.45, tone("danger"));
		disc.addColorStop(1, pink);
		sky.save();
		sky.beginPath();
		sky.arc(720, 391, 195, 0, 2 * Math.PI);
		sky.clip();
		sky.globalAlpha = 1;
		sky.fillStyle = disc;
		sky.fillRect(525, 196, 390, 160);
		for (let i = 0; i < 9; i++)
			sky.fillRect(525, 360 + i * 27, 390, 24 - i * 2.4);
		sky.restore();

		// Two folded silhouettes leave a pass at the vanishing point.
		for (let layer = 0; layer < 2; layer++) {
			sky.beginPath();
			sky.moveTo(-720, 720);
			for (let x = -720; x <= 2160; x += 48) {
				const rise =
					Math.min(Math.abs(x - 720), 780) * (0.23 + random() * 0.36);
				sky.lineTo(x, 690 + 25 * layer - rise * (1 - layer * 0.42));
			}
			sky.lineTo(2160, 720);
			sky.fillStyle = tone("canvas");
			sky.globalAlpha = 0.86;
			sky.fill();
			neon(sky, layer ? violet : pink, 2, 0.84);
		}
	}
	let gradientHeight = 0;
	let fade: CanvasGradient;
	let rows: CanvasGradient;
	return (ctx, seconds, w, h) => {
		const horizon = h * 0.56;
		const depth = h - horizon;
		const span = Math.max(w, horizon * 4);
		ctx.save();
		// Crop sky on narrow panes, keeping the sun circular even in previews.
		if (sky) ctx.drawImage(sky.canvas, (w - span) / 2, 0, span, horizon);
		const pitch = Math.max(w / 9, h / 7);
		const line = Math.max(1, h / 640);
		ctx.beginPath();
		if (gradientHeight !== h) {
			gradientHeight = h;
			fade = ctx.createLinearGradient(0, horizon, 0, h);
			fade.addColorStop(0, "transparent");
			fade.addColorStop(0.26, violet);
			fade.addColorStop(1, mint);
			rows = ctx.createLinearGradient(0, horizon, 0, h);
			rows.addColorStop(0.12, "transparent");
			rows.addColorStop(0.33, pink);
			rows.addColorStop(1, coral);
		}
		for (let i = -28; i <= 28; i++) {
			ctx.moveTo(w / 2, horizon);
			ctx.lineTo(w / 2 + i * pitch, h);
		}
		neon(ctx, fade, line, 0.76);
		// Equidistant world rows accelerate toward the viewer under projection.
		// Start just outside the frame so the integer wrap never blinks.
		ctx.beginPath();
		const phase = (seconds * 0.85) % 1;
		for (let i = 0; i < 22; i++) {
			const y = horizon + (depth * 3) / (3 + i - phase);
			ctx.moveTo(0, y);
			ctx.lineTo(w, y);
		}
		neon(ctx, rows, line * 1.4, 0.98);
		ctx.beginPath();
		ctx.moveTo(0, horizon);
		ctx.lineTo(w, horizon);
		neon(ctx, mint, line, 0.95);
		ctx.restore();
	};
}

// In plan view the course is a staircase turned 45 degrees. The light
// walls take square corners; round only the rider's path. The two opposing
// turns meet the straight runs at full speed.
function arena(tone: Tone): Painter {
	const cyan = tone("accent");
	const gold = tone("warning");
	const blue = tone("info");
	const ground = tone("canvas");
	const core = tone("ink");
	// The distant ring turns with the camera but has negligible parallax.
	// Paint its stepped silhouettes only when the palette changes.
	const skyline = texture(2048, 448);
	if (skyline) {
		const random = randomSequence();
		const haze = skyline.createLinearGradient(0, 40, 0, 448);
		haze.addColorStop(0, "transparent");
		haze.addColorStop(1, blue);
		skyline.fillStyle = haze;
		skyline.globalAlpha = 0.45;
		skyline.fillRect(0, 0, 2048, 448);
		skyline.beginPath();
		for (let i = 0; i < 32; i++) {
			const left = i * 64;
			const roof = 40 + random() * 260;
			skyline.moveTo(left, 448);
			skyline.lineTo(left, roof + 22);
			skyline.lineTo(left + 22, roof);
			skyline.lineTo(left + 54, roof);
			skyline.lineTo(left + 54, 448);
			skyline.moveTo(left + 22, roof);
			skyline.lineTo(left + 22, 448);
			skyline.moveTo(left + 28, roof + 12);
			skyline.lineTo(left + 48, roof + 12);
		}
		skyline.fillStyle = ground;
		skyline.globalAlpha = 0.6;
		skyline.fill();
		neon(skyline, blue, 2.2, 0.78);
	}
	const corner = (index: number) => (index % 2 ? 8 : -8);
	return (ctx, seconds, w, h) => {
		const z = (seconds * 4 + 8) % 32;
		const nearest = Math.round(z / 16);
		const offset = z - nearest * 16;
		const sign = corner(nearest) / 8;
		// Look a fraction of a second into each corner instead of staring
		// into a solid wall until the rider reaches the apex.
		const turn = Math.min(1, Math.max(-1, (offset + 1.5) / 4));
		const x =
			sign *
			(8 -
				(Math.abs(offset) < 4 ? 2 + (offset * offset) / 8 : Math.abs(offset)));
		const yaw = ((-sign * Math.PI) / 4) * Math.sin((turn * Math.PI) / 2);
		const sin = Math.sin(yaw);
		const cos = Math.cos(yaw);
		const lens = Math.max(w * 0.44, h * 0.52);
		const wire = Math.max(0.9, h / 600);
		ctx.save();
		ctx.translate(w / 2, h * 0.57);
		ctx.rotate(sign * 0.052 * (1 - turn * turn));
		if (skyline) {
			const span = Math.max(w * 1.22, h * 2.36);
			const shift = -yaw * lens;
			const left = shift - span / 2;
			const height = (span * 448) / 2048;
			ctx.drawImage(skyline.canvas, left, -height, span, height);
			ctx.drawImage(
				skyline.canvas,
				left + (shift < 0 ? span : -span),
				-height,
				span,
				height,
			);
		}
		// Clip in camera space before dividing by depth. A vertical face and
		// its illuminated edges then share precisely the same clipped ends.
		function project(
			ax: number,
			az: number,
			bx: number,
			bz: number,
			color?: string,
		) {
			let u = (ax - x) * cos - (az - z) * sin;
			let v = (bx - x) * cos - (bz - z) * sin;
			let a = (ax - x) * sin + (az - z) * cos;
			let b = (bx - x) * sin + (bz - z) * cos;
			if (a < 1 && b < 1) return;
			const startX = u;
			const startZ = a;
			const stepX = (v - u) / 8;
			const stepZ = (b - a) / 8;
			if (a < 1) {
				u += ((v - u) * (1 - a)) / (b - a);
				a = 1;
			} else if (b < 1) {
				v += ((u - v) * (1 - b)) / (a - b);
				b = 1;
			}
			a = lens / a;
			b = lens / b;
			u *= a;
			v *= b;
			if ((u < -w && v < -w) || (u > w && v > w)) return;
			if (!color) {
				ctx.moveTo(u, a);
				ctx.lineTo(v, b);
				return;
			}
			const band = (
				top: number,
				bottom: number,
				ink: string,
				alpha: number,
			) => {
				ctx.beginPath();
				ctx.moveTo(u, a * top);
				ctx.lineTo(v, b * top);
				ctx.lineTo(v, b * bottom);
				ctx.lineTo(u, a * bottom);
				ctx.closePath();
				ctx.fillStyle = ink;
				ctx.globalAlpha = alpha;
				ctx.fill();
			};
			const roof = -5;
			band(roof, 1, ground, 1);
			band(roof, 1, color, 0.28);
			// Thin bands of spill light on both sides of each hot edge give
			// depth without a blur pass across the full arena.
			band(roof - 0.32, roof, color, 0.11);
			band(roof, roof + 0.6, color, 0.16);
			band(roof, roof + 0.17, color, 0.48);
			band(roof + 0.94, roof + 1, color, 0.65);
			band(0.48, 1, color, 0.2);
			band(0.87, 1, color, 0.56);
			band(1, 2.2, color, 0.09);
			band(1, 1.35, color, 0.17);
			// Vertical joints remain registered when the camera turns.
			ctx.beginPath();
			for (let i = 1; i < 8; i++) {
				const depth = startZ + stepZ * i;
				if (depth < 1) continue;
				const scale = lens / depth;
				const dx = (startX + stepX * i) * scale;
				ctx.moveTo(dx, roof * scale);
				ctx.lineTo(dx, scale);
			}
			neon(ctx, color, wire, 0.3);
			ctx.beginPath();
			ctx.moveTo(u, a);
			ctx.lineTo(u, roof * a);
			ctx.lineTo(v, roof * b);
			ctx.lineTo(v, b);
			ctx.closePath();
			neon(ctx, color, wire * 4.2, 1);
			ctx.strokeStyle = core;
			ctx.lineWidth = wire * 1.1;
			ctx.stroke();
		}
		ctx.beginPath();
		// Both diagonals stay anchored to the world through the whole turn.
		const pitch = 32 / 12; // A whole number of tiles per course loop.
		for (let j = -24; j <= 24; j++) {
			project(j * pitch - 16, -16, j * pitch + 64, 64);
			project(j * pitch + 16, -16, j * pitch - 64, 64);
		}
		neon(ctx, blue, wire * 1.15, 0.72);
		// Draw from the far bend toward the rider so a nearer light wall
		// hides the return leg and the grid behind it.
		const run = Math.floor(z / 16);
		for (let j = run + 2; j >= run - 1; j--) {
			for (const side of [-1, 1]) {
				project(
					corner(j) + side * 8,
					j * 16,
					corner(j + 1) + side * 8,
					(j + 1) * 16,
					side < 0 ? gold : cyan,
				);
			}
		}
		ctx.restore();
	};
}

export function arcadePainter(
	type: ResolvedEffect["type"],
	style: CSSStyleDeclaration,
): Painter | undefined {
	const tone = (name: string) =>
		style.getPropertyValue(`--lo-${name}`).trim() || style.color;
	if (type === "outrun") return sunset(tone);
	if (type === "tron") return arena(tone);
}
