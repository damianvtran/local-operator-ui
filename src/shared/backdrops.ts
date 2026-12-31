/**
 * Desktop-only, declarative backgrounds. A recipe is data, never CSS, a
 * script or a URL. Use this same decoder for the editor, agent proposals
 * and persisted profiles so the limits apply before allocating any frames.
 */
export type BackdropTarget = "sidebar" | "newChat" | "chat";
export type BackdropEffect = {
	type: "rain" | "stars";
	/** Optional #RRGGBB. Omit to follow the current theme accent. */
	color?: string;
	/** 1–100 percent of the renderer's bounded particle budget. */
	density?: number;
	/** 0 (still) to 3 times normal speed. */
	speed?: number;
	/** 8–32 CSS pixels per rain cell, or scale of the star field. */
	size?: number;
	/** Rain only. A short, single-line alphabet, never markup. */
	characters?: string;
};
export type BackdropSource =
	| { kind: "none" }
	| { kind: "theme" }
	| { kind: "effect"; effect: BackdropEffect }
	| {
			kind: "media";
			id: string;
			type: "image" | "video";
			fit?: "cover" | "tile";
	  };
export type Backdrop = { source: BackdropSource; opacity: number };
/** Missing keys inherit the theme, including its per-screen fade. */
export type Backdrops = Partial<Record<BackdropTarget, Backdrop>>;

const hexColor = /^#[0-9a-f]{6}$/i;
const invalidGlyphs = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const assetId = /^[a-zA-Z0-9_-]{1,128}$/;
const record = (
	value: unknown,
	keys: string[],
): value is Record<string, unknown> =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	Object.keys(value).every((key) => keys.includes(key));

const inRange = (value: unknown, min: number, max: number): value is number =>
	typeof value === "number" && value >= min && value <= max;

export function parseBackdropEffect(value: unknown): BackdropEffect | null {
	if (
		!record(value, ["type", "color", "density", "speed", "size", "characters"])
	)
		return null;
	const { type, color, density, speed, size, characters } = value;
	if (type !== "rain" && type !== "stars") return null;
	if (
		color !== undefined &&
		(typeof color !== "string" || !hexColor.test(color))
	)
		return null;
	if (density !== undefined && !inRange(density, 1, 100)) return null;
	if (speed !== undefined && !inRange(speed, 0, 3)) return null;
	if (size !== undefined && !inRange(size, 8, 32)) return null;
	if (
		characters !== undefined &&
		(type !== "rain" ||
			typeof characters !== "string" ||
			characters.length > 128 ||
			!characters.trim() ||
			Array.from(characters).length > 64 ||
			invalidGlyphs.test(characters))
	)
		return null;
	return { type, color, density, speed, size, characters };
}

function parseSource(value: unknown): BackdropSource | null {
	if (!record(value, ["kind", "id", "type", "fit", "effect"])) return null;
	const { kind, id, type, fit } = value;
	switch (kind) {
		case "theme":
		case "none":
			return record(value, ["kind"]) ? { kind } : null;
		case "effect": {
			const effect = parseBackdropEffect(value.effect);
			return effect && record(value, ["kind", "effect"])
				? { kind, effect }
				: null;
		}
		case "media":
			// Only the profile's local opaque asset identifiers can resolve.
			if (
				!record(value, ["kind", "id", "type", "fit"]) ||
				typeof id !== "string" ||
				!assetId.test(id)
			)
				return null;
			if (type !== "image" && type !== "video") return null;
			if (fit !== undefined && fit !== "cover" && fit !== "tile") return null;
			return { kind, id, type, fit };
		default:
			return null;
	}
}

export function parseBackdrops(value: unknown): Backdrops | null {
	if (!record(value, ["sidebar", "newChat", "chat"])) return null;
	const result: Backdrops = {};
	for (const target of ["sidebar", "newChat", "chat"] as const) {
		if (!Object.prototype.hasOwnProperty.call(value, target)) continue;
		const entry = value[target];
		if (
			!record(entry, ["source", "opacity"]) ||
			!inRange(entry.opacity, 0, 100)
		)
			return null;
		const source = parseSource(entry.source);
		if (!source) return null;
		result[target] = { source, opacity: entry.opacity };
	}
	return result;
}

/** Theme scenes belong to the resolved view only. Keep them out of the
 * saved recipe and agent protocol so assigning another background replaces
 * the entire scene and switching themes leaves no scene settings behind. */
export type ResolvedEffect = Omit<BackdropEffect, "type"> & {
	type:
		| BackdropEffect["type"]
		| "snow"
		| "leaves"
		| "ocean"
		| "forest"
		| "contours"
		| "hexagons"
		| "outrun"
		| "tron";
};
export type ResolvedBackdrop =
	| Backdrop
	| {
			source: { kind: "effect"; effect: ResolvedEffect };
			opacity: number;
	  };

const contours = { kind: "effect", effect: { type: "contours" } } as const;
const hexagons = { kind: "effect", effect: { type: "hexagons" } } as const;
const outrun = { kind: "effect", effect: { type: "outrun" } } as const;
const tron = { kind: "effect", effect: { type: "tron" } } as const;
const leaves = { kind: "effect", effect: { type: "leaves" } } as const;
const ocean = { kind: "effect", effect: { type: "ocean" } } as const;
const forest = { kind: "effect", effect: { type: "forest" } } as const;
const snow = { kind: "effect", effect: { type: "snow" } } as const;
const none: Backdrop = { source: { kind: "none" }, opacity: 0 };
const rain: BackdropSource = { kind: "effect", effect: { type: "rain" } };
const stars: BackdropSource = { kind: "effect", effect: { type: "stars" } };

/** Explicit "none" opts out even in a theme with a built-in effect. */
export function resolveBackdrop(
	backdrops: Backdrops,
	target: BackdropTarget,
	themeName: string,
): ResolvedBackdrop {
	const override = backdrops[target];
	if (override && override.source.kind !== "theme") return override;
	if (target === "sidebar") return none;
	const splash = target === "newChat";
	switch (themeName) {
		case "localOperatorDark":
		case "localOperatorLight":
			return {
				source: contours,
				opacity: override?.opacity ?? (splash ? 80 : 36),
			};
		case "radient":
			return {
				source: hexagons,
				opacity: override?.opacity ?? (splash ? 23 : 17),
			};
		case "outrun":
			return {
				source: outrun,
				opacity: override?.opacity ?? (splash ? 58 : 19),
			};
		case "tron":
			return { source: tron, opacity: override?.opacity ?? (splash ? 76 : 17) };
		case "autumn":
			return {
				source: leaves,
				opacity: override?.opacity ?? (splash ? 74 : 23),
			};
		case "ocean":
			return {
				source: ocean,
				opacity: override?.opacity ?? (splash ? 81 : 30),
			};
		case "forest":
			return {
				source: forest,
				opacity: override?.opacity ?? (splash ? 73 : 29),
			};
		case "arctic":
			return { source: snow, opacity: override?.opacity ?? (splash ? 74 : 54) };
		case "matrix":
			// The trail already dims each glyph. Keep it visible behind messages
			// without changing the shared rain effect or custom backgrounds.
			return { source: rain, opacity: override?.opacity ?? (splash ? 60 : 30) };
		case "palenight":
			return { source: stars, opacity: override?.opacity ?? (splash ? 35 : 8) };
		default:
			return none;
	}
}
