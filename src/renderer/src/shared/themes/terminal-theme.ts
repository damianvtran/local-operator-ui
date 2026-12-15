import type { ITheme } from "@xterm/xterm";
import {
	BACKDROP_GRAY,
	composite,
	ratio,
} from "../../../../shared/glass-derivation.mjs";
import { solveLightness } from "../../../../shared/theme-engine/contrast.mjs";
import {
	isSafeThemeId,
	paletteBlock,
} from "../../../../shared/theme-engine/css.mjs";
import { sanitizePaletteVars } from "../../../../shared/theme-engine/roles.mjs";
import type { ResolvedAppearance } from "./appearance";
import { readFontScaleFromDocument } from "./font-scale";

/** Legacy feeds remain names; composed feeds snapshot the palette, not just its
 * runtime id (which is meaningless in a different document without its CSS). */
export const captureTheme = (
	resolved: ResolvedAppearance,
	builtIn: string,
): string =>
	resolved.identity
		? builtIn
		: JSON.stringify({
				id: resolved.id,
				mode: resolved.palette.mode,
				palette: sanitizePaletteVars(resolved.palette),
			});

/**
 * The console mirror's colours, taken from the theme's roles.
 *
 * Design: `docs/design/ui-console-tab.md` 9.1 (the mapping table), 9.2 (the honest
 * gap, stated there rather than discovered in a frame), 9.3 (what is asserted and
 * what is only looked at), 9.5 (the one place the app influences the program).
 *
 * ROLES, NEVER HEXES, the same rule `code-mirror-theme.ts` follows and for the
 * same reason: a literal here would be a second, unmeasured colour system that no
 * palette author can see and `pnpm check-themes` cannot reach. Every value below
 * is a role name, resolved through the palette to whatever that theme says.
 *
 * WHY THIS RESOLVES AT PAINT RATHER THAN PASSING `var(--color-*)`. CodeMirror can
 * be handed `var()` because it emits real CSS. xterm cannot: its theme values are
 * parsed into RGBA by its own colour parser and painted into DOM cells, and a
 * `var()` is not a colour to that parser — every key would be dropped and the
 * terminal would silently fall back to xterm's own defaults
 * (`#000000`/`#ffffff`), which is a themed terminal in appearance only. So the
 * table names roles and `readTerminalTheme` resolves them from the computed
 * style of the theme root; a theme swap re-resolves, and nothing here is baked
 * into a build.
 *
 * THE SIXTEEN ANSI SLOTS ARE THE PROGRAM'S VOCABULARY, NOT THE APP'S (9.2). The
 * palette contract carries four gated hues, so six chromatic slots cannot be
 * sourced one-for-one and two pairs are deliberately the same role:
 * `blue`/`cyan` are both `info`, `magenta` is `danger`, and each `bright*`
 * variant is its base role. That is the design's stated position rather than an
 * oversight: a TUI printing red text is not the app making a colour decision,
 * and the app's job is to render that vocabulary legibly on the terminal ground
 * (which `scripts/contrast-contract.mjs` asserts) rather than to invent sixteen
 * hues per palette. `accent` is deliberately NOT in the ANSI set: it measures
 * ΔE00 0.00 against `success` on monokai, `info` on dune and `ink` on obsidian.
 *
 * WHAT IS HONESTLY LOST, in the same breath: a program that distinguishes its
 * normal and bright variants, or its blue and cyan, gets one colour from this
 * app. The trigger for adding roles is named in the design (§9.2): a TUI the
 * product ships that relies on those two being distinguishable, observed in the
 * design round's frames. Until then the gap is stated here rather than papered
 * over with a per-theme invention nobody measured.
 */
