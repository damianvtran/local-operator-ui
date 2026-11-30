/**
 * Colour maths shared by the build-time gates AND the renderer.
 *
 * WHY THIS LIVES UNDER src/shared AND IS PLAIN .mjs. Three consumers measure
 * colour: the contrast contract (`scripts/contrast-contract.mjs`), the evidence
 * gate (`scripts/check-evidence.mjs`) and, since the theme composition engine,
 * the renderer itself - which re-solves a palette at a contrast preset and has
 * to reach the SAME verdict the gate reaches, or the gate would bless palettes
 * the app never paints and vice versa. The scripts are deliberately build-free
 * (`scripts/palette-source.mjs` explains why), so they can only import JS; Vite
 * imports `.mjs` natively. One file, every caller, so a floor and the thing
 * that checks it cannot come to measure different things (the defect D85 was
 * filed over). `scripts/color.mjs` re-exports this module so existing imports
 * keep working.
 *
 * Two luminance curves exist here ON PURPOSE and must not be "unified":
 * `toLab` linearises with the sRGB 0.04045 knee (CIE maths), `lum` with WCAG
 * 2.1's 0.03928 (the contrast formula the floors are written against). Both
 * are the published constants of their own standard; swapping either moves
 * every measured value in the contract by a few thousandths, and shipped
 * palettes sit within hundredths of their floors.
 */

/*
 * Perceptual difference, CIEDE2000.
 *
 * Every other measurement in this file is a contrast ratio, which is a
 * function of luminance alone. Two colours can therefore be equally legible
 * on the same ground, pass every assertion here, and still be the same colour
 * to a reader — which is exactly how `success` and `info` shipped ΔE00 2.2
 * apart in one brand palette and with byte-identical washes in the other.
 * Legibility and distinguishability are different properties and need
 * different maths.
 */
/*
 * Bounded memoization caches for pure hex colour conversions.
 *
 * WHY. `evaluatePalette()` runs ~3,254 contrast and ΔE00 checks per palette,
 * and `repairPalette()` invokes `composedFindings()` 600–1,000 times while
 * searching contrast presets — repeatedly recomputing the exact same hex
 * conversions and pair distances. Caching pure lookups and avoiding per-call
 * array/closure allocations (`ratio`, `deltaELab`, `isHex`, `over`) delivers a
 * multi-fold speedup with bit-identical results across both production theme
 * composition and the contrast contract gates. The cache ceilings keep memory
 * bounded in long-lived renderer sessions (e.g. custom colour picker drags)
 * while holding the full working set of a palette search without churn.
 */
const _COLOR_CACHE_MAX = 16384;
const _PAIR_CACHE_MAX = 65536;
const _labCache = new Map();
const _lumCache = new Map();
const _deltaECache = new Map();
const _oklabCache = new Map();
const _RAD = Math.PI / 180;
const _DEG = 180 / Math.PI;
const _POW25_7 = 25 ** 7;

const _hp = (b, ap) => {
	if (b === 0 && ap === 0) return 0;
	const h = Math.atan2(b, ap) * _DEG;
	return h < 0 ? h + 360 : h;
};

export const toLab = (hex) => {
	const cached = _labCache.get(hex);
	if (cached !== undefined) return cached;
	const r0 = Number.parseInt(hex.slice(1, 3), 16) / 255;
	const g0 = Number.parseInt(hex.slice(3, 5), 16) / 255;
	const b0 = Number.parseInt(hex.slice(5, 7), 16) / 255;
	const result = Object.freeze(
		linearToLab([
			r0 <= 0.04045 ? r0 / 12.92 : ((r0 + 0.055) / 1.055) ** 2.4,
			g0 <= 0.04045 ? g0 / 12.92 : ((g0 + 0.055) / 1.055) ** 2.4,
			b0 <= 0.04045 ? b0 / 12.92 : ((b0 + 0.055) / 1.055) ** 2.4,
		]),
	);
	if (_labCache.size >= _COLOR_CACHE_MAX) _labCache.clear();
	_labCache.set(hex, result);
	return result;
};

/** CIELAB (D65) from LINEAR sRGB channels. Split out of `toLab` for the chart
 * palette, which measures colour-vision simulations in linear light and must
 * not round them to a hex first (rounding flips near-tied greedy picks). */
