import { type Painter, randomSequence, texture } from "./backdrop-painter";

const halfHeight = Math.sqrt(3) / 2;
// A flat-topped hexagon's vertices have just two orientations. From a right
// tip the next edge goes east, north-west or south-west. At every neighbour
// the signs reverse. Grid and light paths share this basis to stay registered
// under fractional display scales.
const directions = [
	[1, 0],
	[-0.5, -halfHeight],
	[-0.5, halfHeight],
] as const;
type Point = { x: number; y: number };

function route(
	origin: Point,
	steps: number,
	radius: number,
	width: number,
	height: number,
	random: () => number,
) {
	const path = [origin];
	let last = -1;
	for (let i = 0; i < steps; i++) {
		const start = path[i];
		const dir = i % 2 ? -1 : 1;
		const first = Math.floor(random() * 3);
		const turn = random() > 0.5 ? 1 : -1;
		for (let j = 0; j < 3; j++) {
			const next = (first + turn * j + 3) % 3;
			if (next === last) continue;
			const [dx, dy] = directions[next];
			const x = start.x + dir * dx * radius;
			const y = start.y + dir * dy * radius;
			if (x < 0 || x > width || y < 0 || y > height) continue;
			path.push({ x, y });
			last = next;
			break;
		}
		if (path.length === i + 1) break;
	}
	return path;
}

function honeycomb(
	w: number,
	h: number,
	scale: number,
	blue: string,
	navy: string,
) {
	const grid = texture(Math.floor(w * scale), Math.floor(h * scale));
	if (!grid) return;
	const random = randomSequence();
	// A minimum screen-space cell size, including on large monitors whose
	// canvas is downsampled by the backdrop budget, also bounds setup cost.
	const radius = Math.max(28, Math.min(w, h) * 0.054, Math.max(w, h) / 48);
	const row = halfHeight * 2 * radius;
	const vertices: Point[] = [];
	// Deepen only this layer so Radient keeps its original palette for
	// other surfaces and custom backgrounds.
	// i18n: ignore Canvas color formula, never displayed as text
	grid.fillStyle = `oklch(from ${navy} calc(l * .43) calc(c * .70) h)`;
	grid.fillRect(0, 0, grid.canvas.width, grid.canvas.height);
	grid.scale(scale, scale);
	const mesh = new Path2D();
	const tile = new Path2D();
	tile.moveTo(radius, 0);
	tile.lineTo(radius * 0.5, radius * halfHeight);
	tile.lineTo(-radius * 0.5, radius * halfHeight);
	tile.lineTo(-radius, 0);
	tile.lineTo(-radius * 0.5, -radius * halfHeight);
	tile.lineTo(radius * 0.5, -radius * halfHeight);
	tile.closePath();
	// Stroke each edge once. Filling whole tiles with a little variation
	// first gives the mesh depth with no extra draws while pulses travel.
	for (let q = -1; q < w / (1.5 * radius) + 2; q++) {
		const x = (0.38 + q * 1.5) * radius;
		for (let y = (0.33 + 0.5 * (q & 1) - 1) * row; y < h + row; y += row) {
			for (const [dx, dy] of directions) {
				mesh.moveTo(x, y);
				mesh.lineTo(x + radius * dx, y + radius * dy);
			}
			if (x > 0 && x < w && y > 0 && y < h) vertices.push({ x, y });
			grid.save();
			grid.translate(x - radius, y);
			grid.fillStyle = random() < 0.39 ? blue : navy;
			grid.globalAlpha = 0.02 + random() * 0.048;
			grid.fill(tile);
			grid.restore();
		}
	}
	// The center holds the welcome artwork and the transcript. Lower the
	// contrast there once, when rasterizing the stationary grid.
	const depth = grid.createRadialGradient(
		w * 0.5,
		h * 0.47,
		0,
		w * 0.5,
		h * 0.47,
		Math.min(w, h) * 0.62,
	);
	// i18n: ignore Canvas color formula, never displayed as text
	depth.addColorStop(0.19, `color-mix(in srgb, ${blue} 59%, transparent)`);
	depth.addColorStop(1, blue);
	grid.globalAlpha = 0.17;
	grid.strokeStyle = depth;
	grid.lineWidth = 1;
	grid.stroke(mesh);
	// Tiny or collapsing panes can contain no vertices. Cache the empty
	// mesh too, otherwise each frame would allocate another canvas.
	// Stagger a small number of lanes. Each advances through its own bank
	// of walks. Neither timers per pulse nor random draws belong on a frame.
	const count = vertices.length
		? Math.min(10, Math.ceil((w * h) / 120000) + 3)
		: 0;
	const lanes = Array.from({ length: count }, () => {
		const steps = 8 + Math.floor(random() * 7);
		const paths = Array.from({ length: 9 }, () =>
			route(
				vertices[Math.floor(random() * vertices.length)],
				steps,
				radius,
				w,
				h,
				random,
			),
		);
		return {
			paths,
			period: steps + random() * 2,
			rate: 1.65 + random() * 1.1,
			phase: random() * steps,
			tail: 2 + random() * 2.2,
		};
	});
	return { w, h, scale, radius, grid: grid.canvas, lanes };
}