export const TERMINAL_THEME_ROLES = {
	background: "sunken",
	foreground: "ink",
	cursor: "accent",
	cursorAccent: "surface",
	/**
	 * THE SELECTION IS THE ACCENT ITSELF, not its faintest wash, and the change is a
	 * measurement rather than a preference (UX round 3, U8): `accentWash` on the
	 * terminal's own `sunken` ground reads **1.11:1** — rgb(22,40,29) on rgb(29,27,25) —
	 * which is a selection nobody can see, in the very round that wired copy into this
	 * pane. The wash is authored for a hover over a panel; the terminal grounds on
	 * `sunken`, where its step nearly vanishes.
	 *
	 * The contract's own rule picks the replacement: "interaction, selection and semantics
	 * stay on `accent`", and `accentWash` is explicitly "a hover and callout tint and not
	 * a selection ground" (`palette-contract.ts`). The accent is the strongest form of
	 * that rule, and its two pairs on this ground are already measured — `accent` against
	 * `sunken` at the 3:1 boundary floor, and ink on `accent` at the text floor — which is
	 * why `CONTROLS`' new "console terminal selection" row passes without an exception.
	 *
	 * WHAT IT COSTS, stated rather than hidden: selected text wears `onAccent` and loses
	 * the program's own colour while it is selected. The alternative is a selection that
	 * hides the text or one that cannot be seen, and §9.2 forbids inventing a palette role
	 * for it in v1. A reader who wants the program's colour back drags less.
	 */
	selectionBackground: "accent",
	/** Ink on the selection's own fill, which is the accent. */
	selectionForeground: "onAccent",
	/** 0, the terminal's "black": the dimmest legible ink, because a literal
	 * black on a dark `sunken` ground is invisible rather than neutral. */
	black: "inkDim",
	red: "danger",
	green: "success",
	yellow: "warning",
	blue: "info",
	magenta: "danger",
	cyan: "info",
	white: "ink",
	/** 8, "bright black": `inkMuted` is the step between `black` and `white`
	 * that the contract already carries for secondary text. */
	brightBlack: "inkMuted",
	brightRed: "danger",
	brightGreen: "success",
	brightYellow: "warning",
	brightBlue: "info",
	brightMagenta: "danger",
	brightCyan: "info",
	brightWhite: "ink",
} as const;

/** The ANSI slots, in the order a terminal numbers them, so the contract's own
 * table and this one can be compared slot by slot (`console-theme.test.mjs`). */
export const TERMINAL_ANSI_SLOTS = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
	"brightBlack",
	"brightRed",
	"brightGreen",
	"brightYellow",
	"brightBlue",
	"brightMagenta",
	"brightCyan",
	"brightWhite",
] as const;

/** The keys of the theme, which is the table above's own key set. */
export type TerminalThemeRole = keyof typeof TERMINAL_THEME_ROLES;

/** `accentWash` -> `accent-wash`: the one spelling difference between the
 * palettes' role names and the CSS variables generated from them. */
export const kebabRole = (role: string): string =>
	role.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

/**
 * The theme as xterm wants it, resolved from the document's computed style.
 *
 * Reads `--color-<role>` (the Tailwind name the app's components use) and falls
 * back to `--lo-<role>` (the palette's own variable, which is what `--color-*`
 * points at) for a document that renders without the `@theme` block — the
 * Storybook runner mounts components directly, and an evidence rig may drive a
 * page whose stylesheet is still loading.
 *
 * A role that resolves to nothing is OMITTED rather than guessed. xterm then
 * keeps its own default for that one key, which is visible in a frame as an
 * unthemed cell rather than as a crash in a pane, and `missingTerminalRoles`
 * makes it assertable where a frame can be looked at.
 */
/**
 * Which of the two terminal surfaces this theme is for.
 *
 * `history` is the ended state (the pane's read-only reconstruction). It is a
 * SEPARATE PALETTE DERIVATION rather than a CSS overlay for two reasons: opacity is
 * banned as a state signal in this app (branding, "A view that is not the newest
 * one" — it is unreadable on some grounds and invisible on others), and xterm paints
 * into cells with parsed colours, so a `class` or a scrim on the host cannot reach
 * what the program printed.
 */
export type TerminalSurfaceMode = "live" | "history";