export const linearToLab = ([r, g, b]) => {
	const X = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
	const Y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
	const Z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
	const fx = X > 216 / 24389 ? Math.cbrt(X) : (841 / 108) * X + 4 / 29;
	const fy = Y > 216 / 24389 ? Math.cbrt(Y) : (841 / 108) * Y + 4 / 29;
	const fz = Z > 216 / 24389 ? Math.cbrt(Z) : (841 / 108) * Z + 4 / 29;
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

/** CIEDE2000 difference between two hex colours. */
export const deltaE = (h1, h2) => {
	if (h1 === h2) return 0;
	const key = `${h1}|${h2}`;
	const cached = _deltaECache.get(key);
	if (cached !== undefined) return cached;
	const result = deltaELab(toLab(h1), toLab(h2));
	if (_deltaECache.size >= _PAIR_CACHE_MAX) _deltaECache.clear();
	_deltaECache.set(key, result);
	return result;
};

/** CIEDE2000 difference between two CIELAB triples. */
export const deltaELab = ([L1, a1, b1], [L2, a2, b2]) => {
	const Cb = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
	const Cb7 = Cb ** 7;
	const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + _POW25_7)));
	const ap1 = (1 + G) * a1;
	const ap2 = (1 + G) * a2;
	const Cp1 = Math.hypot(ap1, b1);
	const Cp2 = Math.hypot(ap2, b2);
	const hp1 = _hp(b1, ap1);
	const hp2 = _hp(b2, ap2);
	const dL = L2 - L1;
	const dC = Cp2 - Cp1;
	let dhp = 0;
	const Cp12 = Cp1 * Cp2;
	if (Cp12 !== 0) {
		dhp = hp2 - hp1;
		if (dhp > 180) dhp -= 360;
		else if (dhp < -180) dhp += 360;
	}
	const dH = 2 * Math.sqrt(Cp12) * Math.sin((dhp * _RAD) / 2);
	const Lb = (L1 + L2) / 2;
	const Cpb = (Cp1 + Cp2) / 2;
	let hpb;
	if (Cp12 === 0) hpb = hp1 + hp2;
	else {
		hpb = Math.abs(hp1 - hp2) > 180 ? (hp1 + hp2 + 360) / 2 : (hp1 + hp2) / 2;
		if (hpb >= 360) hpb -= 360;
	}
	const T =
		1 -
		0.17 * Math.cos((hpb - 30) * _RAD) +
		0.24 * Math.cos(2 * hpb * _RAD) +
		0.32 * Math.cos((3 * hpb + 6) * _RAD) -
		0.2 * Math.cos((4 * hpb - 63) * _RAD);
	const Lb50 = Lb - 50;
	const Lb50Sq = Lb50 * Lb50;
	const Sl = 1 + (0.015 * Lb50Sq) / Math.sqrt(20 + Lb50Sq);
	const Sc = 1 + 0.045 * Cpb;
	const Sh = 1 + 0.015 * Cpb * T;
	const Cpb7 = Cpb ** 7;
	const Rt =
		-Math.sin(2 * 30 * Math.exp(-(((hpb - 275) / 25) ** 2)) * _RAD) *
		2 *
		Math.sqrt(Cpb7 / (Cpb7 + _POW25_7));
	const dLSl = dL / Sl;
	const dCSc = dC / Sc;
	const dHSh = dH / Sh;
	return Math.sqrt(dLSl * dLSl + dCSc * dCSc + dHSh * dHSh + Rt * dCSc * dHSh);
};

/*
 * The inverse of `toLab`, for the one caller that has to ASK a question of a
 * palette rather than check a value it already has: `contrast-contract.mjs`
 * re-derives each pinned palette's ink cap by moving `L*` in the mode's
 * direction at the panel's own hue and chroma until an ink floor breaks, so it
 * needs to turn a Lab triple back into a colour it can measure. Returns null
 * when the triple lands outside sRGB, which is what makes a palette's chroma
 * axis finite: past that boundary the search has no candidate at all.
 */
export const labToHex = ([L, a, b]) => {
	const fy = (L + 16) / 116;
	const fx = fy + a / 500;
	const fz = fy - b / 200;
	const finv = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
	const X = finv(fx) * 0.95047;
	const Y = finv(fy);
	const Z = finv(fz) * 1.08883;
	const lin = [
		X * 3.2404542 + Y * -1.5371385 + Z * -0.4985314,
		X * -0.969266 + Y * 1.8760108 + Z * 0.041556,
		X * 0.0556434 + Y * -0.2040259 + Z * 1.0572252,
	];
	const srgb = lin.map((v) =>
		v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055,
	);
	if (srgb.some((v) => v < -0.0015 || v > 1.0015)) return null;
	const c = (v) =>
		Math.round(Math.min(1, Math.max(0, v)) * 255)
			.toString(16)
			.padStart(2, "0")
			.toUpperCase();
	return `#${srgb.map(c).join("")}`;
};

export const r2 = (n) => Math.round(n * 100) / 100;

/* ---- WCAG 2.1 contrast, compositing (moved verbatim from contrast-contract.mjs) ---- */