export function hexagons(blue: string, navy: string, ink: string): Painter {
	const thread = texture(384, 64);
	const flare = texture(128, 128);
	if (!thread || !flare) return () => {};
	// i18n: ignore Canvas color formula, never displayed as text
	const electric = `oklch(from ${blue} calc(l * 0.94) calc(c * 1.8) calc(h + 3))`;
	// i18n: ignore Canvas color formula, never displayed as text
	const cyan = `oklch(from ${blue} calc(l * 1.14) calc(c * 1.25) calc(h - 35))`;
	// A strip with a bright narrow core and a soft cross-section. A second
	// gradient fades the tail. Sampling contiguous pieces into the bend
	// shares one continuous brightness profile across all illuminated edges.
	const line = thread.createLinearGradient(0, 0, 0, 64);
	line.addColorStop(0, "transparent");
	line.addColorStop(0.46, electric);
	line.addColorStop(0.5, cyan);
	line.addColorStop(0.54, electric);
	line.addColorStop(1, "transparent");
	thread.fillStyle = line;
	thread.globalAlpha = 0.36;
	thread.fillRect(0, 0, 384, 64);
	thread.globalAlpha = 0.68;
	thread.fillStyle = electric;
	thread.fillRect(0, 28, 384, 8);
	const core = thread.createLinearGradient(0, 0, 384, 0);
	core.addColorStop(0, blue);
	core.addColorStop(0.76, cyan);
	core.addColorStop(1, ink);
	thread.globalAlpha = 1;
	thread.fillStyle = core;
	thread.fillRect(0, 30, 384, 4);
	const fade = thread.createLinearGradient(0, 0, 384, 0);
	fade.addColorStop(0, "transparent");
	fade.addColorStop(1, blue);
	thread.fillStyle = fade;
	thread.globalCompositeOperation = "destination-in";
	thread.fillRect(0, 0, 384, 64);
	const halo = flare.createRadialGradient(64, 64, 0, 64, 64, 64);
	halo.addColorStop(0, cyan);
	halo.addColorStop(0.39, electric);
	halo.addColorStop(1, "transparent");
	flare.fillStyle = halo;
	flare.globalAlpha = 0.51;
	flare.fillRect(0, 0, 128, 128);
	// The edge casts light into the adjacent tile. A cached half-height
	// reflection turns with the same transform, including at junctions.
	const glow = texture(128, 64);
	if (!glow) return () => {};
	const falloff = glow.createLinearGradient(0, 0, 0, 60);
	falloff.addColorStop(0, cyan);
	falloff.addColorStop(1, "transparent");
	glow.fillStyle = falloff;
	glow.beginPath();
	glow.moveTo(32, 0);
	glow.lineTo(96, 0);
	glow.lineTo(128, 56);
	glow.lineTo(0, 56);
	glow.fill();
	let mesh: ReturnType<typeof honeycomb>;
	return (ctx, t, w, h, scale) => {
		if (!mesh || mesh.w !== w || mesh.h !== h || mesh.scale !== scale)
			mesh = honeycomb(w, h, scale, blue, navy);
		if (!mesh) return;
		const { radius, lanes } = mesh;
		ctx.save();
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.drawImage(mesh.grid, 0, 0);
		for (let i = 0; i < lanes.length; i++) {
			const lane = lanes[i];
			const elapsed = t * lane.rate + lane.phase;
			const path =
				lane.paths[Math.floor(elapsed / lane.period) % lane.paths.length];
			const head = elapsed % lane.period;
			const step = Math.floor(head);
			if (step >= path.length - 1) continue;
			const a = path[step];
			const b = path[step + 1];
			const x = a.x + (head - step) * (b.x - a.x);
			const y = a.y + (head - step) * (b.y - a.y);
			const edge = Math.max(
				0,
				Math.abs(x / w - 0.5) - 0.26,
				Math.abs(y / h - 0.5) - 0.24,
			);
			const power =
				Math.min(1, head, path.length - 1 - head) *
				Math.min(1, 0.14 + edge * 5.5) *
				(0.93 + 0.07 * Math.sin(1.61 * elapsed));
			for (let j = Math.max(0, Math.floor(head - lane.tail)); j <= step; j++) {
				const start = Math.max(0, head - lane.tail - j);
				const end = Math.min(1, head - j);
				const dx = (path[j + 1].x - path[j].x) / radius;
				const dy = (path[j + 1].y - path[j].y) / radius;
				ctx.setTransform(
					scale * dx,
					scale * dy,
					-scale * dy,
					scale * dx,
					scale * path[j].x,
					scale * path[j].y,
				);
				const age = head - j;
				if (age < 2) {
					ctx.globalAlpha = 0.102 * power * Math.sin((age * Math.PI) / 2);
					ctx.drawImage(glow.canvas, -radius * 0.5, 0, 2 * radius, radius);
				}
				ctx.globalAlpha = power;
				ctx.drawImage(
					thread.canvas,
					384 * (1 - (head - j - start) / lane.tail),
					0,
					(384 * (end - start)) / lane.tail,
					64,
					start * radius,
					-15,
					(end - start) * radius,
					30,
				);
			}
			ctx.setTransform(scale, 0, 0, scale, 0, 0);
			ctx.drawImage(flare.canvas, x - 22, y - 22, 44, 44);
		}
		ctx.restore();
	};
}