/**
 * The role table for a mode.
 *
 * HISTORY DIMS THROUGH A ROLE STEP, NOT A SCRIM: the default foreground moves from
 * `ink` to `inkMuted`, which every palette carries with its own contrast floor. The
 * program's explicit ANSI colours are left alone — they are the program's
 * vocabulary and a dimmed red is no longer the red the program asked for.
 */
const terminalThemeRoles = (
	mode: TerminalSurfaceMode,
): Record<TerminalThemeRole, string> =>
	mode === "history"
		? { ...TERMINAL_THEME_ROLES, foreground: "inkMuted" }
		: TERMINAL_THEME_ROLES;

/**
 * Glass floors protect body inks, not the semantic hues used by ANSI. For example,
 * Light/Gentle danger passed 4.577:1 on sunken but fell to 4.22:1 on the covered
 * canvas. Chromatic slots retain their flat contrast, capped at AA: a pre-existing
 * sub-AA hue is not promoted to AA, but glass must not make it less legible.
 * Black/dim/white remain deliberate indexed-palette exceptions, not a new palette
 * for this fix. xterm shares indexed foreground/background colours, so a
 * repaired semantic slot also changes that indexed background; arbitrary SGR
 * truecolour and background/foreground combinations are not rewritten.
 *
 * Use the published alphas, including the net pane-over-canvas composition, not
 * an opacity preference. Material identity is not published in CSS, so retain
 * safety over each measured native backdrop endpoint using the existing model.
 * The shared solver changes L* only, retaining hue/chroma as gamut permits, and
 * already-passing colours stay byte-identical. Nothing here writes global roles.
 */
const adaptTerminalGlassInks = (
	theme: Record<string, string>,
	styles: CSSStyleDeclaration,
	root: HTMLElement,
): void => {
	const canvas = styles.getPropertyValue("--lo-canvas").trim();
	const elevated = styles.getPropertyValue("--lo-elevated").trim();
	const alpha = (name: string): number | null => {
		const value = styles.getPropertyValue(name).trim();
		if (!value) return null;
		const parsed = Number(value);
		return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
			? parsed
			: null;
	};
	const canvasAlpha = alpha("--lo-glass-a-canvas");
	const paneAlpha = alpha("--lo-glass-a-elevated");
	const netAlpha = alpha("--lo-glass-in-elevated");
	if (
		!FLAT_TERMINAL_COLOR.test(canvas) ||
		!FLAT_TERMINAL_COLOR.test(elevated) ||
		!FLAT_TERMINAL_COLOR.test(theme.background ?? "") ||
		canvasAlpha === null ||
		paneAlpha === null ||
		netAlpha === null
	)
		return;
	const mode = root.classList.contains("dark") ? "dark" : "light";
	const grounds = Object.values(BACKDROP_GRAY).flatMap((tier) => {
		const channel = tier[mode].toString(16).padStart(2, "0");
		const backdrop = `#${channel.repeat(3)}`;
		return [
			composite(elevated, paneAlpha, backdrop),
			composite(elevated, netAlpha, composite(canvas, canvasAlpha, backdrop)),
		];
	});
	const groundRoles = grounds.map((_, index) => `ground${index}`);
	const repair = (value: string, requestedFloor: number): string => {
		if (!FLAT_TERMINAL_COLOR.test(value ?? "")) return value;
		const floor = Math.min(requestedFloor, ratio(value, theme.background));
		if (grounds.every((ground) => ratio(value, ground) >= floor)) return value;
		return solveLightness(
			{
				mode,
				ink: value,
				...Object.fromEntries(groundRoles.map((role, i) => [role, grounds[i]])),
			},
			"ink",
			groundRoles,
			floor,
		);
	};
	// Aliased bright/cyan/magenta slots must keep their existing shared identity.
	for (const role of ["danger", "success", "warning", "info"]) {
		const slots = TERMINAL_ANSI_SLOTS.filter(
			(slot) => TERMINAL_THEME_ROLES[slot] === role,
		);
		const value = theme[slots[0]];
		if (!value) continue;
		const adapted = repair(value, 4.5);
		for (const slot of slots) theme[slot] = adapted;
	}
	if (theme.cursor) theme.cursor = repair(theme.cursor, 3);
};