/** sRGB relative luminance, WCAG 2.1 formula. */
export const lum = (hex) => {
	const cached = _lumCache.get(hex);
	if (cached !== undefined) return cached;
	const h = hex.replace("#", "").trim();
	const full =
		h.length === 3
			? h
					.split("")
					.map((c) => c + c)
					.join("")
			: h;
	const [r, g, b] = [0, 2, 4].map((i) => {
		const c = Number.parseInt(full.slice(i, i + 2), 16) / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	const result = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	if (_lumCache.size >= _COLOR_CACHE_MAX) _lumCache.clear();
	_lumCache.set(hex, result);
	return result;
};

export const ratio = (a, b) => {
	const la = lum(a);
	const lb = lum(b);
	return la >= lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05);
};

/* A palette value that is not a flat hex — an `rgb()` scrim, a shadow — cannot
   be measured against a ground and is not a colour this contract governs. */
export const HEX = /^#[0-9a-fA-F]{3,8}$/;
export const isHex = (v) => {
	if (typeof v !== "string") return false;
	const len = v.length;
	if (len < 4 || len > 9 || v.charCodeAt(0) !== 35) return false;
	for (let i = 1; i < len; i++) {
		const c = v.charCodeAt(i);
		if (
			!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))
		) {
			return false;
		}
	}
	return true;
};

const _parseHexRgb = (hex) => {
	const body = hex.replace("#", "").trim();
	if (body.length === 3) {
		const r = Number.parseInt(body[0] + body[0], 16);
		const g = Number.parseInt(body[1] + body[1], 16);
		const b = Number.parseInt(body[2] + body[2], 16);
		return [r, g, b];
	}
	return [
		Number.parseInt(body.slice(0, 2), 16),
		Number.parseInt(body.slice(2, 4), 16),
		Number.parseInt(body.slice(4, 6), 16),
	];
};

const _byteHex = (v) => (v < 16 ? `0${v.toString(16)}` : v.toString(16));

/**
 * A translucent colour over an opaque ground, as the flat hex the eye receives.
 *
 * The panel seam is `hairline` at an alpha, so the colour it actually paints is
 * not a palette value and none of the assertions above can read it without this.
 * Compositing is done in sRGB bytes, the same way the browser composites a
 * background colour, rather than in Lab: the measurement is of the pixel that
 * lands on screen.
 */
export const over = (fg, bg, alpha) => {
	const [r, g, b] = _parseHexRgb(fg);
	const [R, G, B] = _parseHexRgb(bg);
	const inv = 1 - alpha;
	const mr = Math.round(r * alpha + R * inv);
	const mg = Math.round(g * alpha + G * inv);
	const mb = Math.round(b * alpha + B * inv);
	return `#${_byteHex(mr)}${_byteHex(mg)}${_byteHex(mb)}`;
};

/*
 * CSS `color-mix(in oklab, A t%, B)`, for a fill the stylesheet MIXES rather
 * than names - the outline button's pressed ground and the session voice
 * toggle's pressed states (`button.tsx`, `voice-toggle.tsx`). A token-only
 * contract cannot assert a pair whose fill is not a token; this computes the
 * hex the browser paints so it can. OKLab per CSS Color 4 (Ottosson's matrices),
 * sRGB in and out, interpolated in the premultiplied-free form the spec uses for
 * opaque colours. `weightA` is A's share, 0..1 (`0.8` for `A 80%`).
 */
const srgbToLinear = (v) =>
	v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const linearToSrgb = (v) =>
	v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
const hexToOklab = (hex) => {
	const cached = _oklabCache.get(hex);
	if (cached !== undefined) return cached;
	const r = srgbToLinear(Number.parseInt(hex.slice(1, 3), 16) / 255);
	const g = srgbToLinear(Number.parseInt(hex.slice(3, 5), 16) / 255);
	const b = srgbToLinear(Number.parseInt(hex.slice(5, 7), 16) / 255);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const result = Object.freeze([
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	]);
	if (_oklabCache.size >= _COLOR_CACHE_MAX) _oklabCache.clear();
	_oklabCache.set(hex, result);
	return result;
};
const oklabToHex = ([L, a, b]) => {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const rgb = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	return `#${rgb
		.map((v) =>
			Math.round(Math.min(1, Math.max(0, linearToSrgb(v))) * 255)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")
		.toUpperCase()}`;
};
export const mixOklab = (hexA, hexB, weightA) => {
	const A = hexToOklab(hexA);
	const B = hexToOklab(hexB);
	return oklabToHex(A.map((x, i) => x * weightA + B[i] * (1 - weightA)));
};

/*
 * CSS `oklch(from <hex> calc(l + lightnessShift) calc(c * chromaShare) h)`, for
 * the neutral paper (`--lo-neutral-paper` in `styles/index.css`) - a ground the
 * stylesheet DERIVES from `elevated` rather than names, so the contract can only
 * assert it by computing the same pixel. Scaling OKLCH chroma at a held hue is
 * scaling OKLab's `a` and `b` by the same share, which is what this does; the
 * result is clamped into sRGB the way `oklabToHex` clamps every other mix (a
 * chroma REDUCTION never leaves the gamut a role already sat in, so the clamp
 * only absorbs rounding).
 */
export const neutralizeOklch = (hex, chromaShare, lightnessShift) => {
	const [L, a, b] = hexToOklab(hex);
	return oklabToHex([L + lightnessShift, a * chromaShare, b * chromaShare]);
};