const FLAT_TERMINAL_COLOR = /^#[0-9a-fA-F]{6}$/;

export const readTerminalTheme = (
	root: HTMLElement = document.documentElement,
	mode: TerminalSurfaceMode = "live",
	glassHost?: HTMLElement,
): ITheme => {
	const styles = getComputedStyle(root);
	const theme: Record<string, string> = {};
	const roles = terminalThemeRoles(mode);
	for (const role of Object.keys(roles) as TerminalThemeRole[]) {
		const value = resolveTerminalRole(styles, roles[role]);
		if (value) theme[role] = value;
	}
	// Only an on-screen pane may borrow its parent's glass ground. Captures
	// have no native backdrop and must keep their deterministic solid palette.
	// data-glass is capability-gated by use-window-glass (including Reduce
	// Transparency); a preference alone must never punch through a solid window.
	if (
		root.dataset?.glass?.split(/\s+/).includes("pane") &&
		glassHost?.closest('[data-glass-region="pane"]')
	) {
		adaptTerminalGlassInks(theme, styles, root);
		// Only the default cell ground is transparent. Explicit cell backgrounds,
		// glyphs, selection and cursor remain opaque; capture callers never opt in.
		theme.background = "#00000000";
	}
	/*
	 * THE CARET IS HIDDEN IN CSS, NOT PAINTED AWAY (design round 1, D1).
	 *
	 * An earlier version painted both cursor colours as the ground, which hides the
	 * block in every renderer but also paints the glyph UNDER the cursor in the ground
	 * colour — a character vanished at the end of a recording. The history host now
	 * carries `data-console-history` and the stylesheet makes the cursor cell
	 * transparent while inheriting the row's ink; the theme deliberately leaves the
	 * cursor roles as the live ones so a stylesheet that fails to load shows a visible
	 * caret rather than an invisible glyph.
	 */
	/*
	 * LOUD WHEN NOTHING RESOLVES, once per document theme.
	 *
	 * The omitted-role behaviour above is deliberate and stays: xterm keeps its own
	 * default for a key, which shows up in a frame as an unthemed cell rather than as
	 * a crash. What was wrong was the silence — a document wearing a `data-theme` no
	 * palette answers renders the WHOLE terminal in xterm's `#000000`/`#ffffff`, and
	 * nothing anywhere said so. The condition is "no role resolved at all" rather than
	 * "some are missing", because a single missing role is a defect this warning
	 * cannot distinguish from a stylesheet that is still loading, while zero is
	 * unambiguous and is the case that produced an unthemed screenshot.
	 */
	if (Object.keys(theme).length === 0) {
		warnUnresolvedTheme(root);
	}
	return theme as ITheme;
};

/**
 * Pin a fed theme onto the document, and SAY SO when it resolves nothing.
 *
 * This lives here rather than in the capture view because it is theme resolution, and
 * because it has a q-8 bug to keep closed: an ABSENT theme (null/undefined — the pane has
 * not reported one yet) and an EMPTY one (`""` — a name was supplied and is not a palette)
 * used to take the same early return, so an empty theme painted xterm's own `#000000`
 * frame while every other unknown name was loud. The distinction is the whole fix: only an
 * absent theme is skipped, and an empty string is written to `data-theme` and warned about
 * like any other name no palette answers.
 */
export const applyCaptureTheme = (
	theme: string | null | undefined,
	root: HTMLElement = document.documentElement,
): void => {
	if (theme === null || theme === undefined) return;
	if (theme.startsWith("{")) {
		try {
			const snapshot = JSON.parse(theme);
			const palette = sanitizePaletteVars(snapshot.palette);
			if (
				!palette ||
				!isSafeThemeId(snapshot.id) ||
				!["dark", "light"].includes(snapshot.mode)
			)
				throw new Error("Invalid capture palette");
			let style = root.ownerDocument.getElementById("lo-capture-palette");
			if (!style) {
				style = root.ownerDocument.createElement("style");
				style.id = "lo-capture-palette";
				root.ownerDocument.head.appendChild(style);
			}
			style.textContent = paletteBlock(snapshot.id, {
				...palette,
				mode: snapshot.mode,
			});
			root.dataset.theme = snapshot.id;
			root.classList.toggle("dark", snapshot.mode === "dark");
			return;
		} catch {
			console.warn(
				"[console] the capture view refused an invalid composed palette",
			);
			return;
		}
	}
	root.dataset.theme = theme;
	root.classList.toggle(
		"dark",
		theme.toLowerCase().includes("light") === false,
	);
	/*
	 * AN UNKNOWN THEME NAME IS LOUD, checked on the RESOLVED TOKEN rather than on a name
	 * list so a renamed or newly added palette cannot make the check wrong. Measured: a
	 * rig reporting `theme: "proof"` set a `data-theme` no palette answers, every role
	 * resolved to nothing, and the frame came back as xterm's own `#000000`/`#ffffff` — a
	 * capture that looks like a terminal and is a picture of no theme at all.
	 */
	const resolved = resolveCustomProperty(root, "--color-sunken");
	if (!resolved) {
		console.warn(
			`[console] the capture view was fed theme "${theme}", which resolves no role variables; the frame will not be this app's colours`,
		);
	}
};

/**
 * One custom property off a root, or `""` where there is no window to ask.
 *
 * The same distinction `terminalFontFamily` carries a guard for: a jsdom-bootstrapped Node
 * process has a `document` but no global `getComputedStyle`, and this module is imported by
 * tests as well as by the app.
 */
const resolveCustomProperty = (root: HTMLElement, name: string): string => {
	if (typeof getComputedStyle !== "function") return "";
	return getComputedStyle(root).getPropertyValue(name).trim();
};

/** Warned-once bookkeeping, keyed by the document's own theme attribute. */
const warnedThemes = new Set<string>();

const warnUnresolvedTheme = (root: HTMLElement): void => {
	const name = root.dataset.theme ?? "(none)";
	if (warnedThemes.has(name)) return;
	warnedThemes.add(name);
	console.warn(
		`[console] no terminal role resolved for theme "${name}": the terminal is painting xterm's own defaults, not this app's palette`,
	);
};

/** Which of the table's roles the document does not currently resolve. Empty in
 * any real render; a non-empty answer is how a frame's unthemed cell is told
 * apart from a deliberately plain one. */
export const missingTerminalRoles = (
	root: HTMLElement = document.documentElement,
): string[] => {
	const styles = getComputedStyle(root);
	const missing: string[] = [];
	for (const role of Object.keys(TERMINAL_THEME_ROLES) as TerminalThemeRole[]) {
		if (!resolveTerminalRole(styles, TERMINAL_THEME_ROLES[role]))
			missing.push(role);
	}
	return missing;
};

/**
 * The mono face and base step the mirror renders at.
 *
 * `--font-mono` is the app's own stack (Geist Mono, which ships as a Nerd Font
 * patch — §2.7), read from the token rather than restated, and `TERMINAL_FONT_SIZE`
 * is xterm's base `fontSize` in pixels at 100% scale (matching `--text-mono` at
 * 13px, which fits 80 columns inside the 640px console pane). `terminalFontSize()`
 * applies the active document font scale and rounds to an integer pixel size so
 * xterm cell metrics stay crisp.
 */
export const TERMINAL_FONT_SIZE = 13;

/**
 * Effective xterm pixel font size for the current document font scale.
 * Rounded to integer pixels so cell advances and device-pixel row rounding
 * remain sharp and deterministic.
 */
export const terminalFontSize = (
	root: HTMLElement | null = typeof document !== "undefined"
		? document.documentElement
		: null,
): number => Math.round(TERMINAL_FONT_SIZE * readFontScaleFromDocument(root));

/** Resolve one role through the generated theme variables. */
const resolveTerminalRole = (
	styles: CSSStyleDeclaration,
	role: string,
): string => {
	const kebab = kebabRole(role);
	const direct = styles.getPropertyValue(`--color-${kebab}`).trim();
	if (isColor(direct)) return direct;
	const palette = styles.getPropertyValue(`--lo-${kebab}`).trim();
	return isColor(palette) ? palette : "";
};

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const FUNCTIONAL_COLOR = /^(rgb|rgba|hsl|hsla|color)\(/;

/**
 * Whether a computed custom-property value is a colour this module can hand to
 * xterm.
 *
 * The check is deliberately narrow rather than a full CSS parse: a custom
 * property's computed value is a token stream, so an unresolved chain can read
 * `var(--lo-sunken)` — which is truthy, is not a colour, and is exactly the
 * value that would end up in the theme if this only tested for a non-empty
 * string. Hex and the three functional notations are what the palettes and the
 * generated CSS can produce.
 */
const isColor = (value: string): boolean =>
	HEX_COLOR.test(value) || FUNCTIONAL_COLOR.test(value);

/** The font string xterm measures its cell with, and the stack it paints. */
export const terminalFontFamily = (
	root: HTMLElement = document.documentElement,
): string => {
	/*
	 * A DOM IS NOT THE SAME THING AS A GLOBAL, and that distinction cost seven
	 * desktop test files before it was written down here (measured: `pnpm test:desktop`
	 * failed in seven places, `working-line-clock`, `composer-tabs`, `chat-image-expand`,
	 * `chat-link-affordances`, `run-panel-navigation`, `settings-account-gate` and
	 * `backend-settings-tiers`, every one of them with `ReferenceError: getComputedStyle
	 * is not defined` out of this line).
	 *
	 * The shape is ordinary and worth naming: a Node test that bootstraps jsdom assigns
	 * `globalThis.document` and `globalThis.window` so React can be imported, and jsdom's
	 * `getComputedStyle` lives on the WINDOW it hands you — it is not a Node global. So
	 * `typeof document !== "undefined"` is not enough, and the caller's no-DOM guard
	 * (measureCell's, which exists for exactly this process shape) walked straight past
	 * it. `readTerminalTheme` and `missingTerminalRoles` take a `root` and are
	 * renderer-only, so this is the one call site on an import-time path.
	 *
	 * With no global `getComputedStyle` there is no rendered surface to read a face from,
	 * and "monospace" is the same answer the caller's ratio branch is written around.
	 */
	if (
		typeof document === "undefined" ||
		typeof getComputedStyle !== "function"
	) {
		return "monospace";
	}
	const mono = getComputedStyle(root).getPropertyValue("--font-mono").trim();
	return mono || "monospace";
};

/**
 * One cell's advance and height, in CSS pixels, for the shipped face.
 *
 * WHY THIS IS MEASURED HERE RATHER THAN READ OFF THE TERMINAL: xterm exposes no
 * public cell metric, and the value main needs is a divisor for the pane's own
 * box. Canvas `measureText` with the same font string is what xterm's own
 * `CharSizeService` measures with, so this is the same measurement rather than a
 * second opinion.
 *
 * THE HEIGHT IS THE ROW HEIGHT XTERM WILL ACTUALLY PAINT, and that is a
 * correction rather than a refinement. This used to return `fontSize * 1.2` (the
 * line box a shared terminal allocates) on the reasoning that it "can differ from
 * xterm's rounded-up device-pixel cell by under one pixel". Measured in the built
 * app at 1380x900 / dpr 2, the difference is 1.4 px per row and the consequence is
 * not bounded at all: xterm 6 measures its char height as
 * `fontBoundingBoxAscent + fontBoundingBoxDescent` (`browser/services/
 * CharSizeService.ts`, `TextMetricsMeasureStrategy`) and then sizes each row to
 * `round(ceil(charHeight * dpr) * rows / dpr) / rows` (`browser/renderer/dom/
 * DomRenderer.ts`), which at this face and ratio is 17 px against this function's
 * 15.6. Main divides the pane's box by the number reported here, so a divisor
 * smaller than the painted row yields MORE ROWS THAN THE BOX HOLDS: the pane's
 * 791 px box was told to draw 50 rows, 850 px of terminal, and the last 59 px —
 * three and a half rows, the prompt included — were painted below the box's
 * clipped edge, where no scroll can reach them. The reported height is therefore
 * the same font metric xterm measures, rounded up to the device pixel grid the
 * same way xterm rounds it, because those two roundings are what the row height
 * IS.
 *
 * The width is measured with `W` (the widest common cell in a monospace face, and
 * what xterm measures with) and is deliberately left un-rounded, as xterm leaves
 * it: xterm's cell width is `charWidth` in device pixels with no ceiling, so a
 * hair-small reported width over-derives columns by nothing — and the design's
 * answer to a box narrower than its grid is a horizontal crop (§8.5), not a
 * smaller grid. A vertical crop has no such answer: the bottom row of a terminal
 * is where the prompt is.
 */
export const measureCell = (
	fontFamily?: string,
	fontSize: number = TERMINAL_FONT_SIZE,
	/**
	 * The ratio xterm rounds its device-pixel cell with. A parameter rather than a
	 * global read so the rounding is testable, and defaulted to the renderer's own
	 * value, which is the one xterm's `CoreBrowserService` uses.
	 */
	devicePixelRatio: number = typeof window === "undefined"
		? 1
		: window.devicePixelRatio || 1,
): { cellWidth: number; cellHeight: number } => {
	/*
	 * THE RATIO BRANCH, and both callers of it are real: a process with no DOM (a
	 * Node test importing this module through the desktop suite, which bundles the
	 * real source) gets 0.6em / 1.2em, and so does a context whose metrics cannot
	 * answer. 1.2em is the line box the shipped face is drawn in, which is the best
	 * answer available without a measurement — and it is the one value here that is
	 * NOT the painted row height, so it is only ever reachable where nothing paints.
	 */
	let cellWidth = fontSize * 0.6;
	let cellHeight = fontSize * 1.2;
	if (typeof document === "undefined") {
		return { cellWidth, cellHeight };
	}
	/*
	 * THE FONT IS RESOLVED AFTER THE GUARD rather than as a default argument, and the
	 * reason is the guard itself: `terminalFontFamily()` reads
	 * `document.documentElement`, so a default argument would evaluate it before the
	 * branch that exists for a process with no document had a chance to return —
	 * which is a ReferenceError in every Node process, the one thing that branch is
	 * written to avoid.
	 */
	const family = fontFamily ?? terminalFontFamily();
	const canvas = document.createElement("canvas");
	const context = canvas.getContext("2d");
	if (!context) return { cellWidth, cellHeight };
	context.font = `${fontSize}px ${family}`;
	const metrics = context.measureText("W");
	if (Number.isFinite(metrics.width) && metrics.width > 0) {
		cellWidth = metrics.width;
	}
	const fontHeight =
		metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
	if (Number.isFinite(fontHeight) && fontHeight > 0) {
		cellHeight = deviceRoundedRowHeight(fontHeight, devicePixelRatio);
	}
	return { cellWidth, cellHeight };
};

/**
 * The height of one row as xterm paints it, in CSS pixels.
 *
 * xterm holds its cell height in DEVICE pixels (`ceil(charHeight * dpr)`) and turns
 * it back into CSS pixels once, on the whole grid (`round(cellHeight * rows / dpr)`),
 * so the per-row height it draws is the device-ceiled one and not the font metric.
 * Exported because that round trip is the thing a test has to be able to name.
 */
export const deviceRoundedRowHeight = (
	fontHeight: number,
	devicePixelRatio: number,
): number => Math.ceil(fontHeight * devicePixelRatio) / devicePixelRatio;
