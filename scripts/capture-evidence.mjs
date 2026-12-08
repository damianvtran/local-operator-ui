#!/usr/bin/env node
/**
 * Captures visual evidence from Storybook, one frame per story per theme in
 * the sweep's theme list below.
 *
 *     node scripts/capture-evidence.mjs [storybook-origin]   # default :6017
 *
 * Drives a PRIVATE headless Chromium over raw CDP (a fresh user-data-dir under
 * /tmp, killed on exit), with no browser-automation dependency in the repo —
 * Node's built-in WebSocket speaks the DevTools protocol directly. One
 * screenshot per theme per story, written to
 * `docs/evidence-frames/<feature>/<story>/<theme>.webp` - the IGNORED frames
 * tree (see `.gitignore`); the manifest it stamps stays in `docs/evidence/`.
 *
 * To have the Storybook booted and reaped for you, wrap the run:
 *     node scripts/with-storybook.mjs -- node scripts/capture-evidence.mjs "$STORYBOOK_ORIGIN"
 *
 * Why this file exists. The review process for this app is visual: there is
 * no test runner, and the design contract (docs/branding.md) is judged by
 * looking at the surface in every theme, because a contrast or spacing defect
 * that hides in one theme is still a defect. A hand-taken screenshot set
 * cannot be reproduced or extended; this can, and the MR evidence comes from
 * the same tool the next reviewer will run.
 *
 * The Storybook it reads has to BUILD first, and the config on `main` now does.
 * This paragraph used to say the opposite - that the shipped `.storybook/main.ts`
 * set `reactDocgen: "react-docgen-typescript"`, that the pair threw `Cannot read
 * properties of undefined (reading 'React')` under TypeScript 7 before a single
 * frame was taken, and that a capturer must boot with `reactDocgen: false` in
 * its own checkout until the config moved. It moved: `.storybook/main.ts` sets
 * `reactDocgen: "react-docgen"` (with the why beside it), and the shipped config
 * boots this rig unmodified - the log prints `Using tsconfig paths for
 * react-docgen` and the first frame is taken. A capturer that still follows the
 * old paragraph is disabling a docgen mode the tree no longer uses, which costs
 * only the types-driven prop tables `react-docgen` already gives up.
 */

import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFramePaints, frames as frameFiles } from "./check-evidence.mjs";
import { withMockKeychain } from "./chrome-keychain.mjs";
import { isEntryPoint } from "./entry-point.mjs";
import { EVIDENCE_TZ, pinnedEvidenceEnv } from "./evidence-tz.mjs";
import { loadPalettes } from "./palette-source.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/*
 * The FRAMES tree and the PROOF tree are two trees, split by whether a
 * checkout can reproduce the file.
 *
 * A frame is rig output: `node scripts/capture-evidence.mjs` regenerates it,
 * which is why `docs-library-captures/` is ignored for the same reason (see
 * `.gitignore`). Committing them made every worktree materialise its own copy
 * of the pixels - 955 MB measured at origin/main on 2026-10-20 - that it will
 * never read. The manifest, each
 * set's README and the proof JSONs are the rationale and the assertions the
 * gate reads - small, and meaningless if nobody has them - so they stay in
 * `docs/evidence/`.
 *
 * The two are declared together because moving one without the other is this
 * change's failure mode: a manifest that describes a tree no checkout has is
 * what `check-evidence.mjs` exists to refuse.
 */
const OUT = join(ROOT, "docs", "evidence-frames");
const MANIFEST_DIR = join(ROOT, "docs", "evidence");
const ARGS = process.argv.slice(2);
const flag = (name, args = ARGS) => {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	return hit ? hit.slice(name.length + 3) : null;
};
const ORIGIN = ARGS.find((a) => !a.startsWith("--")) ?? "http://localhost:6017";

/*
 * Optional narrowing, for a REMEDIATION recapture rather than a sweep.
 *
 * `--only=<substring>` limits the story list and `--themes=a,b` the palettes;
 * either one switches the run to append-mode, so the existing set is left in
 * place instead of being deleted and re-taken. A full sweep is still the
 * default and still wipes `docs/evidence`, because a partial set that silently
 * kept stale frames is the failure this whole file exists to prevent.
 *
 * The narrowing exists because a review round asks for two frames, not 474: a
 * refresh of the whole set costs half an hour and rewrites 400 frames nobody
 * reviewed, which buries the two that changed. `manifest.json`'s
 * `partialCapture` records that this happened so the next reader can tell a
 * narrowed set from a swept one.
 *
 * UNDER `--only`, `--themes` MAY NAME ANY PALETTE IN THE REGISTRY, not only the
 * twelve in the sweep's list below. The list is a bounded representative set
 * (see its own note for the arithmetic), so a narrowed run is the only way to
 * photograph one surface in the other forty-seven themes without paying the
 * sweep's multiplication — which is what `docs/evidence/settings-appearance/`
 * is, the appearance picker in all fifty-nine. A full sweep still intersects
 * with the list, because a stray id must not silently widen a run that writes
 * `manifest.themes`. Ids are checked against the palettes on disk rather than
 * trusted: a frame named after a theme the app does not have is worse than a
 * missing one, and `--themes=typo` would otherwise write `typo.webp`.
 *
 * A COLD STORYBOOK CAN MISS THE FIRST CAPTURE'S THEME BUDGET (QA note on
 * #1153, 2026-10-17): while vite optimizes dependencies the document can
 * arrive without its theme inside the 10s window, which reads as a rig
 * failure and is not one — warm the server with one page load (or simply
 * retry once) and the capture takes. The frames are deterministic either way;
 * only the first hit's timing differs.
 */
const ONLY = flag("only");

/**
 * `--dirs=a,b` narrows the sweep to the STATES a set writes, by their directory.
 *
 * `--only=` matches a story id, and a set's states all live on ONE story - 21
 * entries of `chat-canonical-links--detected-targets` write 21 different
 * directories - so a per-state narrowing is not expressible with a prefix. That
 * matters for a reason beyond tidiness (2026-09-17): a long run on a loaded
 * machine died silently three times, and a run that is narrowed to one or two
 * states costs minutes when that happens instead of the whole set. The directory
 * an entry writes is the one the run itself computes (`entryOptions?.dir ??
 * <story leaf>`), so this reads the same expression rather than a second opinion
 * about what an entry is called.
 */
const DIR_FILTER = flag("dirs")?.split(",").filter(Boolean) ?? null;

/**
 * The keys this rig can press, and the codes Chromium's bindings require beside
 * the key NAME.
 *
 * `windowsVirtualKeyCode`/`nativeVirtualKeyCode` are not optional: a
 * `dispatchKeyEvent` without them is rejected at the bindings layer, and a rig
 * that ignored the rejection would file a resting frame under a key its claim
 * says was pressed - the same trap the mouse options in this file document.
 */
/**
 * The console pane's shipped default width, in px.
 *
 * `DEFAULT_RIGHT_SLOT_WIDTH` from `ui-preferences-store.ts` — the slot's one
 * default, which at `TERMINAL_FONT_SIZE = 13` is `ceil(80 columns x 7.8px) + 16px
 * of chrome` — restated here because this file is JavaScript and cannot import the
 * store's TypeScript. (It was `ceil(100 columns x 7.8px) + 16px` = 796 before the
 * #872 follow-up gave every pane one default.) The restatement is pinned by
 * `scripts/console-pane.test.mjs`, which reads both and fails when they differ, so
 * a font step or a column count that moves upstream breaks a test rather than
 * silently re-cropping every console frame.
 */
const CONSOLE_PANE_WIDTH = 640;

const KEY_CODES = {
	Escape: { code: "Escape", keyCode: 27 },
	Tab: { code: "Tab", keyCode: 9 },
	/*
	 * The menu-walk keys the identity entries use: `ArrowDown` moves Radix's
	 * roving focus onto the first row (the keyboard-highlight frame) and `Enter`
	 * commits it (the busy frame's pick). Both had to exist here rather than in
	 * a selector because a highlight is keyboard STATE, not a clickable target.
	 */
	ArrowDown: { code: "ArrowDown", keyCode: 40 },
	/*
	 * The viewer's walk takes BOTH arrows — the in-group carousel added
	 * `ArrowLeft` beside `ArrowRight` above — and the set's left-wrapping frame
	 * is a real left press rather than a mirror of the right one.
	 */
	ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
	/*
	 * `ArrowRight` opens a Radix submenu (`DropdownMenuSub`), which is the only
	 * gesture that does: a SubTrigger opens on pointermove or on this key, and NOT
	 * on a click, so an entry that needs the submenu's own content on screen has
	 * to walk the menu the way a keyboard reader does - `ArrowDown` to rove onto
	 * the trigger, then `ArrowRight` to open it (issue #756's transcript-display
	 * submenu; see that entry's note).
	 */
	ArrowRight: { code: "ArrowRight", keyCode: 39 },
	Enter: { code: "Enter", keyCode: 13 },
};

/*
 * Selectors the round-1 image-expand tuples drive, named once because two of them
 * are the same button seen from a pointer and from the keyboard.
 */
const IMAGE_EXPAND_PICTURE = 'button[title^="Click to expand"]';
/*
 * The picture's actions trigger. Its accessible name moved with the image
 * action menu (`Actions for <name>`, the supplement-row vocabulary) and is
 * matched by PREFIX because the name carries the picture's own label; each
 * story below mounts one picture, so the prefix names exactly one control.
 */
const IMAGE_EXPAND_FILE_ACTIONS = 'button[aria-label^="Actions for"]';
const IMAGE_ACTIONS_TRIGGER = 'button[aria-label^="Actions for"]';
/*
 * The image viewer's own controls (`image-viewer-controls`), named by their
 * shipped accessible names — the same strings the jsdom suite asserts. The
 * picture itself is `IMAGE_EXPAND_PICTURE` above: one production button, one
 * selector, and the new set presses the same control the old one does.
 */
const VIEWER_FRAME = "[data-image-viewport]";
const VIEWER_FILMSTRIP = "[data-image-filmstrip]";
const VIEWER_ZOOM_IN = 'button[aria-label="Zoom in"]';
const VIEWER_RESET = 'button[aria-label="Reset view"]';
const VIEWER_NEXT = 'button[aria-label="Next image"]';
const VIEWER_CLOSE = 'button[aria-label="Close image"]';
const VIEWER_TILE_ONE = '[data-fold-media] button[aria-label="Expand Image 1"]';
const VIEWER_TILE_TWO = '[data-fold-media] button[aria-label="Expand Image 2"]';
const VIEWER_CONTROLS = "[data-image-viewer-controls]";
/*
 * The carousel's SECOND picture, by a signature of its own bytes: the group
 * fixture is a 400x1200 portrait whose base64 opens with this 40-character
 * sequence (checked unique across the story's fixtures), so `carousel-open`
 * can claim at shutter time that the viewer holds THAT picture — the frame,
 * not just the tuple, proves "opened ON the pressed tile" (agent review round
 * 1, R1-5: with the first tile pressed, "pressed" and "first" were the same
 * cell and the frame could not discriminate).
 */
const PORTRAIT_SRC_SIGNATURE = "iVBORw0KGgoAAAANSUhEUgAAAZAAAASw";
const THEME_FILTER = flag("themes")?.split(",").filter(Boolean) ?? null;
const PARTIAL = Boolean(ONLY || THEME_FILTER || DIR_FILTER);

/** Every palette id the registry has, read the one way the gates read them. */
const PALETTE_IDS = new Set(loadPalettes().map(({ id }) => id));

/*
 * A backend on the configured port normally fails the run, because a captured
 * frame must be a function of the tree. `--allow-backend` states that the
 * operator knows one is running and is not capturing any surface that talks to
 * it — the tool-row stories render from fixture records and never call out.
 * It is opt-in per run, and it never applies to a full sweep.
 */
const ALLOW_BACKEND = ARGS.includes("--allow-backend") && PARTIAL;

/*
 * How long the theme guard waits for the story's decorator to apply the
 * palette it was navigated with, before it gives up and fails the run.
 *
 * The guard POLLS `document.documentElement.dataset.theme` rather than
 * sleeping once, for the reason its own comment gives at the call site: the
 * wait is paid only by the story that needs it instead of by all 372 frames.
 * 10 s is a correct budget on an idle machine.
 *
 * IT IS TOO SHORT ON A LOADED ONE, and that is a measurement rather than a
 * guess (2026-09-18, this host, load averages 144-233): driving the rig's own
 * story over CDP, `chat-canonical-links--detected-targets` reaches
 * `tokyoNight` at **72.1 s**, and even the default `localOperatorDark` at
 * 30-66 s, while this window is 40 x 250 ms plus the 900 ms post-navigation
 * settle, ~10.9 s - a 3-7x shortfall. The rig could not take a SINGLE frame at
 * that load: three runs died at the set's first entry with `document carries
 * theme "" after 10s`.
 *
 * So the budget is a knob. IT DEFAULTS TO THE VALUE THE RIG USES TODAY, so the
 * gate's determinism, the committed frames and every existing capture are
 * unaffected; a run on a busy box raises it and says so. Opt in with
 * `--theme-settle-ms=<ms>` or `LOCAL_OPERATOR_UI_THEME_SETTLE_MS` in the
 * environment (the flag wins). A MALFORMED VALUE IS REFUSED rather than
 * silently replaced by the default: a run that quietly reverted to 10 s would
 * reproduce exactly the failure this knob exists to avoid, on a machine where
 * it is already known not to fit. The space-separated spelling
 * (`--theme-settle-ms 300000`) is refused BY NAME rather than falling through to
 * the default, because the file's own `flag()` shape matches only the `=` form
 * (round 5, R5-8). The flag is not restricted to narrow runs, but a full sweep
 * should keep the shipped budget.
 *
 * THIS KNOB IS THE THEME GUARD'S ALONE, and the guard next door keeps its own
 * fixed ~10 s (`evaluateUntil`'s 50 x 200 ms) deliberately rather than by
 * oversight: that wait is for a selector or a text aim inside a story that has
 * already settled its theme, it is bounded by the same 10 s the theme window
 * always had, and the round-3 and round-4 passes both fitted inside it. A
 * reader raising this number does not thereby raise that one - if a future pass
 * finds a box where the aim times out, the honest fix is a budget for that
 * wait, measured the way this one was.
 */
/*
 * A whole number of milliseconds, for `resolveThemeSettleMs`'s validation.
 *
 * At the top level rather than inline because that is the rule this file is
 * held to (`lint/performance/useTopLevelRegex`, the same one `DEBUG_PORT_LINE`
 * below is hoisted for): a literal inside a function is re-created on every
 * call. It must also sit ABOVE the resolver's own module-scope call, which is
 * why it is here rather than beside `API_URL_LINE` where the rest of the flag
 * parsing lives: a `const` used before its declaration in that path throws a
 * `ReferenceError` from the temporal dead zone, which reads as a load failure
 * rather than as the refusal the caller wrote.
 */
const WHOLE_MILLISECONDS = /^\d+$/;

export const THEME_SETTLE_DEFAULT_MS = 10_000;
/** The guard's poll interval, which is what turns the budget into attempts. */
export const THEME_SETTLE_POLL_MS = 250;
export const THEME_SETTLE_ENV = "LOCAL_OPERATOR_UI_THEME_SETTLE_MS";

/**
 * The theme guard's budget, resolved from argv then the environment.
 *
 * Read as a function of its inputs rather than straight off `process` so the
 * three properties that matter are testable without a capture: the flag is
 * honoured, the default is the shipped 10 s, and a value that is not a
 * positive whole number of milliseconds THROWS. Failing closed is the point -
 * see the constant's note above for what a silent default costs here.
 */
export const resolveThemeSettleMs = (args = ARGS, env = process.env) => {
	/*
	 * The value is read through this file's own `flag()`, so the knob cannot
	 * drift from the shape every other flag here has - and that shape's one trap
	 * is refused BY NAME rather than left to fall through: a space-separated
	 * `--theme-settle-ms 300000` matches no `--theme-settle-ms=`, so the run
	 * would quietly take the 10 s default on the machine that has already shown
	 * 10 s does not fit, which is the one outcome the constant's note says must
	 * not happen silently (round 5, R5-8).
	 */
	if (args.includes("--theme-settle-ms")) {
		throw new Error(
			`--theme-settle-ms takes its value joined with '=': write --theme-settle-ms=<ms>, not "--theme-settle-ms <ms>"`,
		);
	}
	const raw = flag("theme-settle-ms", args) ?? env[THEME_SETTLE_ENV];
	if (raw === undefined) return THEME_SETTLE_DEFAULT_MS;
	const text = String(raw).trim();
	const value = Number(text);
	if (
		!WHOLE_MILLISECONDS.test(text) ||
		!Number.isSafeInteger(value) ||
		value <= 0
	) {
		throw new Error(
			`--theme-settle-ms / ${THEME_SETTLE_ENV} must be a positive whole number of milliseconds, got ${JSON.stringify(raw)}`,
		);
	}
	return value;
};

const THEME_SETTLE_MS = resolveThemeSettleMs();

const API_URL_LINE = /^VITE_LOCAL_OPERATOR_API_URL=(.+)$/m;

/**
 * The line Chrome prints on stderr once its debug port is up.
 *
 * Hoisted out of the `stderr.on("data")` handler it is used in, which is the
 * rule `lint/performance/useTopLevelRegex` states: a literal inside a callback
 * is re-created on every chunk, and this handler is fed every line Chrome
 * writes during boot.
 */
const DEBUG_PORT_LINE = /DevTools listening on (ws:\/\/[^\s]+)/;

/*
 * The backend the app talks to, resolved the way the renderer resolves it:
 * `.env` if present, otherwise the schema's own default. Written out here it
 * would be a second copy free to drift from the first, which is the bug this
 * is here to catch.
 */
const BACKEND_ORIGIN = (() => {
	let configured;
	try {
		const env = readFileSync(join(ROOT, ".env"), "utf8");
		configured = env.match(API_URL_LINE)?.[1].trim();
	} catch {
		// no .env, which is the schema-default case
	}
	return new URL(configured || "http://localhost:1111").origin;
})();

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/*
 * THE SWEEP'S THEME LIST IS A DELIBERATELY BOUNDED SET, NOT "every theme the
 * app ships".
 *
 * Every story below is captured once per theme, so this list multiplies the
 * whole evidence set. It held the twelve palettes this app shipped, and it still
 * holds them: those twelve are painted on every surface in this file, which is
 * what makes a frame comparable with the ones committed before it, and they
 * span both modes and the two brand ramps. The registry now carries
 * fifty-nine, so a full sweep is a 59/12 multiple of the swept set: from the
 * **6,832** frames committed today — `find docs/evidence -name '*.webp' | wc -l`
 * and `git ls-files --cached --others --exclude-standard docs/evidence | grep -c
 * '\.webp$'`, both 6,832 at this head —
 * holding **262 MB** on disk — `du -sh docs/evidence`, the filesystem figure
 * rather than the 189.8 MiB the files' own bytes sum to — of which **5,697**
 * stand outside the 78 declared supplementary sets, to roughly **33,000 frames
 * and ~1.3 GB**. A run goes from about half an hour to several — on a box that
 * several other worktrees are working in at the same time, and this note's own
 * arithmetic was measured wrong by that margin on 2026-09-18: a full set projected
 * at half an hour took 7-33 s per frame under load averages above 400 with seven
 * to eleven sibling capture rigs running, i.e. 11-52 hours. Treat the projection
 * as a function of the box, not of the rig.
 *
 * Re-derive those three numbers from the tree this note ships in rather than
 * carrying them forward, and name the commands. Three earlier revisions of this
 * note got that wrong in the same way, one fold apart: 4,379 / 167 MB / 3,762 and
 * a projection of ~21,000 (review round 1, M-2; QA round 1, Q-1 — the same
 * defect, found twice), then 4,851 / 195 MB / 4,110, which was the second fold's
 * triple and, worse, attributed 4,110 to `manifest.json`'s own `frames` while the
 * manifest carried 4,184 (round 2, M-1), and then 4,925 / 196 MB / 4,184 against a
 * tree carrying 6,832 / 262 MB / 5,697 (re-derived 2026-09-18, the theme-legibility
 * pass, by the commands above — main's own evidence work had grown the set by a
 * third and nobody re-ran the step the note asks for). The rule that keeps it right
 * is not "update the number" but "update the number AND the record it points at,
 * from the tree you are committing": 5,697 is the manifest's `frames` at this
 * head, 6,832 is what both count commands return, and the 1,135 difference is the
 * frames inside the declared sets. The conclusion survives all four corrections: a
 * full sweep is five to six times this set and over a gigabyte of WebP. The
 * twelve stay the spine because the
 * forty-seven they do not cover are covered where it matters rather than
 * silently dropped:
 *
 *   - `pnpm check-themes` asserts every contrast floor over ALL fifty-nine
 *     palettes, because the contract reads the palette directory rather than
 *     this list;
 *   - `docs/evidence/settings-appearance/` carries the appearance picker in all
 *     fifty-nine, once, because that is the surface a palette port is judged on;
 *   - any other theme can be captured on demand, with no code change, through
 *     `--themes=<a,b,…>` (a comma-separated `ThemeName` list — intersected with
 *     this literal for a sweep, and free of it under `--only`, which is how a
 *     single surface is captured in the whole registry).
 *
 * So a frame in `localOperatorDark` is a picture of every surface in the app,
 * and a frame in `catppuccinMocha` is one command away rather than free by
 * default. Growing this list is a decision about the evidence budget rather
 * than about coverage, which is why it is written down here instead of implied.
 */
export const THEMES = [
	"localOperatorDark",
	"localOperatorLight",
	"dracula",
	"dune",
	"sage",
	"monokai",
	"tokyoNight",
	"iceberg",
	"radient",
	"neon",
	"obsidian",
	"synth",
];

/**
 * The stories that constitute the evidence set: story id plus the viewport it
 * is captured at.
 *
 * This list is the review surface. A story missing from it is a surface nobody
 * looks at, and round 2 caught exactly that: the set had shrunk to eight
 * stories drawn from four of fifteen story files, so the shell, the canvas,
 * agent-hub, schedules and the composer had no visual evidence at all and two
 * findings about them could not be judged. When you add a story file, add it
 * here.
 *
 * Viewports are the real shipped sizes, not whatever fits. The installer was
 * captured at 900x700 while its own story declares 1380x800 and the shipped
 * window is 1380x800, so the committed frame was a responsive fallback with
 * the brand mark clipped in half - evidence of a layout the user never sees.
 *
 * The shell is swept at four widths because two 220px rails at 800px consumed
 * 28.5% of the window before any content, and a single wide capture hides
 * exactly that class of defect.
 */
/**
 * The by-session section, for `scrollTo` (see the note in the list below).
 *
 * Spelled once: six entries park the body on it, and a selector copied six
 * times is a selector that will be updated five times.
 *
 * SINGLE-quoted attribute value on purpose. This string is interpolated into
 * `Runtime.evaluate` through `JSON.stringify`, and the result is then placed in
 * a template literal in this file: `\"` inside a JSON string is a plain `"` by
 * the time the page parses it, so a double-quoted attribute value closes the
 * selector's own string and the whole expression becomes a syntax error that
 * surfaces as `scrollTo` matching nothing. Single quotes need no escaping and
 * survive both hops.
 */
export const SESSION_SECTION =
	"[data-panel-body] section:has(input[aria-label='Search sessions'])";

/**
 * The by-model section, for `scrollTo` (see the note in the list below).
 *
 * Same reason as `SESSION_SECTION`, one section along: the By-model table sits
 * below the stat grid, the chart and the two aggregate tables, and the panel
 * body is capped at `min(76vh, 760px)`, so it is in no at-rest frame at any
 * viewport - a taller one only adds margin. Design round 2 (D9) found four of
 * the tokens-per-second stories byte-identical for exactly that reason: the
 * loading skeleton, the empty answer and the failure sentence all live inside
 * this section, so with the section out of frame the four names were one image.
 *
 * The hook is NOT the table's own accessible name, and that is a measured
 * correction rather than a preference: the three `model-rows-*` states render a
 * skeleton or a notice INSTEAD of the table (`ModelTable` returns early for
 * `loading`/`null` and for `error`), so a selector keyed on
 * `aria-label='Generation rate by model…'` matches nothing in exactly the three
 * states this parking exists for — it failed with "matched nothing" on the
 * first attempt. The By-model section is instead named by the section that
 * FOLLOWS it, through the same by-session hook `SESSION_SECTION` already
 * trusts, which every one of these stories renders and which no early return
 * removes. The sibling combinator has to be spelled as ONE flat relative
 * selector, not as a `:has()` inside a `:has()`: nested `:has()` is invalid CSS,
 * the expression threw, and the run reported it as a bare "failed" rather than
 * as a selector that matched nothing.
 */
export const MODEL_SECTION =
	"[data-panel-body] section:has(+ section input[aria-label='Search sessions'])";

/**
 * THE ENTRY SHAPE, spelled once here because the list below is long enough that
 * a reader meets the options before any one entry explains them.
 *
 * A tuple is `[storyId, width, height, options?]`. The options this rig honours,
 * and what each makes real:
 *
 *   - `press`       one selector, or an array of them, pressed in order through
 *                   Chromium's own input pipeline (a real move/press/release at
 *                   the element's centre, so React's handlers see a real event).
 *   - `hover`       a real pointer move onto the selector, asserted against
 *                   `:hover` before the shutter - a frame filed under a hover is
 *                   one the element genuinely matched.
 *   - `tabTo`       real Tab presses until the selector holds focus; a selector
 *                   that never takes focus FAILS the run.
 *   - `keys`        named keys (`KEY_CODES`) dispatched to whatever holds focus,
 *                   with a settle after each.
 *   - `type`        text inserted through `Input.insertText`.
 *   - `dir`         the directory the frame is written to, when a story has more
 *                   than one state.
 *   - `expectPresent` / `expectGone`  one-shot claims read AT SHUTTER TIME, so a
 *                   closed menu (or a control that never appeared) fails the run
 *                   rather than shipping a resting frame under a state's name.
 *   - `touch`, `reducedMotion`  viewport media state, reset for every frame.
 *   - `prefs`       extra keys merged into the persisted `useUiPreferencesStore`
 *                   state this rig seeds before any app script runs (see the
 *                   seed call in the capture loop). It exists for a preference
 *                   the rendered frame is a FUNCTION of - issue #756's
 *                   `transcriptDisplayMode`, whose two values are the two cells
 *                   of a pair - and it is the seeded store rather than a story
 *                   arg because the store is what the shipped component reads.
 */
/*
 * ONE CLAIM FOR THE ALWAYS-VISIBLE RAIL'S NOTICE ROWS (the options half only: each
 * row stays a literal `[story, w, h, options]` array, which is the shape
 * `check-evidence.mjs`'s `declaredStoryRows` counts). It asserts all six doors, the
 * one lit door, and the notice of `kind` drawn WITH ITS BODY - a progress notice waits
 * `SLOT_NOTICE_PROGRESS_DELAY_MS` before its sentence is drawn (UX round 1, U1), so
 * the bar alone is not the claimed state and the poll holds the shutter for the
 * sentence, with `title` checked against the copy the frame carries.
 */
const railNoticeExpect = (lit, kind, title) => ({
	expect: {
		pollMs: 3000,
		expression: `(() => {
				const ids = [...document.querySelectorAll("[data-panel-rail-item]")].map((el) => el.getAttribute("data-panel-rail-item"));
				if (ids.join(",") !== "run,ask,browser,console,canvas,code") return "the rail shows [" + ids.join(",") + "], expected all six doors";
				const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
				if (pressed.join(",") !== ${JSON.stringify(lit)}) return "the rail lights [" + pressed.join(",") + "], expected [${lit}]";
				const pane = document.querySelector('[data-slot-pane-notice=${JSON.stringify(kind)}]');
				if (!pane) return "the ${kind} notice is not drawn";
				const body = pane.querySelector("[data-slot-pane-notice-body]");
				if (!body) return "the ${kind} notice's body is not drawn yet";
				if (!body.textContent.includes(${JSON.stringify(title)})) return "the ${kind} notice reads " + JSON.stringify(body.textContent);
				return true;
			})()`,
		message: `the always-visible rail: six doors, the ${kind} notice drawn with its body and its door lit (D1/D3)`,
	},
});

/*
 * NO HORIZONTAL OVERFLOW IN THE NOTIFICATIONS DETAIL PANE (the overflow fix). The frame
 * alone cannot prove "nothing is clipped", because the clip is exactly what hides it;
 * so the shutter waits until the pane's scroller, its column, and every direct child
 * report `scrollWidth <= clientWidth`, and the run refuses the frame otherwise.
 */
const noPaneOverflowExpect = {
	expect: {
		pollMs: 3000,
		expression: `(() => {
			const pane = document.querySelector("[data-notification-detail]");
			if (!pane) return "the detail pane is not drawn";
			if (!pane.querySelector(".lo-markdown, [data-lo-ask-row]")) return "the pane has no body yet";
			const column = pane.parentElement;
			const row = column.parentElement;
			const limit = Math.min(row.getBoundingClientRect().right, window.innerWidth);
			const boxes = [column, pane, ...pane.children];
			/* BOTH readings: a column that GREW past its slot has scrollWidth == clientWidth
			   and is caught only by its rect against the row and the viewport. */
			const over = boxes.filter(
				(box) =>
					box.scrollWidth > box.clientWidth + 0.5 ||
					box.getBoundingClientRect().right > limit + 0.5,
			);
			if (over.length > 0)
				return "overflow: " + over.map((box) => (box.tagName + "." + String(box.className).split(" ").slice(0, 3).join(".")) + " sw=" + box.scrollWidth + " cw=" + box.clientWidth + " right=" + Math.round(box.getBoundingClientRect().right) + " limit=" + Math.round(limit)).join("; ");
			return true;
		})()`,
		message:
			"the detail pane and each direct child fit their width (scrollWidth <= clientWidth)",
	},
};

export const STORIES = [
	/*
	 * The Notifications detail pane's ask card through each state of one press
	 * (answered, declined, dismissed, sending, a transport failure with Retry,
	 * delivered), over two near-identical asks in one conversation; and a body with
	 * a 200-character unbroken token at three widths (the overflow fix). Each
	 * play-driven state holds the shutter until its claim is on screen.
	 */
	["notifications-page--ask-pane-pending", 1280, 1100],
	["notifications-page--ask-pane-sending", 1280, 1100],
	["notifications-page--ask-pane-answered", 1280, 1100],
	["notifications-page--ask-pane-secret-answered", 1280, 1100],
	["notifications-page--ask-pane-delivered", 1280, 1100],
	["notifications-page--ask-pane-declined", 1280, 1100],
	["notifications-page--ask-pane-dismissed", 1280, 1100],
	["notifications-page--ask-pane-error", 1280, 1100],
	["notifications-page--long-body-wide", 1600, 900, noPaneOverflowExpect],
	["notifications-page--long-body-1024", 1024, 900, noPaneOverflowExpect],
	["notifications-page--long-body-narrow", 820, 900, noPaneOverflowExpect],
	/* The same width probe over the ask states: the cards and the filter row. */
	/* Translucency on: the rounded pane over the window glass (the polish half). */
	[
		"notifications-page--long-body-wide",
		1600,
		900,
		{ glass: true, dir: "long-body-wide-glass" },
	],
	[
		"notifications-page--ask-pane-delivered",
		1024,
		900,
		{
			...noPaneOverflowExpect,
			dir: "ask-pane-delivered-1024",
		},
	],
	/*
	 * These two DECLARE their content height rather than the 900 the harness
	 * defaults to, and the reason is a trap that cost real pixels: since the
	 * transcript became its own `overflow-auto` container, the document reports
	 * the VIEWPORT height, so `max(documentElement.scrollHeight, declared)`
	 * returns the declared 900 and the capture clips the conversation mid-line -
	 * `conversation-reasoning-open` lost 2,427px including two of the three open
	 * reasoning panels it exists to evidence. The heights are the ones these
	 * surfaces were committed with (1409 / 3327), so the frames keep the
	 * full transcript and a re-capture is a fair comparison again. `conversation`
	 * carries the 1409 its removed `conversation-with-reasoning` twin was captured
	 * at: with the `showAgentReasoning` preference gone it renders that twin's
	 * rows (reasoning shown, closed), not the 1308 reasoning-hidden list.
	 */
	/*
	 * THE PROVIDER SIGN-IN, PROVIDERS PAGE, ONBOARDING AND DISCOVERABILITY SET.
	 *
	 * Every row below is a story id, a viewport and -- where the state arrives a
	 * beat after the click -- the selector that must be PRESENT before the shutter
	 * opens. That third field is not decoration: four terminal rows used to be
	 * photographed 900 ms in, while the stories reach their terminal state about
	 * 1.5 s after the click, so `succeeded`, `expired`, `gone-404` and `failed`
	 * were committed as four copies of the WAITING panel and the PR claimed
	 * evidence it did not have (code round 1 M3, design round 1 D1, QA round 1
	 * Q8). `scripts/evidence-sign-in-states.test.mjs` holds those four hashes
	 * apart, so the same mistake fails a test rather than a review.
	 *
	 * The two waiting rows are the released backend's sequence (the sign-in url
	 * arrives on the first POLL rather than on the start reply) and the newer one
	 * (url on the reply): the defect this set exists for was backend-shape
	 * dependent, and a frame of only one shape cannot show that both work.
	 *
	 * The story's bridge is scripted and its `openAuthorization` RECORDS instead
	 * of opening a browser, so these frames are publishable by construction.
	 */
	["provider-sign-in-onboarding--providers-first-run", 1280, 1100],
	["provider-sign-in-onboarding--providers-connected", 1280, 1100],
	["provider-sign-in-onboarding--providers-connected-menu", 1280, 1100],
	["provider-sign-in-onboarding--panel-idle", 1280, 620],
	[
		"provider-sign-in-onboarding--panel-waiting-legacy-backend",
		1280,
		620,
		{ dir: "panel-waiting-first-click-released-backend" },
	],
	[
		"provider-sign-in-onboarding--panel-waiting-current-backend",
		1280,
		620,
		{ dir: "panel-waiting-url-on-start-reply" },
	],
	["provider-sign-in-onboarding--panel-device-code", 1280, 620],
	["provider-sign-in-onboarding--panel-optional-paste", 1280, 620],
	["provider-sign-in-onboarding--panel-optional-paste-open", 1280, 780],
	["provider-sign-in-onboarding--panel-paste-required", 1280, 620],
	/*
	 * The same paste body reached with NO url at all, which is the case a released
	 * backend's Token Plan sign-in hits (QA round 1 Q2).
	 */
	[
		"provider-sign-in-onboarding--panel-paste-required-no-url",
		1280,
		620,
		/*
		 * The spinner this row exists to catch is a DIFFERENT image from the paste
		 * body, so a hash comparison alone cannot tell them apart from the other
		 * states: the attribute is the claim (review round 2 R2-m2).
		 */
		{ expectPresent: '[data-sign-in-state="paste-required"]' },
	],
	/*
	 * `launch_url` set beside the provider's own `auth_url`: the sentence must name
	 * the provider, not the backend's loopback alias (code round 1 M1, UX N2).
	 */
	["provider-sign-in-onboarding--panel-waiting-launch-url", 1280, 620],
	/*
	 * The refused verdict in the ROW, with its panel open -- the state three rounds
	 * judged without a frame (design D13/D14/D15, review R4-M2, UX U15/U16). The
	 * shutter waits for the claim's tone rather than for the clock, because the claim
	 * arrives with the verdict's first answer: a beat earlier this frame is the same
	 * row photographed as a healthy sign-in (the paste-required row's own guard).
	 */
	[
		"provider-sign-in-onboarding--panel-refused-verdict",
		1280,
		900,
		/*
		 * The VERDICT on the settled view is what this frame exists for (U19): the shutter
		 * waits for it rather than for the clock, and the same attribute carries the tone
		 * so the refusal cannot be photographed as a success.
		 */
		{ expectPresent: '[data-verdict="attention"]' },
	],
	/*
	 * Superseded by another sign-in: cancelled, in the backend's own sentence, and
	 * never rendered before this round (design round 1 D1).
	 */
	[
		"provider-sign-in-onboarding--panel-cancelled-superseded",
		1280,
		620,
		{ expectPresent: '[data-sign-in-state="unfinished"]' },
	],
	[
		/*
		 * D2's pair (design round 6): the unconfirmed register and the API-key route
		 * under a refused verdict. Both shipped with jsdom-only assertions, so neither
		 * had a frame; the first is the state a first run actually reaches after a
		 * sign-in the backend will not confirm, and the second is the route U19's
		 * contradiction survived on.
		 */
		"provider-sign-in-onboarding--panel-succeeded-unconfirmed",
		1280,
		900,
		{ expectPresent: '[data-verdict="neutral"]' },
	],
	[
		"provider-sign-in-onboarding--panel-key-refused-verdict",
		1280,
		900,
		{ expectPresent: '[data-verdict="attention"]' },
	],
	[
		"provider-sign-in-onboarding--panel-succeeded-with-default",
		1280,
		620,
		{ expectPresent: '[data-sign-in-state="succeeded"]' },
	],
	[
		"provider-sign-in-onboarding--panel-expired",
		1280,
		620,
		{ expectPresent: '[data-sign-in-state="unfinished"]' },
	],
	[
		"provider-sign-in-onboarding--panel-gone-404",
		1280,
		620,
		{ expectPresent: '[data-sign-in-state="unfinished"]' },
	],
	[
		"provider-sign-in-onboarding--panel-failed",
		1280,
		620,
		{ expectPresent: '[data-sign-in-state="unfinished"]' },
	],
	["provider-sign-in-onboarding--panel-api-key", 1280, 620],
	["provider-sign-in-onboarding--panel-invalid-key", 1280, 660],
	["provider-sign-in-onboarding--panel-key-saved", 1280, 620],
	["provider-sign-in-onboarding--panel-key-saved-unchecked", 1280, 660],
	["provider-sign-in-onboarding--panel-local", 1280, 620],
	["provider-sign-in-onboarding--onboarding-step-1", 1280, 900],
	["provider-sign-in-onboarding--onboarding-step-1-connected", 1280, 900],
	["provider-sign-in-onboarding--onboarding-step-2-applied", 1280, 900],
	["provider-sign-in-onboarding--onboarding-step-2-proposed", 1280, 900],
	/*
	 * The path current users take: a released backend applies no default and
	 * suggests none, so step 2 has to ask -- and has to write what it shows
	 * (code round 1 M2, QA round 1 Q3, UX round 1 U1).
	 */
	["provider-sign-in-onboarding--onboarding-step-2-choose", 1280, 900],
	["provider-sign-in-onboarding--onboarding-step-2-no-catalogue", 1280, 900],
	["provider-sign-in-onboarding--onboarding-step-3", 1280, 900],
	/*
	 * And its ADD-KEYS branch, which is the other half of the same step: every
	 * catalogue provider gets its own field, and Free is no longer selected.
	 * The six rows are what the frame is about, so the shutter waits on one of
	 * them rather than on the click's own promise.
	 */
	[
		"provider-sign-in-onboarding--onboarding-step-3-keys",
		1280,
		900,
		{ expectPresent: '[data-search-key="BRAVE_API_KEY"]' },
	],
	["provider-sign-in-onboarding--empty-chat-card", 1280, 620],
	["provider-sign-in-onboarding--connect-dialog", 1280, 900],

	/*
	 * The rail's account row in the states the operator's report names (a failed
	 * read must name the state and carry the way back; a read in flight must
	 * not). Sized to the rail's own foot: the 260px column fills the narrow
	 * frame, so the row is the subject rather than a corner of it.
	 */
	["navigation-user-profile--account-reconnect", 560, 360],
	["navigation-user-profile--account-checking", 560, 360],
	["navigation-user-profile--account-ready", 560, 360],
	/*
	 * The `useAuth` branch, menu open: the story holds the shutter until the
	 * menu's items are in the DOM, and this expectation is the same claim made
	 * against the frame (QA round 1, Q2 - the branch had no story at all).
	 */
	[
		"navigation-user-profile--account-reconnect-menu",
		560,
		360,
		{ expectPresent: '[role="menuitem"]' },
	],

	/*
	 * The verify-to-claim callout in Settings, and the absence it must show
	 * when the grant is claimed. `verify-pending` carries the amount the
	 * backend captured; the claimed frame is the one the capture is checked
	 * against for "nothing rendered".
	 */
	["settings-radient-account--verify-pending", 1280, 480],
	["settings-radient-account--verify-expired", 1280, 480],
	["settings-radient-account--verify-none", 1280, 480],
	["settings-radient-account--claimed", 1280, 400],

	/*
	 * The chat row for a Radient run refused for want of credits, one frame per
	 * account state the guidance can take (the story drives the real account read
	 * through a stubbed desktop transport). `non-radient-rate-limit` is the control
	 * that must look like it did before. The shutter holds until the guidance
	 * box (or, for the control, the row's own action) is in the DOM, because the
	 * box paints only after the account read settles.
	 */
	[
		"chat-radient-out-of-credits--unverified-pending",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=unverified]" },
	],
	[
		"chat-radient-out-of-credits--unverified-expired",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=unverified]" },
	],
	[
		"chat-radient-out-of-credits--unverified-none",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=unverified]" },
	],
	[
		"chat-radient-out-of-credits--verified-bonus-available",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=verified]" },
	],
	[
		"chat-radient-out-of-credits--verified-bonus-received",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=verified]" },
	],
	[
		"chat-radient-out-of-credits--verified-older-backend",
		1280,
		260,
		{ expectPresent: "[data-radient-credits-state=verified]" },
	],
	[
		"chat-radient-out-of-credits--account-unreadable",
		1280,
		300,
		{ expectPresent: "[data-radient-credits-state=unknown]" },
	],
	[
		"chat-radient-out-of-credits--non-radient-rate-limit",
		1280,
		160,
		{ expectPresent: 'a[href*="section=providers"]' },
	],

	/*
	 * THE COMPOSER'S SECRET-ASK STATES (ask `a-9e0c`). SIX rows: the queued state
	 * this change ships (a usable box, the sentence and its door), the send confirm
	 * the story's `play` drives into existence, the three states round 2 added (a put
	 * in flight, a refused put's sentence, and a value that names no field), and the
	 * blocking gate that deliberately still refuses. Registered so the sweep
	 * photographs them; this PR's own frames are a narrowed run of the same rig (see
	 * `countsMean.surfaces`).
	 */
	["chat-message-input--queued-secret-ask", 1280, 620],
	["chat-message-input--secret-ask-confirm", 1280, 620],
	["chat-message-input--secret-ask-sending", 1280, 620],
	["chat-message-input--secret-ask-refused", 1280, 620],
	["chat-message-input--secret-ask-multi", 1280, 620],
	["chat-message-input--blocking-secret-gate", 1280, 620],
	/*
	 * The jump-to-latest control's two label states. Registered so the sweep
	 * photographs them at the shipped window's chat width: the control is one
	 * disc above the composer, and its claim is which words it carries when
	 * output arrived under a scrolled-up reader.
	 */
	["chat-scroll-to-bottom--idle", 900, 620],
	["chat-scroll-to-bottom--new-activity", 900, 620],
	["chat-trace--conversation", 1280, 1409],
	["chat-trace--conversation-reasoning-open", 1280, 3327],
	["chat-trace--question-callout", 1280, 900],
	["chat-trace--trace-states", 1280, 900],
	["chat-trace--security-notice-states", 1280, 900],
	/*
	 * THE ACTION GROUP'S OWN STATES (`trace-fold.stories.tsx`), added with the
	 * condensed-header pass (operator report, 2026-09-26: a collapsed group must
	 * say what ran by kind AND name the call in flight). Five rows because the
	 * states are five: live, mid-run (counts moved, one failure), finished,
	 * restored-from-history (no stamps, so no clock), and hand-opened - the last
	 * one PRESSED through the fold's own trigger rather than pre-opened, because
	 * the claim is that the reader's press is the one thing that opens it. The
	 * transitions between the states are not photographable and are pinned by
	 * `scripts/trace-fold-behaviour.test.mjs` instead.
	 *
	 * The heights are TIGHT on purpose (130 for the header-only states, 210 for
	 * the opened one): the frame is mostly ground otherwise, and the harness's
	 * paint guard (`assertFramePaints`) refuses a frame whose pixels are 98.5%
	 * one colour - which is what a one-line header inside the 900 default is
	 * (measured: 99.63% on the first attempt at this very row).
	 */
	["chat-trace-fold--live", 1280, 130],
	/*
	 * The fall design round 1's D1 was found in, pinned as a state: a realistic
	 * long command in flight, where the name is the only element that truncates
	 * and the counts survive it. Its row is also D3(b)'s missing state.
	 */
	["chat-trace-fold--long-name", 1280, 130],
	["chat-trace-fold--mid-run", 1280, 130],
	["chat-trace-fold--finished", 1280, 130],
	["chat-trace-fold--restored", 1280, 130],
	/*
	 * The operator's report of 2026-09-27, as a state: four file reads and three
	 * agent-profile READS, which folded as `Explored 4 files, delegated 3 tasks`
	 * while every row above the header read `Delegated`. With the op tier the
	 * same seven actions fold by kind - `4 files · 3 agents` - under the noun of
	 * the calls themselves (`KIND_NOUNS`), and this header is the frame the
	 * design round judges that claim from.
	 */
	["chat-trace-fold--agent-ops", 1280, 130],
	/*
	 * THE OPERATOR'S NINE-TYPE LINE (2026-10-01 report: the fold summary spilled
	 * past the container). The run whose header read `6 searches · 1 task · 2
	 * browser actions · 1 ai_search · 1 get_tool_access · 1 query_data_sources ·
	 * 1 todo update · 1 wait · 1 workspace_get_gmail_thread_content` - nine
	 * unique action types. The cap (`foldCounts`) keeps the first five segments
	 * and folds the rest into `and N other actions`; `many-types-narrow` is the
	 * same header at the 640px window, where the capped line WRAPS rather than
	 * truncating or overflowing the column. The before half of the pair (the
	 * uncapped line, ellipsised by the same header) is
	 * `docs/evidence/chat-trace-fold-before/`, captured from this story on the
	 * pre-cap tree.
	 */
	["chat-trace-fold--many-types", 1280, 130],
	["chat-trace-fold--many-types", 640, 130, { dir: "many-types-narrow" }],
	/*
	 * THE ≤5-TYPE RUN THAT KEEPS THE LONG KIND (design round 1's D1 ask, shot in
	 * round 2's remediation as D3 - the same gap QA bounded as Q-r2-3).
	 *
	 * `many-types` above CAPS `workspace_get_gmail_thread_content` into its tail,
	 * so before this cell no committed frame painted that 36-character kind as a
	 * VISIBLE unit at any width - and it is the longest unit the count line can
	 * compose. This is it at 420, the narrowest cell in the set: five types, so
	 * the cap keeps every segment, with the long kind as the last of them. The
	 * units' guarantee - a nowrap unit holds together and the column holds the
	 * unit - is what the frame, and the geometry readout beside it, are for.
	 */
	["chat-trace-fold--many-types-kept", 420, 130],
	[
		"chat-trace-fold--expanded",
		1280,
		210,
		{ press: '[data-fold-ids] button[aria-expanded="false"]' },
	],
	/*
	 * THE RUN'S OWN PICTURES (`trace-fold.stories.tsx`), added for the operator's
	 * 2026-09-26 report: a group that condenses itself must not put the screenshot
	 * its run produced behind the disclosure. Five states, and the heights are the
	 * argument rather than a crop.
	 *
	 * `image-hidden` and `image-shown` are ONE height, so the pair differs in the
	 * picture and not in the frame: the first is the shipped render of an
	 * image-bearing run with the strip withheld (which is what `condensedMedia`
	 * absent MEANS), the second is the same run carrying it. `images-three` is the
	 * same height again - one picture and three cost the same row - which is the
	 * compactness claim this change makes and the one a reader of the diff should
	 * be able to see. The extra 87px over the header-only states is the strip: 79
	 * measured (a 76px picture in the frame's 78px box, plus the row's own line
	 * box) and 8 of the fold's own `mt-2` (RE-DERIVED FOR THE POLISH PASS: the
	 * tile went 98x66 -> 117x78, so the pre-change reading here was 67 and 4 -
	 * the 66px box this comment used to quote is the OLD tile). Both numbers are
	 * the rig's (`condensed-group-media-geometry.mjs`), not this comment's
	 * arithmetic.
	 *
	 * `image-live` is the other window a reader meets the strip in - the picture
	 * has landed and the run has not finished - and `image-expanded` is the price
	 * the old behaviour charged, at its own height because the picture is drawn at
	 * the transcript's 240px ceiling there instead of as a thumbnail.
	 */
	["chat-trace-fold--image-hidden", 1280, 200],
	["chat-trace-fold--image-shown", 1280, 200],
	["chat-trace-fold--images-three", 1280, 200],
	/*
	 * THE ROUND-1 REMEDIATION'S STATES (design review round 1, D1-D3), and each
	 * one answers a finding the first set could not:
	 *
	 * - `image-similar` is D1's deciding frame: two TEXT-BEARING plots, same size,
	 *   same palette, same layout, different data. At the tile their labels and
	 *   curves are gone, which is what makes this strip a PRESENCE cue rather than
	 *   a reader of the pictures - the claim the copy now makes.
	 * - `image-screenshot` is the same question with a real artifact: a live
	 *   capture of this app, downscaled to the fixture size. A text-heavy
	 *   screenshot at 96px wide is a smear, and the frame says so.
	 * - `image-tones` is D2's defect case in both palettes at once - each tile
	 *   holds a picture whose own canvas IS the page's ground, so the tile's extent
	 *   was the edge's alone, the case the `mediaSurface` fill role now answers
	 *   (this cell's committed frames predate the role; the before/after pair is
	 *   the `chat-media-slot-fill` set).
	 * - `image-unavailable` is the compact receipt, the one tile state whose SHAPE
	 *   is new (prose would blow the 78px strip - it was 66px before the tile
	 *   grew).
	 *
	 * `images-many` is now ONE row at 91px, because the cap answers it: the first
	 * cut let eight pictures wrap to 166px and 25-30 reach ~391px, past the price
	 * of the expanded group the strip replaces. The cap is 5 SLOTS - four tiles
	 * and the count - because the count is text rather than a fifth picture, and
	 * four tiles plus its own width fit the narrowest column this surface renders
	 * in (measured at a 640px window, 576px of column).
	 */
	["chat-trace-fold--images-many", 1280, 200],
	["chat-trace-fold--image-similar", 1280, 200],
	["chat-trace-fold--image-screenshot", 1280, 200],
	["chat-trace-fold--image-tones", 1280, 200],
	["chat-trace-fold--image-unavailable", 1280, 200],
	["chat-trace-fold--image-live", 1280, 200],
	/*
	 * THE POLISH PASS'S OWN STATES (operator, 2026-09-30). Two frames answer the
	 * question a still cannot: the tile is BORDERLESS AT REST and its edge returns
	 * only while the pointer is on it, with the picture zoomed inside the frame
	 * that clips it. `images-many-hover` is that state - its RESTING partner is
	 * the `images-many` frame beside it, byte-identical to the before-hover frame
	 * because the pre-change tile had no hover treatment at all (measured by the
	 * design round: with `:hover` matched, every computed property was byte-equal
	 * to rest). `images-many-hover-reduced-motion` is the same state with
	 * `prefers-reduced-motion: reduce` emulated, where the ZOOM IS ABSENT (it is
	 * `motion-safe:` only) and the EDGE IS STILL THERE - the cue that always reads
	 * is a state, not a movement.
	 */
	[
		"chat-trace-fold--images-many",
		1280,
		200,
		{
			hover: "[data-fold-media] li button",
			dir: "images-many-hover",
			hoverSettleMs: 400,
		},
	],
	[
		"chat-trace-fold--images-many",
		1280,
		200,
		{
			hover: "[data-fold-media] li button",
			dir: "images-many-hover-reduced-motion",
			hoverSettleMs: 400,
			reducedMotion: true,
		},
	],
	/*
	 * THE KEYBOARD ARM (design review round 1, D1 - the one MAJOR of that round).
	 *
	 * The tile's edge is a hover state AND a keyboard one, and the ring the app
	 * draws on the focused button is - with the resting edge gone - the ONLY
	 * control boundary a keyboard reader gets at rest. `tabTo` presses real Tab
	 * keys until the tile's own button holds focus (and FAILS the run if it never
	 * does), so these frames show the D4 fix as pixels: the 2px accent ring
	 * following the frame's 6px radius rather than boxing it square.
	 */
	[
		"chat-trace-fold--images-many",
		1280,
		200,
		{ tabTo: "[data-fold-media] li button", dir: "images-many-focus" },
	],
	[
		"chat-trace-fold--image-expanded",
		1280,
		420,
		{ press: '[data-fold-ids] button[aria-expanded="false"]' },
	],

	/*
	 * THE COLLAPSED TURN'S OWN STATES (`turn-collapse.stories.tsx`): a completed
	 * turn's pre-answer rows rendered as one bar, in the shapes the §5 case
	 * matrix names. Eight rows because the states are eight: the finished turn
	 * (collapsed), the same turn after the reader's own press (`Expanded` - the
	 * press is the HARNESS's, because the claim is that the bar's own control is
	 * what opens it), a steered run (the second question folds inside rather
	 * than starting a turn), an interrupted turn (the bar states no outcome in
	 * v1 - the sibling session owns that wording), a genuinely failed call (no
	 * tally on the bar; the red rows are one press away, and `failed-expanded`
	 * photographs the reveal), the count clause at its long form,
	 * the same turn read from history (durable rows, no live frames - reload's
	 * state, and the span must still read the same), and the live control
	 * (nothing condenses while a turn runs).
	 *
	 * TWO THEMES, NOT TWELVE, because the claim is a ROW - its ink roles, its
	 * alignment, its clauses - and the two `localOperator` palettes are where
	 * the danger ink and the muted summary are judged; the before half
	 * (`../chat-turn-collapse-before/`) is the same eight stories on the
	 * pre-change tree, so the pair differs by the collapse and nothing else.
	 */
	["chat-turn-collapse--collapsed", 1280, 900],
	/*
	 * THE HOVER CELL (design spec for the below-rule, 2026-09-28): the bar's own
	 * hover ground painting above an unaltered hairline — the D4 state a still of
	 * the resting bar cannot show.
	 */
	/*
	 * THE FLEET ASK SCOPE (the ask drawer's second context, design §4.4). Note
	 * what is NOT here: the story that draws both drawers at once is a FIGURE, not
	 * a screen - one slot holds one pane (`claimRightSlot`) - so no frame is taken
	 * from it. A frame of a state the product cannot reach is what agent review
	 * round 1's F3 objected to, and the set refuses it rather than captioning it.
	 */
	["chat-asks-fleet-scope--fleet-scope-open", 1280, 720],
	["chat-asks-fleet-scope--untitled-pair-in-one-repo", 1280, 720],
	[
		"chat-turn-collapse--collapsed",
		1280,
		900,
		{ hover: "[data-turn-summary] button", dir: "collapsed-hover" },
	],
	[
		"chat-turn-collapse--expanded",
		1280,
		900,
		{ press: '[data-turn-summary] button[aria-expanded="false"]' },
	],
	["chat-turn-collapse--steering", 1280, 900],
	["chat-turn-collapse--interrupted", 1280, 900],
	["chat-turn-collapse--failed", 1280, 900],
	/*
	 * DESIGN ROUND 1, D1: the failure BEHIND the press — the bar without a
	 * tally, and the red row one expansion away, on a frame.
	 */
	[
		"chat-turn-collapse--failed",
		1280,
		900,
		{
			press: '[data-turn-summary] button[aria-expanded="false"]',
			dir: "failed-expanded",
		},
	],
	["chat-turn-collapse--long-run", 1280, 900],
	["chat-turn-collapse--restored", 1280, 900],
	["chat-turn-collapse--running", 1280, 900],
	/*
	 * THE QUIET TURN'S OWN STATES (quiet-turn design §5, UI slice S2): a settled
	 * `no_reply` closes the turn - the bar carries the summary, the completed
	 * mark and no caption/stamp/foot, and the row itself never paints - and a
	 * run of delivery receipts folds as ONE group line. `quiet-close` is the R1
	 * pin's literal shape (`[peer][tool][no_reply]`, head-cut); `collapsed` and
	 * `open-tail` are the invocation-separation PAIR (the settled group at
	 * twelve receipts stays put under its stable key while the thirteenth live
	 * receipt renders its own active bar below it, folding back in once settled
	 * quietly); `expanded` is the press (the bar's own control, like `failed`'s
	 * second row); `head-cut` states the minimum count and no span; `mixed`
	 * states `Messages` over peer + wake receipts.
	 */
	["chat-turn-collapse--quiet-close", 1280, 900],
	["chat-turn-collapse--quiet-group-collapsed", 1280, 900],
	["chat-turn-collapse--quiet-group-open-tail", 1280, 900],
	[
		"chat-turn-collapse--quiet-group-expanded",
		1280,
		900,
		{ press: '[data-turn-summary] button[aria-expanded="false"]' },
	],
	["chat-turn-collapse--quiet-group-head-cut", 1280, 900],
	["chat-turn-collapse--quiet-group-mixed", 1280, 900],
	/*
	 * THE ROUND-1 CELLS (review round 1): `narration` answers design D4a (the
	 * span-only sentence, §5 case 3), `pinned` answers design D4b / §11-R4 (a
	 * pinned statement inside the span, on a frame), and `parked` answers
	 * design D3 (a turn on the reader's gate must not condense - the same
	 * moment the live rig's parked capture carries with its question card).
	 */
	["chat-turn-collapse--narration", 1280, 900],
	["chat-turn-collapse--pinned", 1280, 900],
	/*
	 * THE OPERATOR'S OWN STATE (2026-09-29): "the condensed row ('Context
	 * compacted') hugs the summary row's rule too closely ... the chevron ('>')
	 * doesn't reach the right end of the rule". `pinned` photographs a completion
	 * marker; this cell is the pin list's first member - the memory statement -
	 * kept below the bar while the work collapses, which is the row the report
	 * and the fix's before/after pair are about.
	 */
	["chat-turn-collapse--pinned-compaction", 1280, 900],
	/*
	 * THE INCIDENT ROW'S PAIR (operator report, 2026-09-29, second round): the
	 * turn that died after its compaction - the incident hugging the memory
	 * statement by the ledger's 2px is the state the walk's re-tier now covers,
	 * and the cell is the before/after pair's second subject on top of the
	 * rule's own two spacing sides.
	 */
	["chat-turn-collapse--pinned-incident", 1280, 900],
	/*
	 * ISSUE #5'S PAIR (operator feedback, 2026-09-29): peer and wake receipts
	 * collapse with the work. The second row presses the same story open so the
	 * design round can judge the reveal.
	 */
	["chat-turn-collapse--receipts", 1280, 900],
	[
		"chat-turn-collapse--receipts",
		1280,
		900,
		{
			press: '[data-turn-summary] button[aria-expanded="false"]',
			dir: "receipts-expanded",
		},
	],
	/*
	 * THE PICTURES UNDER THE BAR (operator report, 2026-09-29): a condensed
	 * span that produced pictures keeps them visible. `images` is the after
	 * cell (three pictures - one landscape, one portrait, one plot - in one
	 * capped row of tiles), its `press` row is the expanded state whose price
	 * the strip replaces, and `images-many` is the overflow count's own frame
	 * (eight pictures, four tiles and the `+4` count control, whose accessible
	 * name and title read `4 more images`).
	 * `images-many-expanded` is that control's press (U8): the bar opens onto
	 * its sole image-bearing group, whose strip shows the WHOLE set - one
	 * press reaches the pictures the count stood for. The before half is the
	 * first cell's capture on the base tree, declared in
	 * `docs/evidence/chat-turn-collapse-images-before/` - the same story cell
	 * on the pre-change components, where the bar carries metadata only.
	 */
	["chat-turn-collapse--images", 1280, 900],
	[
		"chat-turn-collapse--images",
		1280,
		900,
		{
			press: '[data-turn-summary] button[aria-expanded="false"]',
			dir: "images-expanded",
		},
	],
	["chat-turn-collapse--images-many", 1280, 900],
	/*
	 * The bar's three proof states for the same pass: the hover (the tile's edge
	 * and zoom, which a resting still cannot show), the same under
	 * `prefers-reduced-motion: reduce` (edge only - the pin the design round can
	 * check against a frame rather than against code), and the NARROW column, where
	 * the one-row invariant is the claim: at a 640px window the strip is 556px and
	 * four 117px tiles plus their gutters and the `+N` are 533.6px, 22.4px inside
	 * it (measured by `condensed-group-media-geometry.mjs`).
	 */
	[
		"chat-turn-collapse--images",
		1280,
		900,
		{
			hover: "[data-fold-media] li button",
			dir: "images-hover",
			hoverSettleMs: 400,
		},
	],
	[
		"chat-turn-collapse--images",
		1280,
		900,
		{
			hover: "[data-fold-media] li button",
			dir: "images-hover-reduced-motion",
			hoverSettleMs: 400,
			reducedMotion: true,
		},
	],
	["chat-turn-collapse--images", 640, 900, { dir: "images-narrow" }],
	/*
	 * The COUNT at the narrowest column, which is the row the whole size decision
	 * rests on: four 117px tiles, their four 8px gutters and the `+4` control are
	 * 533.6px of the 556px the strip has at a 640px window (slack 22.4px, and
	 * 541.4px worst case at `+99`) - measured by
	 * `condensed-group-media-geometry.mjs`, and framed here so the wrap claim can
	 * be seen rather than only computed.
	 */
	["chat-turn-collapse--images-many", 640, 900, { dir: "images-many-narrow" }],
	/* The bar's own keyboard arm, and the uncapped grid's - both callers of the
	   same tile, so the ring is checked where the strip is flush and where it is
	   a four-column grid rather than on the group fold alone. */
	[
		"chat-turn-collapse--images",
		1280,
		900,
		{ tabTo: "[data-fold-media] li button", dir: "images-focus" },
	],
	[
		"chat-turn-collapse--images-many",
		1280,
		900,
		{
			press: '[data-turn-summary] button[aria-expanded="false"]',
			tabTo: "[data-fold-media] li button",
			dir: "images-many-expanded-focus",
		},
	],
	[
		"chat-turn-collapse--images-many",
		1280,
		900,
		{
			press: '[data-turn-summary] button[aria-expanded="false"]',
			dir: "images-many-expanded",
		},
	],
	["chat-turn-collapse--parked", 1280, 900],
	/*
	 * THE COMPLETION-VISIBILITY CELL (`CompletionsBothVisible`): the operator's
	 * shape `U T88 A1(stop) W T3 A2(stop) K` - a fulsome completion, a wake, a
	 * short reply - with both completions visible and the work between them
	 * condensed. The before half is the same cell captured from the base tree
	 * (the story file copied into a base worktree), where the fulsome close is
	 * inside the bar.
	 */
	["chat-turn-collapse--completions-both-visible", 1280, 900],

	/*
	 * THE FRESH CONVERSATION'S OWN CELL (agent review round 1's frame
	 * prerequisite): the harness's `session_mcp_unavailable` statement above the
	 * reader's FIRST message and a short answer - the shape the run-closure
	 * predicate change is about, and the one the operator's report came from ("my
	 * initial message ended up condensed"). Before the change these rows are ONE
	 * bar labelled `Steered` hiding the reader's own sentence; after it the
	 * statement stands alone and the reader's turn keeps its own bar. NO FRAME IS
	 * OWED BY THIS ENTRY YET: the sweep is deferred (§ the PR's evidence note -
	 * the disk floor aborted the capture at 4.4 GiB free against 8 GiB), and this
	 * registration is what lets the frame exist the moment it runs.
	 */
	["chat-turn-collapse--fresh-conversation", 1280, 900],

	/*
	 * THE JITTER'S OWN PAIR (`WakeMidCycle`, `PeerMidCycle`), added with PR-4's
	 * liveness change: the operator's `U T88 A1(stop)` prefix, a trigger that
	 * RE-OPENS the run (`wake_prompt` in one cell, `peer_message` in the other,
	 * because the report names both and the reproduction was the peer one), and the
	 * cycle it starts - two calls settled and the third still out, so the pane is
	 * live when the shutter opens. That liveness is the whole point of the pair:
	 * with nothing in flight both trees condense, so the row this file already had
	 * (`chat-turn-collapse--completions-both-visible`, the same shape settled)
	 * cannot show this defect at all. Before the change the settled 88-call
	 * sequence un-condensed the moment the trigger lands - and RENDERED, that base
	 * frame draws no turn-collapse bar at all: the 88 calls come back as ONE
	 * COLLAPSED TRACE FOLD (`Explored 29 files, ran 59 commands`, 29 + 59 = 88 -
	 * the same 88 rows the bar counts as `88 actions`, two idioms for one set of
	 * work), the row above `A1` swaps element, vocabulary and chevron side, and
	 * `A1` with everything below it sits 13.00 px higher. That fold plus the reflow
	 * (and the cycle arriving as one live trace row) is the motion the operator
	 * reported, not an unbarred wall of 88 rows; after the change the bar stays
	 * and only the cycle being written is drawn in place. The before half is this
	 * same story file copied into a base worktree (§10's method), measured rather
	 * than assumed: driven through the shipped plan the base tree answers
	 * `collapses: false` for both cells - the MODEL reading, which is the claim
	 * that is true of the plan rather than of the pixels the base frame paints -
	 * where this tree answers one bar hiding the 88 calls.
	 *
	 * FRAMES FOR BOTH ROWS ARE COMMITTED WITH THIS CHANGE: the after half under
	 * `../chat-turn-collapse/{wake,peer}-mid-cycle/` (swept, two themes each) and
	 * the before half under the declared `../chat-turn-collapse-before/` set, so
	 * the pair a reviewer reads is in the tree rather than in a session's scratch.
	 * No rig is run here: the pixels are the design round's own capture (2026-10-01,
	 * `--themes=localOperatorLight,localOperatorDark`, after from this tree, before
	 * from a base worktree at `af6fffa899` with this same story file and script
	 * copied in - §10's method, so the halves differ only by the three shipped
	 * modules under review).
	 */
	["chat-turn-collapse--wake-mid-cycle", 1280, 900],
	["chat-turn-collapse--peer-mid-cycle", 1280, 900],

	/*
	 * THE SAME CELLS IN `by-response` (issue #756's second display mode), and the
	 * reason they are ENTRIES rather than new stories.
	 *
	 * `chat-turn-collapse.stories.tsx` reads no display-mode preference - its
	 * `Frame` passes a fixture transcript and nothing else - but `Frame` mounts the
	 * REAL `CanonicalTranscript`, which reads `useUiPreferencesStore` for the mode
	 * (`canonical-transcript.tsx`, `parseTranscriptDisplayMode`). The store is
	 * zustand's `persist` over `localStorage`, and this rig already seeds that key
	 * before any app script runs (the `themeName` seed above, which exists for the
	 * same reason). So a cell's mode is an ENTRY OPTION - `prefs` - and the four
	 * states below are the same fixtures photographed in the other mode, which is
	 * exactly what makes them a PAIR rather than two pictures: the fixture bytes,
	 * the viewport and the pane are identical, and the only variable is the one the
	 * feature adds.
	 *
	 * WHAT EACH PAIR IS FOR. `completions-both-visible` is the settled two-answer
	 * turn (a fulsome close, a wake, a short reply) and it is ALSO the pair that
	 * taught the mode's evidence what it could not show (design review round 1,
	 * D1): both of its closes are RESPONSE closes, and V1 keeps every response
	 * close visible in BOTH modes, so its two frames are byte-identical and must
	 * be - this cell states that the widening left V1 alone rather than that the
	 * mode does nothing. `narration` is the narration-only span, which is the case
	 * the Settings copy makes a claim about ("by turn folds it behind the turn's
	 * bars, by response keeps it on screen"). The mid-cycle pair is the operator's
	 * own reported state - a turn that answered, was woken, and is running its next
	 * cycle - which is where a mode that widened the visible set could plausibly
	 * disturb the live split the jitter fix protects. The cell whose pair CANNOT
	 * match is `substance-then-addendum` below, because it is the one fixture whose
	 * text-bearing row is not a close.
	 *
	 * THE `by-turn` HALF IS ALREADY COMMITTED: the entries above, with no `prefs`,
	 * ARE that half, and `partitionRun`'s by-turn path is pinned by
	 * `scripts/turn-segments.test.mjs` ("by-turn is the shipped partition apart
	 * from the declared V5 exception, whether the field is named or absent"). So
	 * the pair is one run,
	 * not two trees, and nothing here re-takes a committed frame.
	 */
	[
		"chat-turn-collapse--completions-both-visible",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "completions-both-visible-response",
		},
	],
	[
		"chat-turn-collapse--narration",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "narration-response",
		},
	],
	[
		"chat-turn-collapse--wake-mid-cycle",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "wake-mid-cycle-response",
		},
	],
	[
		"chat-turn-collapse--peer-mid-cycle",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "peer-mid-cycle-response",
		},
	],
	/*
	 * THE REPORTER'S OWN SHAPE, as close as a shipped fixture gets: the fulsome
	 * answer and the work after it, in BOTH modes, side by side with
	 * `completions-both-visible` above. `long-run` is the twelve-call turn whose
	 * answer arrives last - the `by-turn` reading of "a turn whose substance sat in
	 * a non-final answer presented only the final fragment" - so the pair is what a
	 * reviewer compares when judging whether the second mode actually answers the
	 * issue rather than only widening the pane.
	 */
	[
		"chat-turn-collapse--long-run",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "long-run-response",
		},
	],
	/*
	 * THE ONE PAIR THAT MUST DIFFER, and the answer to design review round 1's D1.
	 *
	 * Every pair above is legitimately identical on its settled cells - V1 keeps
	 * every response close, so widening the visible set adds nothing there - and
	 * that is what made the design round unable to see the feature work: a reader
	 * who switches to `By response` and watches nothing move reads the control as
	 * broken. The mode IS observable, on exactly one shape: a settled,
	 * text-bearing assistant row that is neither a close nor `stop`-declared.
	 * `chat-turn-collapse--substance-then-addendum` is that shape built as the
	 * issue's own report (substance prose mid-work, the addendum as the last
	 * message), so this pair is the round's evidence that the second mode changes
	 * the screen rather than only the store.
	 *
	 * THE TWO `by-turn` CELLS ABOVE ARE NOT RE-TAKEN BY THIS ENTRY, and the pair's
	 * halves are still one run: the first entry is the story with no `prefs` - the
	 * shipped mode - and the second is the same story in the other mode.
	 */
	["chat-turn-collapse--substance-then-addendum", 1280, 900],
	[
		"chat-turn-collapse--substance-then-addendum",
		1280,
		900,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			dir: "substance-then-addendum-response",
		},
	],
	/*
	 * THE LIVE RECEIPT EPISODE FOLD'S OWN SEQUENCE (this change): one story's
	 * four stages, driven through the story's own buttons - `before` (a single
	 * received row while the turn waits: a lone opening receipt PAINTS, because
	 * the bar would replace the reader's only content), `during` (the exchange's
	 * receipts arriving while the turn thinks condense into ONE bar), `idle`
	 * (settled: the same bar stands, no second one, the sentence once),
	 * `expanded` (the reader's press through the bar's own control, which the
	 * story exercises itself). `quiet-exchange-before`/`-during`/`-idle`/
	 * `-expanded` are the STATE directories rather than the story leaf, so one
	 * story writes four cells; the before half, shot on the pre-change tree,
	 * lives in `../chat-turn-collapse-before/` and mirrors these names.
	 * `lone-actionable-peer-negative` is the counterexample the rule must not
	 * overreach: a run that OPENS with a single actionable receipt - no settled
	 * answer precedes it - keeps painting loose, and no bar may replace it.
	 */
	[
		"chat-turn-collapse--quiet-exchange-stages",
		1280,
		900,
		{ dir: "quiet-exchange-before" },
	],
	[
		"chat-turn-collapse--quiet-exchange-stages",
		1280,
		900,
		{
			dir: "quiet-exchange-during",
			press: '[aria-label="Quiet exchange stages"] button:nth-of-type(2)',
			pressSettleMs: 400,
		},
	],
	[
		"chat-turn-collapse--quiet-exchange-stages",
		1280,
		900,
		{
			dir: "quiet-exchange-idle",
			press: '[aria-label="Quiet exchange stages"] button:nth-of-type(3)',
			pressSettleMs: 400,
		},
	],
	[
		"chat-turn-collapse--quiet-exchange-stages",
		1280,
		900,
		{
			dir: "quiet-exchange-expanded",
			press: '[aria-label="Quiet exchange stages"] button:nth-of-type(4)',
			pressSettleMs: 600,
		},
	],
	["chat-turn-collapse--lone-actionable-peer-negative", 1280, 900],
	/*
	 * A turn joined MID-STREAM, which is the one transcript surface whose evidence
	 * is a SENTENCE rather than a row: the reducer marks a row whose text is real
	 * but not whole, and the mark is the whole change on screen. `before-join` is
	 * the pre-fix fold spelled out in the story (one chunk painted as the answer),
	 * so the pair is a difference in what the row says rather than two descriptions
	 * of it; `after-join-settled` is the same turn once `message_end` states the
	 * whole text, which is what clears the mark. 900 is the harness default and
	 * the story pins its own pane height (685, the transcript's measured
	 * `clientHeight`), so the pane is what a reader has rather than a capture.
	 */
	["chat-mid-turn-join--before-join", 1280, 900],
	["chat-mid-turn-join--after-join", 1280, 900],
	["chat-mid-turn-join--after-join-settled", 1280, 900],
	/*
	 * The three surfaces the round-1 review rounds asked for by name, added beside
	 * the pair above rather than replacing it:
	 *  - `after-join-unrelated` is D1's "one frame whose row above is an unrelated
	 *    complete answer", the fixture in which a caption that attaches upward is
	 *    visibly a claim about somebody else's paragraph (the original fixture's row
	 *    above is the same sentence's first half, which reads correctly either way).
	 *  - `after-seed-withheld` and `after-gap` are D2's two states that had no frame
	 *    at all: a row that kept its text across a reconnect and had a delta withheld,
	 *    and a row a receipt gap marked uncertain. Both hold their OWN earlier text on
	 *    screen, which is exactly what the old single sentence denied.
	 */
	["chat-mid-turn-join--after-join-unrelated", 1280, 900],
	["chat-mid-turn-join--after-seed-withheld", 1280, 900],
	["chat-mid-turn-join--after-gap", 1280, 900],

	/* Session incidents on their own rows — the operator's report that an error
	  row read only `session incident` with the message behind a chevron. The
	  rows are the PRODUCTION reducer's, over fourteen real persisted payloads
	  (one per category the classifier emits, plus the three harness statements
	  and a relayed `hub_message` as the bulky control), so the frame shows what
	  the row is GIVEN rather than what a hand-written record can be made to
	  say. Sized to the rows it holds (700), for the reason `working-labels`
	  is: at 900 tall it is mostly ground, which crosses `check-evidence`'s
	  uniformity ceiling. */
	["chat-canonical-notices--session-incidents", 1280, 800],
	/* The same rows in the narrow column, which is where the wrapped row's mark
	   was measured wrong (design round 1, D1): at 560 the 17 rows wrap hardest
	   and the danger markers must still form a column. Sized to its content. */
	["chat-canonical-notices--session-incidents-narrow", 560, 1220],
	/* The notice register's own length cases, which the `notice` branch's fix
	   (design round 1, D5) is judged on: a short notice, the QA Q6 boundary
	   either side of the threshold, and a bulky one. */
	["chat-canonical-notices--notice-lengths", 1280, 340],
	/*
	 * The provider-account failures that now earn an ACTION, at a readable
	 * height: Radient out of credits (the providers surface, Radient selected),
	 * a refused Radient credential ("Sign in to Radient"), and an anthropic quota
	 * row as the non-Radient control whose action names the surface without
	 * assuming an account. Texts generated by the runtime's own formatter.
	 */
	[
		"chat-canonical-notices--provider-account-actions",
		1280,
		380,
		/*
		 * The Radient billing row's action now lands on the account section, and
		 * this is the claim the shutter makes: the row really carries that link
		 * (UX round 1, U3). The auth row's provider deep link is asserted by
		 * `scripts/canonical-notice.test.mjs`; this frame's expectation covers the
		 * target that moved.
		 */
		{ expectPresent: 'a[href*="section=radient"]' },
	],
	/*
	 * The transcript's own Quote control, which is raised by a HIGHLIGHT of a turn
	 * rather than by the pointer over it (the operator's report: the button "should
	 * only show up when highlighting a section, not just on hover", and it should
	 * sit "above the highlighted frame and not at the edge of the whole message
	 * block"). The states below are the ones the change is judged on, and every
	 * one of them needs a GESTURE - the control is absent from the DOM until a
	 * highlight exists - which is what the rig's `select` option is for: a real
	 * drag, a real click elsewhere, a real Shift+ArrowLeft walk followed by real
	 * Tab presses.
	 *
	 * `hover-no-highlight` is the FIRST of the asks and the only one that is an
	 * absence: the pointer is on the same row the resting frame shows, and nothing
	 * is raised. Its before half (`../chat-canonical-quote-before/`) is the same
	 * entry on a tree whose control is hover-revealed, so the pair is a difference
	 * in what the pointer does rather than two descriptions of it.
	 *
	 * `highlight-mid-turn`, `highlight-across-turns` (one control, anchored at the
	 * turn the highlight BEGINS in), `highlight-then-press` (the press stages the
	 * highlight and answers it: the composer's chip is in the frame, the highlight
	 * and the control are gone) and `highlight-dismissed` (the same highlight after
	 * a click into the composer) are the second and third asks.
	 * `keyboard-highlight-focused` is the pointer-free path: the highlight is a
	 * caret and a Shift+click extended by N Shift+ArrowLeft presses, and the Tab
	 * walk that follows lands on the control, which is what a keyboard reader has
	 * to be able to do. Every one of those is captured in the twelve themes,
	 * because the control floats over prose in all of them.
	 *
	 * `selection-at-pane-top` is the FLIP, on the tall fixture and at the pane's
	 * own scroll position: the highlight's first line is at the pane's top edge,
	 * where there is no room above it, so the control goes below the highlight
	 * instead of hanging over the pane. It is a second story because it needs a
	 * transcript taller than its pane, and it is sized to that pane rather than to
	 * the 900 default for the reason `notice-lengths` is.
	 *
	 * `selection-at-pane-top-across-turns` is the same flip with the highlight
	 * LEAVING its turn, which is the configuration the round-1 defect lived in (code
	 * review M1, UX U9, QA Q27: the control walked 40px down the pane per re-measuring
	 * event, and in one trace painted over the selection it was quoting). The flip's
	 * anchor is the highlight's own last line, so the state that proves it is a
	 * highlight whose last line is NOT in the turn that owns the control - and no
	 * frame in the set showed one until here.
	 *
	 * `highlight-hover` is the control under the pointer, which is design round 1's
	 * D3: the `accent-wash`/`accent` pair is a colour step that no resting frame can
	 * show, and neither is the tooltip. The pointer goes ON the control after the
	 * gesture - see `select.hover` - and the frame carries both.
	 *
	 * EVERY ENTRY THAT CAN IS PINNED TO THE STRING IT SELECTS (`expectText`), which
	 * is design round 1's D4: `fromChar`/`toChar` are offsets into the RENDERED text
	 * node while a reader counts the markdown source, so the mid-turn entry's band
	 * begins one character into `tenant_id` rather than at its 't'. The product is
	 * right - the composer's chip carries exactly what was selected - and the entry
	 * now says which string that is instead of leaving the frame to be misread. The
	 * offsets are deliberately left where they are: moving one would re-render every
	 * after frame in the set and invalidate the before/after pairs' pixel table for a
	 * nit. An entry with a gesture that changes the selection afterwards
	 * (`extendArrows`) pins nothing, because the string it ends on is not the one its
	 * endpoints describe.
	 */
	["chat-canonical-quote--sent-turn-quote", 1024, 640],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{ hover: '[data-record-id="a1"]', dir: "hover-no-highlight" },
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="a1"] p',
				fromChar: 20,
				toChar: 72,
				expectText: "enant_id was null, and the new column is not null.",
			},
			dir: "highlight-mid-turn",
		},
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="a1"] p',
				fromChar: 20,
				toChar: 72,
				expectText: "enant_id was null, and the new column is not null.",
				hover: "[data-lo-quote-toolkit]",
				hoverSettleMs: 1500,
				tooltip: true,
			},
			dir: "highlight-hover",
		},
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="u1"] p:last-of-type',
				fromChar: 4,
				to: '[data-record-id="a1"] p',
				toChar: 40,
				expectText:
					"did it fail there?\n\nBecause that row's tenant_id was null, a",
			},
			dir: "highlight-across-turns",
		},
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="a1"] p',
				fromChar: 20,
				toChar: 72,
				expectText: "enant_id was null, and the new column is not null.",
				dismiss: "textarea",
			},
			dir: "highlight-dismissed",
		},
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="a1"] p',
				fromChar: 20,
				toChar: 72,
				expectText: "enant_id was null, and the new column is not null.",
				press: true,
			},
			dir: "highlight-then-press",
		},
	],
	[
		"chat-canonical-quote--sent-turn-quote",
		1024,
		640,
		{
			select: {
				from: '[data-record-id="a1"] p',
				fromChar: 40,
				toChar: 92,
				keyboard: true,
				extendArrows: 8,
			},
			tabTo: "[data-lo-quote-toolkit] button",
			dir: "keyboard-highlight-focused",
		},
	],
	["chat-canonical-quote--scrolled-to-oldest-turn", 1024, 540],
	[
		"chat-canonical-quote--scrolled-to-oldest-turn",
		1024,
		540,
		{
			select: {
				from: '[data-record-id="u1"] p:last-of-type',
				fromChar: 0,
				toChar: 40,
				expectText: "The migration failed on the second row. ",
				scrollAfter: '[data-record-id="u1"] p:last-of-type',
			},
			dir: "selection-at-pane-top",
		},
	],
	[
		"chat-canonical-quote--scrolled-to-oldest-turn",
		1024,
		540,
		{
			select: {
				from: '[data-record-id="u1"] p:last-of-type',
				fromChar: 0,
				to: '[data-record-id="a1"] p',
				toChar: 40,
				expectText:
					"The migration failed on the second row. Why?\n\nBecause that row's tenant_id was null, a",
				scrollAfter: '[data-record-id="u1"] p:last-of-type',
			},
			dir: "selection-at-pane-top-across-turns",
		},
	],
	/*
	 * The user card's own width, which is the measure since 2026-09-16.
	 *
	 * The operator's report was a card holding a wide attachment with its text
	 * centred inside it, and the three stories here are the three routes to a card
	 * wider than its prose: a reply quote, an attachment, and — the majority
	 * shape, and the one the round that fixed this did not photograph — a long
	 * turn with neither. What each frame has to show is one thing: the prose's
	 * left edge and the card's inner left edge are the SAME line, at every
	 * paragraph and at the attachment.
	 *
	 * 1024x620 is the PANE these are judged at, which is where the measure sits at
	 * its 900px cap and the card at 675px; the story file's header carries the DOM
	 * read behind both numbers. The before half is a declared supplementary set
	 * (`../chat-canonical-user-card-measure-before/`) — the same three stories on
	 * the same rig, with the three rendering files at the branch's base in the
	 * working tree and nothing else moved, so the pair differs in the measure
	 * alone. Both halves were re-shot at the rebased head on 2026-09-17, so the
	 * base named there is the rebase's own fork point (`562bc5837`), not the
	 * pre-rebase `962f43350`.
	 */
	["chat-canonical-user-card-measure--reported-shape", 1024, 620],
	["chat-canonical-user-card-measure--wide-attachment", 1024, 620],
	["chat-canonical-user-card-measure--long-text-only", 1024, 620],
	/*
	 * THE USER MESSAGE BLOCK'S OWN SURFACE (operator report, 2026-09-26). The
	 * block's fill IS its boundary (D10), and this row is the AFTER half of the
	 * pair its step is judged on; the BEFORE half is the declared supplementary
	 * set `../chat-canonical-message-surface-before/` - the same story on the
	 * pre-change tree, its title suffixed `before` for the run so the ids land
	 * in their own surface directory. Four themes only, chosen from the audit's
	 * extremes rather than taste (the story's own docblock carries the picks):
	 * the two worst steps in the fleet, one light theme the change moves at the
	 * margin, and the widest step of all, which the change does NOT move.
	 */
	["chat-canonical-message-surface--user-turn", 1024, 560],
	/*
	 * THE MEDIA TILE'S OWN SURFACE (the borderless tile's fill role). The tile is
	 * BORDERLESS AT REST, so its extent is its fill, and the shared `sunken` well
	 * measured as low as 2.00 ΔE00 off the canvas (iceberg, `neonNoir`) - this row
	 * is the AFTER half of the pair its fill is judged on; the BEFORE half is the
	 * declared supplementary set `../chat-media-slot-fill-before/` - the same
	 * story on the pre-change tree, its title suffixed `before` for the run so the
	 * ids land in their own surface directory. Five themes only, chosen from the
	 * audit's extremes rather than taste (the story's own docblock carries the
	 * picks): the two worst steps in the fleet, the brand pair the loss was
	 * measured on, and one palette that already clears the floor, so the pair
	 * shows both that the fill moves what fails it and that it leaves what already
	 * clears it alone.
	 */
	["chat-media-slot-fill--rest", 1280, 200],
	/*
	 * ROUND 1'S REMEDIATION STATES, both capture-only additions (design round 1
	 * D1/D2, the reviewer's NIT-2). `letterbox-hover` is the RETURNING EDGE on
	 * the letterboxed portrait - the rig moves the real pointer onto the third
	 * tile of the resting story, and the palette is `catppuccinLatte` on purpose:
	 * it is where `border-control` against the new fill is weakest (2.78:1), so
	 * the frame is the stress case rather than a comfortable one (the edge's own
	 * 3:1 is the ground's pairing - see the role's doc). `mixed-row` is the
	 * failed tile's receipt (edge + `sunken`) BETWEEN two working tiles, in the
	 * two palettes the design round named, so the fill step the receipt's edge
	 * masks is on the record as a frame.
	 *
	 * The set's states now carry different palette lists (rest: five;
	 * `letterbox-hover`: `catppuccinLatte`; `mixed-row`: `catppuccinLatte` +
	 * `localOperatorDark`), which is why the set is NOT in `SET_BUDGETS` - the
	 * table's one-list-per-set shape cannot express it (the class its header
	 * names) - and the set README documents each state's own command.
	 */
	[
		"chat-media-slot-fill--rest",
		1280,
		200,
		{
			hover: "[data-fold-media] li:nth-child(3) button",
			dir: "letterbox-hover",
			hoverSettleMs: 400,
		},
	],
	[
		"chat-media-slot-fill--mixed-row",
		1280,
		200,
		{
			expectPresent: '[role="img"][aria-label*="stored copy is not available"]',
		},
	],
	/*
	 * THE MARKDOWN TABLE'S COLUMN WIDTHS (operator report, 2026-09-30): a table
	 * the agent wrote into an answer rendered with its short columns squeezed
	 * to a few pixels - the reported cells `#684 (1a)` and `MERGED f11952f1d2`
	 * wrapped mid-token - while the long prose column beside them took the
	 * width. Seven fixture shapes from `markdown-tables.stories.tsx`: the reported
	 * table over real pull requests, a 400+ character cell, unbreakable tokens
	 * (a full 40-character sha, a deep link, a long path), seven mixed columns,
	 * and a two-row control - plus the fix's two edge states, `three-shas` (three
	 * sha columns whose min-contents sum past the measure; the wrapper must
	 * scroll) and `giant-token` (a 263-character digest; the 64ch cell cap wraps
	 * it instead), with round 1's three remediation states beside them (named
	 * below). Five of the shapes are also captured at 920 wide - the narrow
	 * rung the agent-hub frames use - so the set carries them at a comfort window
	 * and at a narrow one; both widths resolve the same 810px chat measure, so the
	 * pair differs in margins rather than in the table's own box (MEASUREMENTS.md
	 * in the before half carries the reading).
	 *
	 * THE BEFORE HALF IS NOT A ROW HERE. It is the declared supplementary set
	 * `../chat-markdown-tables-before/`: captured FIRST from this same tree,
	 * with the fix not yet written and the story's title temporarily suffixed
	 * `before` for that run, so the ids land in their own surface directory -
	 * then the title and the temporary rows were restored. These rows are the
	 * AFTER half the fix's own capture writes `docs/evidence/
	 * chat-markdown-tables/` with, and the asymmetry runs one way by design: the
	 * two edge states are AFTER-only because the before half is the reproduction
	 * of the report the fix answers, while the containment and ceiling behaviours
	 * are the fix's own - before the fix there is no wrapper to photograph.
	 *
	 * ROUND 1'S REMEDIATION ADDED THREE STATES TO THIS SET: `three-shas-linked`
	 * (the containment shape with the Repo cells carrying real links - an
	 * overflowing wrapper that ALSO holds focusable descendants, the mixed case
	 * the keyboard question was left open on; UX-1), `user-turn` (the reported
	 * table inside a user bubble - a different container geometry from the 810px
	 * answer column; D1), and `code-in-cells` (code spans inside cells - the
	 * `td code` override's live case; Q3). The linked shape is captured at both
	 * rungs; the other two at 1280 alone.
	 */
	["chat-markdown-tables--operator-shape", 1280, 900],
	["chat-markdown-tables--long-prose", 1280, 900],
	["chat-markdown-tables--long-tokens", 1280, 900],
	["chat-markdown-tables--many-columns", 1280, 900],
	["chat-markdown-tables--few-rows", 1280, 900],
	["chat-markdown-tables--three-shas", 1280, 900],
	["chat-markdown-tables--giant-token", 1280, 900],
	["chat-markdown-tables--three-shas-linked", 1280, 900],
	["chat-markdown-tables--user-turn", 1280, 900],
	["chat-markdown-tables--code-in-cells", 1280, 900],
	["chat-markdown-tables--operator-shape", 920, 900],
	["chat-markdown-tables--long-tokens", 920, 900],
	["chat-markdown-tables--many-columns", 920, 900],
	["chat-markdown-tables--three-shas", 920, 900],
	["chat-markdown-tables--three-shas-linked", 920, 900],
	/*
	 * CURRENCY AND MATH IN ONE MESSAGE (operator report, 2026-09-27). Four
	 * states of `math-currency.stories.tsx` - a cost report whose amounts must
	 * stay literal with its bold intact, pandoc's own `$20,000 and $30,000`
	 * example, a price ahead of a genuine span, and a formulas-only control -
	 * captured at 1024 wide, each frame just under its own content (the rig's
	 * paint assertion counts a frame whose ink is under 1.5% of its height as
	 * having painted nothing).
	 *
	 * THE BEFORE HALF IS NOT A ROW HERE. It is the declared supplementary set
	 * `../chat-math-currency-before/`: the same four stories against the
	 * pre-change pipeline, captured by suffixing the story's title `before`
	 * for that run - with matching temporary rows - so the ids land in their
	 * own directory (`capture-evidence.mjs` writes `OUT/<id before `--`>/<leaf>`).
	 *
	 * TWO THEMES, NOT TWELVE. The claim is text SHAPE, which no palette moves;
	 * the sweep's twelve would photograph the same glyph runs in different ink.
	 */
	["chat-math-currency--cost-report", 1024, 380],
	["chat-math-currency--pandoc-classic", 1024, 300],
	["chat-math-currency--price-then-formula", 1024, 300],
	["chat-math-currency--genuine-math", 1024, 300],
	/* THE CITATION A SENT MESSAGE CARRIES, as the chip the composer showed before
	   the send (operator report, 2026-09-17). Three stories at the user-card
	   measure's own 1024x620 pane, so they read beside the rows above: the reported
	   shape (a citation mid-sentence), the same shape in the warning register for a
	   value that did not survive, and the citation quoted inside a fenced block -
	   the state the transform is required to leave ALONE, which is why it is a
	   frame rather than a unit test alone. */
	["chat-canonical-credential-citation--citation-mid-sentence", 1024, 620],
	["chat-canonical-credential-citation--citation-not-stored", 1024, 620],
	/*
	 * The THIRD register, beside the warning one it is most easily confused with:
	 * a store the session never answered says so rather than claiming the outcome,
	 * and the pair is what shows the two are separated by words rather than by a
	 * hue a monochrome reading cannot carry.
	 */
	["chat-canonical-credential-citation--citation-unconfirmed", 1024, 620],
	/*
	 * THE SAME CITATION AT THE NARROW RUNG (design round 2, D1). The label this
	 * change added is long enough to pass a 440 line box, so the width where the
	 * chip has to clamp is the one that has to be on the record — its absence is
	 * how the cost of a key-bearing label went unmeasured for a round. 440 is the
	 * rung the notice frames use, and the story takes the card's small-view
	 * treatment from the pane width, as the app's own rule does.
	 */
	["chat-canonical-credential-citation--citation-unconfirmed-narrow", 440, 620],
	["chat-canonical-credential-citation--citation-in-code-fence", 1024, 620],
	/*
	 * THE SECOND REPORT'S THREE SHAPES (operator report, 2026-09-25): the
	 * reader's message with each field on its own line, WITH citations (the
	 * reported state), WITHOUT them (the scope question), and an agent-side
	 * answer as the control that must not move. All three at the same 1024x620
	 * pane as their siblings above, so the frames read as one set: the first two
	 * keep their lines after the fix, and the third's before/after pair is
	 * byte-identical because an agent's answer is a markdown document.
	 */
	["chat-canonical-credential-citation--citation-multiline", 1024, 620],
	["chat-canonical-credential-citation--plain-multiline", 1024, 620],
	["chat-canonical-credential-citation--agent-multiline", 1024, 620],
	/*
	 * THE TWO SUBMIT-TIME NOTICES, at 440 — the measure a toast actually lands in on
	 * a narrow window, and the size design round 1's D3 asked for. The unresolved
	 * notice carries a key name and two sentences and had no frame at all; the
	 * refusal's is beside it so the pair reads as the two registers they are.
	 *
	 * `chat/credential-notice` drives the shipped notice functions through the
	 * shipped toast manager, so what is photographed is the copy the app raises.
	 */
	["chat-credential-notice--unconfirmed", 440, 620],
	["chat-credential-notice--unstored", 440, 620],
	/*
	 * The three states a notification click can paint before the owner answers:
	 * a cached paint with its caption, the skeleton for a first-ever open, and
	 * the named state for a conversation this machine no longer has.
	 *
	 * `the-two-misses` exists because the pair a reader most needs to tell apart
	 * is "this may be behind" against "this is gone" — two sentences, two
	 * different next actions, and a frame that shows only one of them cannot be
	 * judged for whether they are distinguishable.
	 *
	 * The narrow pass is the same caption in the narrowest chat column, where the
	 * sentence is longer than the `Reconnecting` it shares a slot with.
	 */
	["chat-notification-feed-states--cached-paint", 1280, 600],
	["chat-notification-feed-states--reconciled", 1280, 600],
	/* These two are captured in a viewport SIZED TO THEM for the reason the
	   `narrow` tool-row pass is: the vanished state is three lines and a button,
	   and at 600px it is 99.45% one colour, which `check-evidence` rejects as
	   "the story painted its ground and nothing else" — its judgement, and the
	   right one. Sizing the frame to the state keeps it a picture of the state. */
	["chat-notification-feed-states--conversation-gone", 720, 200],
	["chat-notification-feed-states--the-two-misses", 760, 200],
	["chat-notification-feed-states--cached-paint-narrow", 420, 600],
	["chat-notification-feed-states--loading-first-open", 1280, 600],
	/* The caption on a transcript TALLER than the pane, which is the ordinary
	   cached paint rather than an edge (design review round 1, D1): the cache is
	   only written for a conversation this pane has already shown, and the
	   earlier five-row frame fit, so it could not show that the sentence was
	   thousands of pixels above the fold. */
	["chat-notification-feed-states--cached-paint-overflow", 1280, 600],
	/* The gone state with the cached rows a real click arrives with — the half
	   the committed empty-rows frame cannot cover (design review round 1, D2). */
	["chat-notification-feed-states--conversation-gone-with-paint", 720, 260],

	/* The composer's missing colour step, and the state a vanished conversation
	   leaves it in (design review round 1, D3): the transcript stories above
	   render the transcript alone, so a composer that refuses input over a
	   conversation this machine no longer has was never in a frame.

	   ONE ROW, NOT THE BAND'S THREE. The two other states this region used to
	   name, `idle` and `awaiting-reply`, are already swept by the composer's own
	   set at its 1024x300 measure, and that is the only measure that fits them:
	   the story's `Frame` is a FIXED 1024px column, so a second capture at the
	   band's old 900 would be the same state twice AND clipped - 124px of the
	   column, the box's right border and the send control, off the edge, with the
	   frame itself coming out 900x213 rather than the tuple's 160 because the
	   story's own height governs. The gone state is what the band uniquely
	   carried, so it is swept at the same 1024x300 as its siblings, and the three
	   read together.

	   THESE IDS FOLLOW THE STORY, NOT THE OTHER WAY ROUND. The rows were written
	   against `Chat/Composer states`, a title that never existed on `main`:
	   `7550bf1ae` ADDED `message-input.stories.tsx` already titled `Chat/Message
	   input`, and the ids were born dangling 316 commits LATER in `cb0d55dc6`'s
	   rebase resolution - the commit whose own note says the `Busy` and second
	   `Idle` stories were deliberately NOT re-added. So the old ids named stories
	   that no longer existed, and a full sweep aborted at the unknown-id check
	   until now. Not "every sweep": that check validates only the ids a run will
	   VISIT, so a narrowed `--only=` run naming other stories was never blocked.

	   The band's middle frame has NO successor here, and that is worth saying
	   rather than pointing at the nearest story. `Busy` passed `isLoading` with a
	   non-null `currentJobId`, so it photographed `Agent is busy` with the field
	   DISABLED; `chat-message-input--awaiting-reply` photographs a different state
	   (`awaitingReply`, no load: `Waiting for the agent`, box live). Dropping it
	   loses no reachable state: `isBusy` needs a non-null `currentJobId` and every
	   call site passes null (`chat-page.tsx:1931`, `chat-content.tsx:1128`), which
	   is exactly why `cb0d55dc6` refused to re-add the story - a frame of it would
	   photograph a state no user can be in. */
	["chat-message-input--conversation-gone", 1024, 300],

	/* Mermaid's categorical fills, which are where the app spends a decorative hue
	   on content rather than on chrome.

	   WHY THIS STORY EXISTS NOW. `fillType0..7` (`mermaid-diagram.tsx`'s
	   `WASH_CYCLE`) used to start on `infoWash`, so a diagram's second category
	   was painted the colour that everywhere else means "here is a fact"; the
	   second accent now sits at index 1. That change is two lines of source and
	   has no other evidence anywhere: before this entry there was no frame under
	   `docs/evidence` whose path contained `mermaid` at all, so the one site the
	   accent change MOVES PIXELS ON was also the site with no picture.

	   A JOURNEY DIAGRAM, because the ramp has to be legible in the frame to be
	   evidence: the journey type spends `fillType0..7` per section, and its six
	   sections therefore show all six entries of the cycle including the new one.
	   It is also the type closest to what this app renders in practice.

	   1280x900 is the transcript's own width, so the diagram is met at the size
	   the chat column gives it. The story holds `capturePending` until the SVG is
	   in the DOM — the module is a 3.6 MB dynamic import and the render is
	   asynchronous, so a frame taken on the readiness poll alone would be the
	   "Loading diagram..." placeholder in whichever themes lost the race, once per
	   theme.

	   Cost: +12 frames, one per sweep theme. A `--themes=` run covers the 47 the
	   sweep does not, which is how a palette-specific concern (this ramp's
	   index-2 adjacency) is checked where it matters rather than everywhere. */
	["chat-mermaid-diagram--categorical-fills", 1280, 900],

	/* The browser feature's own surfaces, added with the round that remediated its
	   review. This is the ONE part of the visible browser a browser tool can
	   reach: the chrome band is ordinary DOM, while the native page view under it
	   is not (U1). So these frames are the evidence for the consent band's copy
	   and attribution (D2/D3) and for the panel a refused navigation now shows
	   (D1) — and the sizes are tight to their content, because a band is short and
	   a frame that is 99% ground crosses `check-evidence`'s uniformity ceiling. */
	["browser-consent-bar--pending", 1280, 300],
	["browser-consent-bar--attributed-and-queued", 1280, 360],
	["browser-consent-bar--unnamed-requester-no-domain", 1280, 300],
	["browser-consent-bar--an-agent", 1280, 300],
	["browser-consent-bar--busy", 1280, 300],
	/* The PRESSED state of the same card: `busy` alone renders the trailing cue, so
	   this story presses a control through `play` and is the only frame that can show
	   the cue MOVED (design round 3, D12; review round 3, MAJOR on evidence). */
	["browser-consent-bar--busy-pressed", 1280, 300],
	/* The queued band's own states, which the round that built the queue added: the
	   numbered chips (the operator's "numbered badge callout"), the third request
	   selected rather than the first, and the two ways a request leaves without an
	   answer. */
	["browser-consent-bar--three-waiting", 1280, 360],
	["browser-consent-bar--expired-and-withdrawn", 1280, 140],
	/* The Approvals control's badge: none, one, three. Sized to the bar plus the
	   padding the badge needs, because the badge sits half outside the control's
	   own box and a tight frame would clip the number the frame exists to show. */
	["browser-url-bar--no-badge", 1280, 120],
	["browser-url-bar--one-waiting", 1280, 120],
	["browser-url-bar--three-waiting", 1280, 120],
	// Two digits: the state that makes the badge's geometry load-bearing, because a
	// 24px pill at the control's inner corner is where "inside the surface" stopped
	// being free (design round 2, D3 asked for this specimen by name).
	["browser-url-bar--two-digits", 1280, 120],
	/* The strip's grammar and its chips. Tight to the strip plus a slice of ground
	   under it: the active tab's notch is the 1px of the page's own ground
	   (`elevated`) that makes the tab
	   continuous with the page, and a frame that stopped at the strip's rule could
	   not show it. `actions-expanded` is taller by exactly the row the strip grows
	   when a row's actions open in the band. */
	["browser-tab-strip--one", 1280, 140],
	["browser-tab-strip--many", 1280, 140],
	["browser-tab-strip--overflowing", 1280, 140],
	["browser-tab-strip--waiting", 1280, 140],
	["browser-tab-strip--agent-and-waiting", 1280, 140],
	["browser-tab-strip--failed", 1280, 140],
	["browser-tab-strip--failed-while-loading", 1280, 140],
	["browser-tab-strip--restored", 1280, 140],
	// THE WORST-CASE ROWS (review round 6). Four and five chips, one story each
	// because only one tab can be active and the active row pays 68px for the cluster
	// that sits in flow on it. They are here rather than only in the stories file
	// because a state no capture renders is a state the design stream cannot judge -
	// which is how both of round 6's majors stayed invisible.
	["browser-tab-strip--worst-case", 1280, 140],
	["browser-tab-strip--worst-case-widest", 1280, 140],
	/* The popout supersedes the in-band band the old comment sized these for (2026-09-28
	   round 2, D3): the strip no longer grows, the panel HANGS below it, so the row is
	   sized to the panel the story draws - the same rule the comment below states, now
	   applied to the popout. MEASURED, NOT GUESSED: at 1280 the single-tab popout's
	   bottom border sits at device y 302 on the 340-tall probe, so this height lands the
	   frame's bottom 56 device px under it - exactly the slack the batch sibling has
	   (its panel ends at 336 in a 392 frame). The pre-fix row (260) was still sized to
	   the deleted band and clipped the panel's closing edge in the round-1 re-shoot. */
	["browser-tab-strip--actions-expanded", 1280, 326],
	/* The pin's band list and a row's band with the four bulk closes (design R4 fix 2,
	   R5). `pinned-list` is declared taller by the list's own bounded height
	   (`max-h-36` plus the header row), and `actions-expanded-batch` by the panel its
	   own popout draws (bottom border at device y 334-337 in this frame). */
	["browser-tab-strip--actions-expanded-batch", 1280, 360],
	/*
	 * THE TWO EXPANDED BANDS ARE TALLER SINCE THE ROUND-2 RULING (D7): the band is a
	 * column now, one item per row, so the batch's seven rows are 196px of buttons
	 * plus the hairline and the heading row - 241px of band where the wrapping row
	 * took 28. The declared heights are sized to the band the story actually draws, so
	 * `Copy URL` (the last item) is inside the frame rather than below it, which is the
	 * item D7 is about.
	 */
	/* THE GROUPING AND THE CHIP CAP (design R3, R4 - the conversation-browser
	   change). `grouped` is three conversations plus the unattributed run at the
	   route's own 1280; `grouped-overflow` is 20 tabs over 6 conversations at
	   1160px, which is the scale R3's arithmetic is about and the state open
	   question 3 says to revisit if the labels start crowding the tabs;
	   `chips-collapsed` is the five-state row at the PANE's 640, where the cap is
	   what stands between a legible title and a clipped one - the pane's width
	   rather than the route's, because that is the tier the cap was argued for. */
	["browser-tab-strip--grouped", 1280, 140],
	["browser-tab-strip--grouped-overflow", 1280, 140],
	["browser-tab-strip--chips-collapsed", 640, 140],
	/* The pinned control's list, open, in the band: the frame §12.1 asked for, where the
	   question is whether a page behind it can occlude it. Captured at the pane's 640
	   for the same reason `chips-collapsed` is - that is where the control appears. */
	["browser-tab-strip--overflow-list", 640, 280],
	/* The dock, which replaced the Sites sheet. It is a full-height in-flow panel,
	   so the declared height is the panel's; `narrow` is captured in a 560px
	   viewport because the dock's own width classes are the product's (`w-80` below
	   a 1280px surface), and forcing it narrow in a wide viewport would photograph a
	   width the product never renders. */
	["browser-approvals-dock--waiting", 1280, 720],
	["browser-approvals-dock--approved", 1280, 720],
	["browser-approvals-dock--denied", 1280, 720],
	["browser-approvals-dock--empty", 1280, 720],
	["browser-approvals-dock--narrow", 560, 720],
	/*
	 * THE SIDEBAR'S PER-ROW BROWSER MARK WAS CAPTURED HERE, through TWELVE rows, and they
	 * are gone with the control (operator ask, 2026-09-18): ELEVEN
	 * `browser-conversation-mark--*` rows, which are the eleven stories the deleted
	 * `browser-conversation-mark.stories.tsx` exported and which wrote
	 * `docs/evidence/browser-conversation-mark/`, plus the `chat-sidebar-status-feed--browser-marks`
	 * row whose fixture fed the mark's count-and-badge cascade into a real sidebar row.
	 * That set is deleted, and a STORIES row naming a story that no longer exists is the
	 * drift this table's own count is checked against (review round 1, R4: this comment
	 * said "nine states", the PR body said thirteen and the manifest said twelve rows - the
	 * counts are now 11 + 1 above). The rows that reach the sidebar's conversation rows -
	 * the `chat-sidebar-status-feed--*` states - are what remains, and they are where a
	 * row's own layout is photographed now.
	 */
	["browser-load-failure--connection-refused", 1280, 420],
	["browser-load-failure--name-not-resolved", 1280, 420],
	["browser-load-failure--unmapped-code", 1280, 420],
	["browser-load-failure--restore-unanswered", 1280, 420],

	/*
	 * The passkey chooser (design round 1, D6). It shipped with NO rendered
	 * artifact anywhere: the design round had to build one from an untracked file,
	 * and this table had no row for it, so the surface could not be re-shot and a
	 * regression in its copy or its rows had no frame to show up in.
	 *
	 * Sized per state rather than at 900 for the reason `/usage`'s states are: the
	 * chooser is content-sized, so four rows in a 900-tall frame is mostly ground
	 * (`check-evidence`'s uniformity ceiling is what notices), while the twelve-
	 * account state genuinely needs the height to show that the list scrolls and
	 * that the Touch ID sentence stays pinned under it.
	 */
	["browser-webauthn-dialog--several-named", 1024, 620],
	// The Answering state is the one state the app-side rig cannot hold (the preload
	// object refuses the patch, and holding it from main would freeze the process
	// that serves the screenshot), so the dimming rule design round 2 found broken
	// is captured here — disabled rows and the pinned cue — against the enabled
	// state above it.
	["browser-webauthn-dialog--answering", 1024, 620],
	["browser-webauthn-dialog--nameless", 1024, 660],
	["browser-webauthn-dialog--long-names", 1024, 620],
	["browser-webauthn-dialog--many-accounts", 1024, 900],
	["browser-webauthn-dialog--expired", 1024, 480],

	/*
	 * The conversation-scoped pane (`docs/design/browser-approval-ux.md` §7),
	 * captured at the PANE's own width rather than at 1280: an evidence frame of a
	 * pane should be the pane, so the viewport is the box the user sees — 640, the
	 * design's default, and 480, the divider's floor. The heights are the frames'
	 * own, two of them tight to their content: `scope-empty` and the three header
	 * rows are mostly ground by nature, and a taller box would cross
	 * `check-evidence`'s uniformity ceiling photographing the emptiest state this
	 * feature has. The header rows are 84 = the 56px bar plus the 28px caption that
	 * carries the reported rectangle.
	 */
	/*
	 * The console pane (`docs/design/ui-console-tab.md` §6, §7, §9, §12), captured
	 * at the pane's OWN width rather than at a window's — and at the pane's SHIPPED
	 * default, not at a number typed here.
	 *
	 * THE NUMBER MOVED, and the reason is design round 1's D2: these rows read `843`,
	 * which was neither the width the store shipped for the console then (~804,
	 * derived from the shipped face at `TERMINAL_FONT_SIZE = 13`) nor the design's
	 * 100-column grid — measured off the frame, 843 painted ~108 columns. The frames
	 * therefore showed a pane no user has, while the PR body quoted the default's own
	 * arithmetic. `CONSOLE_PANE_WIDTH` below is the slot's default, and
	 * `scripts/console-pane.test.mjs` pins it against the store's constant so the two
	 * cannot drift apart again (the story renders the pane at the same imported width).
	 *
	 * The extra height on the ended and restored frames is their banner: those states
	 * still grow a 28px row (§7.3, and D6 keeps it — there is no process left to
	 * reflow by the time it appears). `secure` no longer does: its marker is an
	 * overlay since D6, so a secure toggle cannot resize a running program.
	 */
	["console-pane--populated", CONSOLE_PANE_WIDTH, 520],
	["console-pane--two-surfaces", CONSOLE_PANE_WIDTH, 520],
	["console-pane--empty", CONSOLE_PANE_WIDTH, 520],
	["console-pane--draft-conversation", CONSOLE_PANE_WIDTH, 520],
	["console-pane--loading", CONSOLE_PANE_WIDTH, 520],
	["console-pane--unavailable", CONSOLE_PANE_WIDTH, 520],
	["console-pane--ended", CONSOLE_PANE_WIDTH, 560],
	["console-pane--restored", CONSOLE_PANE_WIDTH, 560],
	["console-pane--secure", CONSOLE_PANE_WIDTH, 520],
	/*
	 * The capacity/retained-history state (this round's own addition): a live count
	 * beside archived history, the pair the cap split is about. It needs a frame for
	 * the same reason every other state does — `--only=` filters this list rather
	 * than Storybook's index, so a story with no row here is silently unrendered.
	 */
	["console-pane--capacity-and-retained-history", CONSOLE_PANE_WIDTH, 560],
	/*
	 * D5's own frames (design round 1): the at-limit indicator with an ENABLED
	 * Release, and the narrow pane where the old truncation was worst. Both are
	 * review evidence, so both carry a sweep row — a story with no row here is
	 * silently unrendered.
	 */
	["console-pane--at-capacity", CONSOLE_PANE_WIDTH, 560],
	["console-pane--narrow-pane", 320, 520],
	/*
	 * D2/D8's rendered outcome (design round 2): the Clear stub answers a non-zero
	 * released count, so the `Cleared N…` notice is a frame. A story with no row
	 * here is silently unrendered.
	 */
	["console-pane--release-result", CONSOLE_PANE_WIDTH, 560],
	/*
	 * D21's own state, and the reason it is here rather than only in the component's
	 * stories: the selection became load-bearing this round (1.11:1 -> the accent, gated by
	 * `check-themes`) and no frame anywhere in the set showed one, so its appearance was
	 * measured and never SEEN. The story's `play` function performs a real drag on the real
	 * terminal and throws when no selection layer appears, so a theme whose selection is
	 * invisible fails the sweep rather than shipping a picture of nothing.
	 */
	["console-pane--selected", CONSOLE_PANE_WIDTH, 520],
	["console-pane--blip-pulsing", CONSOLE_PANE_WIDTH, 520],
	["console-pane--blip-resting", CONSOLE_PANE_WIDTH, 520],
	["console-pane--other-conversation-mark", CONSOLE_PANE_WIDTH, 520],
	["browser-pane--this-conversation", 640, 460],
	["browser-pane--all-tabs", 640, 460],
	/*
	 * `scope-empty` is at the SAME size as the populated frames rather than tight to
	 * its own content (design round 2, D9): the finding is a comparison - the strip,
	 * and therefore the page area below it, stepping as a tab appears - so the pair
	 * has to be photographed in the same box or the two captions are not comparable.
	 * It is less empty than it was, so the uniformity ceiling the old height existed
	 * for is no longer the constraint.
	 */
	["browser-pane--scope-empty", 640, 460],
	["browser-pane--show-all-tabs", 640, 460],
	["browser-pane--one-tab", 640, 460],
	["browser-pane--with-approval", 640, 720],
	["browser-pane--narrow-minimum", 480, 460],
	["browser-pane--route-for-comparison", 1240, 780],
	["browser-pane--trigger-no-approval", 560, 224],
	["browser-pane--trigger-one-approval", 560, 224],
	["browser-pane--trigger-three-approvals", 560, 224],
	/*
	 * The COMPOSED pair (design round 1, D6; review round 1, F1), which is the only
	 * place the pane's own frame meets a chat column: the seam, the divider, the width
	 * the conversation keeps and the header's trigger cluster in its real place. Both
	 * halves of the before/after are here rather than only the after, because "the
	 * conversation narrows rather than being covered" is a claim about a DIFFERENCE.
	 *
	 * 1380 is the design's own composition width (`branding.md`'s reference capture
	 * size) and the pane's 640 leaves ~740 for the column, which is where the three
	 * header controls and a two-tab strip are all legible at 1:1.
	 */
	["browser-pane--composed-with-pane", 1380, 900],
	["browser-pane--composed-trigger-only", 1380, 900],
	/* The dock - the only state that paints the tray's header row - and so the frames in
	 * which the pane's own `1 approval for this conversation` exists (review round 1,
	 * F2). ONE approval, and the count matters: the dock fixtures put a single request
	 * in the pane's scope, so the header row's sentence counts that one. Photographed at
	 * the pane's default width and at its 480 floor. */
	["browser-pane--pane-dock-open", 640, 720],
	["browser-pane--pane-dock-narrow", 480, 720],
	/* The floor WITH tabs, which `narrow-minimum` cannot answer because it has none. */
	["browser-pane--narrow-with-tabs", 480, 460],
	/* A draft: no session, so the switch's conversation side is disabled rather than
	 * silently meaning All tabs (design round 1, D3). */
	["browser-pane--draft-conversation", 640, 460],
	/* Before the first read lands (spec 7.4). */
	["browser-pane--pane-loading", 640, 460],
	/* The badge at its cap (design round 1, D5). */
	["browser-pane--trigger-at-cap", 560, 224],
	/*
	 * The chat header's whole action cluster, which is one control more than the
	 * trigger frames above carry: the run trigger, the browser button and the canvas
	 * button together, at the five spacing states the reservation is judged in.
	 *
	 * Its own surface rather than three more entries here, because these frames are
	 * the pair a fix to the CLUSTER is reviewed against - `chat-header-cluster/` is
	 * the fixed tree and `chat-header-cluster/before/` is the same stories rendered
	 * by `origin/main`'s `chat-header.tsx` (see that set's declared source in the
	 * manifest) - and a pair needs its own directory to be re-captured into.
	 *
	 * 560x84 is the size the trigger frames use, so a reviewer can put these beside
	 * those. `no-approval` is the operator's own state: no badge drawn, and the
	 * asymmetry visible as 8px against 12px before the fix.
	 */
	/*
	 * THE FOUR PANEL TRIGGERS LEFT THE HEADER (#872), so six of this surface's
	 * stories (`one-approval`, `at-cap`, `trigger-dot`, `canvas-open-badge`,
	 * `console-blip`, `console-blip-resting`) are `navigation-panel-rail--*` now and
	 * their rows are gone with them: a row naming a story that no longer exists fails
	 * the whole run. The frames already committed under `docs/evidence/
	 * chat-header-cluster/` PREDATE the move and are not re-shot (they show the
	 * header cluster as it was, which is what they are evidence of); the surface's
	 * remaining rows are the header as it is - the menu, whose five entries include
	 * the asks row #896 added when the Asks trigger joined the rail (its own states
	 * are `navigation-panel-rail--asks-*`).
	 */
	["chat-header-cluster--no-approval", 560, 84],
	/* The badge drawn with the canvas button unmounted: the reservation's room is
	   owed for the box that button owns, so this state must stay at the 8px step. */
	/*
	 * The console trigger's attention dot (design 12.2), in the same band and at the
	 * same size as the cluster's other frames so the pair can be held against them.
	 * They exist because the design round's D1 could not find the header dot in any
	 * frame: the pane's row mark and this dot are two halves of one rule.
	 */
	/*
	 * THE CONVERSATION-ACTIONS MENU, AND THE TRANSCRIPT-DISPLAY SUBMENU (issue
	 * #756's surfacing half).
	 *
	 * The menu is `chat-header-cluster`'s own surface: that story mounts the REAL
	 * `ChatHeader` with the props the overflow trigger is gated on (`onOpenOptions`,
	 * `onToggleBrowser`, `onOpenConsole`, `runDetails`), so `[data-conversation-actions]`
	 * is the shipped trigger rather than a replica. The viewport is taller than the
	 * cluster's 84 because the menu and its submenu open BELOW the 84px header and a
	 * frame the menu overflows is not a frame of the menu.
	 *
	 * THE SUBMENU IS OPENED BY KEYBOARD because that is the only gesture that opens
	 * one: a Radix `DropdownMenuSubTrigger` opens on pointermove or `ArrowRight`, and
	 * a click does nothing. So the entry presses the trigger (a real pointer press),
	 * walks the menu with `ArrowDown` (Radix's roving focus onto the submenu trigger)
	 * and opens it with `ArrowRight` - the path a keyboard reader takes - and the
	 * `expectPresent` on `[role="menuitemradio"]` is what makes a submenu that never
	 * opened FAIL the run instead of filing a closed menu under a name that claims
	 * otherwise. TWO states, because the trigger names the ACTIVE mode beside its
	 * stable name (agent review round 1, m3) and the radio dot marks it: the pair is
	 * the control stating its own state in both of the states it can be in.
	 */
	[
		"chat-header-cluster--no-approval",
		560,
		420,
		{
			press: "[data-conversation-actions]",
			expectPresent: '[role="menu"]',
			dir: "conversation-actions-open",
		},
	],
	[
		"chat-header-cluster--no-approval",
		560,
		420,
		{
			press: "[data-conversation-actions]",
			/*
			 * TWO `ArrowDown`s since #893, where one used to reach the submenu trigger:
			 * the menu's FIRST item is now `Copy session ID`, and the transcript-display
			 * submenu trigger is the second - so a single `ArrowDown` lands on Copy and
			 * `ArrowRight` opens nothing, which the entry's `expectPresent` on
			 * `[role="menuitemradio"]` refused loudly rather than filing the closed
			 * menu under a name that claims the submenu is open.
			 */
			keys: [
				{ key: "ArrowDown", settleMs: 300 },
				{ key: "ArrowDown", settleMs: 300 },
				{ key: "ArrowRight", settleMs: 400 },
			],
			expectPresent: '[role="menuitemradio"]',
			dir: "transcript-display-submenu-turn",
		},
	],
	[
		"chat-header-cluster--no-approval",
		560,
		420,
		{
			prefs: { transcriptDisplayMode: "by-response" },
			press: "[data-conversation-actions]",
			/* Two `ArrowDown`s, as the `by-turn` sibling above explains (#893). */
			keys: [
				{ key: "ArrowDown", settleMs: 300 },
				{ key: "ArrowDown", settleMs: 300 },
				{ key: "ArrowRight", settleMs: 400 },
			],
			expectPresent: '[role="menuitemradio"]',
			dir: "transcript-display-submenu-response",
		},
	],
	/*
	 * THE CHAT HEADER'S IDENTITY CONTROLS (operator, 2026-09-26): the team and
	 * the agent as two menus you can switch, plus the rename pencil the title
	 * reveals on hover.
	 *
	 * The band states share the cluster's 560x84 frame so a reviewer holds them
	 * beside those; the five menu states declare 220px instead, because the
	 * panel hangs BELOW the 84px row and a frame at the band's own size cuts it
	 * off - the first swing photographed the open menu's first row and clipped
	 * the second, a picture of a menu the reader cannot check against the list.
	 *
	 * WHY THE PRESS AND HOVER ENTRIES. Several of the claims are about states a
	 * resting frame cannot show: the menu that opens on a press (with the
	 * current row marked), the pencil that only exists while the TITLE is
	 * hovered, the assign affordance's own menu, and the four states design
	 * round 1's D4 listed as unframed - the trigger's own hover and focus ring,
	 * a keyboard-highlighted row, and the busy spinner mid-switch.
	 *
	 * THE SHUTTERS ASSERT, EXCEPT WHERE THEY WAIT. `expectPresent` is a one-shot
	 * claim read at shutter time, not a wait: it makes a closed menu (or a lost
	 * highlight, or a missing refusal row) FAIL the run rather than photograph
	 * the wrong state - the verb an earlier comment got wrong (bot 7). The one
	 * WAIT is the refused entry's, and it is the story's own `capturePending`
	 * latch: it holds until the refusal row is in the DOM, because the retry
	 * window between the registry's 503 and its settled row is a state the
	 * shutter once caught (design D1 / agent review round 1's finding 2, fixed
	 * here rather than re-read from the frame). The hover entries go through the
	 * rig's real pointer and the focus entries through real Tab presses, so a
	 * frame filed under `:hover` or `:focus-visible` is one the element
	 * genuinely matched. `before` is the string this change replaces, rendered
	 * by the same story on this tree; the declared `before-main` set is the
	 * origin/main half, re-captured by swapping main's `chat-header.tsx` under
	 * this story file - see that set's README and the manifest's `source`.
	 */
	["chat-header-identity--team-bound", 560, 84],
	[
		"chat-header-identity--team-bound",
		560,
		220,
		{
			press: '[data-header-identity="team"]',
			expectPresent: '[data-header-identity-menu="team"]',
			dir: "team-menu-open",
		},
	],
	[
		"chat-header-identity--team-bound",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			/*
			 * THE CONSTRAINED PANEL (issue #861): the team's rule is stated above
			 * the list (the caption hook), a near-miss row is listed DISABLED
			 * with its reason, and the accepted seats stay settable beside it.
			 * Each half fails the run alone - a caption with no disabled rows, a
			 * disabled row under no caption, or a panel that disabled everything
			 * - and `expectGone` keeps the cue off the chip, because this story
			 * has no explicit agent to flag (the implicit manager seat is always
			 * accepted).
			 */
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				'[data-header-identity-menu="agent"] [role="option"][aria-disabled="true"]',
				'[data-header-identity-menu="agent"] [role="option"]:not([aria-disabled])',
				/*
				 * THE HIGHLIGHT OPENS ON A SETTABLE ROW (review round 1, D2/U1): with
				 * the seed rule the ACTIVE row is the current settable row or the
				 * first settable one, never the refused row zero the first draft
				 * landed on - so the frame's first Enter is not inert. `aria-selected`
				 * is the active-row mark; the `:not` half is the claim.
				 */
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
			],
			expectGone: "[data-header-identity-cue]",
			dir: "agent-menu-open",
		},
	],
	[
		"chat-header-identity--team-bound",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			/*
			 * The constrained roster at a height the whole rule fits in (issue
			 * #861): the manager (while CURRENT) and the delegating profile settable,
			 * the two leaves disabled with their reason, the caption above them -
			 * the frame a reader checks the rule against without scrolling, beside
			 * the 220px sibling where the bound already binds.
			 */
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				'[data-header-identity-menu="agent"] [role="option"][data-current]:not([aria-disabled])',
				'[data-header-identity-menu="agent"] [role="option"][aria-disabled="true"]',
				// The seeded highlight sits on the current settable row (D2/U1).
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
			],
			dir: "constrained-agent-open",
		},
	],
	/*
	 * THE AGENT SIDE OF THE PANEL'S TWO HONEST STATES (issue #861). The panel
	 * is the surface this change marks up, so its empty and refused answers get
	 * agent-side frames of their own rather than the team half standing in:
	 * the SAME stories, driven through the agent trigger. Neither state
	 * renders the constraint caption - there is no list for a rule to be about.
	 */
	[
		"chat-header-identity--team-menu-empty",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: '[data-header-identity-menu="agent"]',
			dir: "agent-menu-empty",
		},
	],
	[
		"chat-header-identity--team-menu-refused",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-error]",
			],
			dir: "agent-menu-refused",
		},
	],
	/*
	 * THE RUNTIME'S STRICT RULE (issue #861, second slice; core PR #2050 at
	 * f98240bd42). The host publishes `effective_identity` and a team owns the
	 * session, so the agent slot is closed for every name and the header says who
	 * is speaking. Every claim is asserted at the shutter:
	 *
	 * - `strict-team-chip` / `strict-team-wide`: the speaker statement at the
	 *   560 and 1380 bands - the closed mark on the agent chip, the speaker's
	 *   name on it, and NO cue (the #866 warning has no pair to flag here).
	 * - `strict-team-open` / `strict-team-wide-open`: the press. The panel is a
	 *   note carrying the runtime's own sentence - no search field, no rows - and
	 *   the sentence is asserted BYTE-FOR-BYTE on the surface it is drawn on.
	 * - `strict-team-stale-agent`: the same host with a leftover `coder` on the
	 *   frame. The chip must read the speaker and the cue must be gone.
	 * - `strict-team-no-speaker-open`: the ladder's last rung - the host named a
	 *   team and no speaker, so the sentence says `its manager` instead of a blank.
	 * - `older-host-chip` / `older-host-agent-open`: `effective_identity: {}` is a
	 *   host that predates the field and must look like main (#866): the cue lit,
	 *   the constrained list, NO closed mark.
	 */
	[
		"chat-header-identity--strict-team",
		560,
		84,
		{
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
			],
			expectGone: ["[data-header-identity-cue]"],
			expectSentence: {
				selector: '[data-header-identity="agent"]',
				includes: "manager",
			},
			dir: "strict-team-chip",
		},
	],
	[
		"chat-header-identity--strict-team",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
				"[data-header-identity-constraint]",
			],
			expectGone: [
				'[data-header-identity-menu="agent"] [role="option"]',
				'[data-header-identity-menu="agent"] input',
				"[data-header-identity-cue]",
			],
			expectSentence: [
				{
					selector: '[data-header-identity-menu="agent"]',
					includes: "Agent seat closed by Local Operator Dev",
				},
				{
					selector: "[data-header-identity-constraint]",
					includes:
						"team lopdev owns this session: manager is the speaker, so /agent is closed. Run /team clear to detach the team first.",
				},
			],
			dir: "strict-team-open",
		},
	],
	[
		"chat-header-identity--strict-team-wide",
		1380,
		84,
		{
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
			],
			expectGone: ["[data-header-identity-cue]"],
			dir: "strict-team-wide",
		},
	],
	[
		"chat-header-identity--strict-team-wide",
		1380,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
			],
			expectGone: ['[data-header-identity-menu="agent"] [role="option"]'],
			expectSentence: {
				selector: "[data-header-identity-constraint]",
				includes:
					"so /agent is closed. Run /team clear to detach the team first.",
			},
			dir: "strict-team-wide-open",
		},
	],
	[
		"chat-header-identity--strict-team-stale-agent",
		560,
		84,
		{
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
			],
			expectGone: ["[data-header-identity-cue]"],
			expectSentence: {
				selector: '[data-header-identity="agent"]',
				includes: "manager",
			},
			dir: "strict-team-stale-agent",
		},
	],
	[
		"chat-header-identity--strict-team-no-speaker",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
			],
			expectGone: ["[data-header-identity-cue]"],
			expectSentence: {
				selector: "[data-header-identity-constraint]",
				includes:
					"team field-ops owns this session: its manager is the speaker, so /agent is closed.",
			},
			dir: "strict-team-no-speaker-open",
		},
	],
	/*
	 * Round-1 remediation arms: the closed chip with KEYBOARD FOCUS, a 47-character
	 * speaker at the 560 band, the closed seat with `teams.list` still pending, and
	 * the cold frame on a host that has published before (review R1 / QA Q1).
	 */
	[
		"chat-header-identity--strict-team",
		560,
		84,
		{
			tabTo: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
			],
			dir: "strict-team-focus",
		},
	],
	[
		"chat-header-identity--strict-team-long-speaker",
		560,
		84,
		{
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
			],
			expectSentence: {
				selector: '[data-header-identity="agent"]',
				includes: "regulatory-and-sanctions",
			},
			dir: "strict-team-long-speaker",
		},
	],
	[
		"chat-header-identity--strict-team-catalogue-loading",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
			],
			expectGone: ["[data-header-identity-cue]"],
			expectSentence: {
				selector: "[data-header-identity-constraint]",
				includes: "team lopdev owns this session: manager is the speaker",
			},
			dir: "strict-team-catalogue-loading",
		},
	],
	[
		"chat-header-identity--strict-team-cold-frame",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity="agent"][data-header-identity-closed]',
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
			],
			expectGone: [
				'[data-header-identity-menu="agent"] [role="option"]',
				"[data-header-identity-cue]",
			],
			expectSentence: {
				selector: "[data-header-identity-constraint]",
				includes: "team lopdev owns this session: manager is the speaker",
			},
			dir: "strict-team-cold-frame-open",
		},
	],
	[
		"chat-header-identity--strict-team-promoted-while-open",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			pressSettleMs: 1600,
			expectPresent: [
				'[data-header-identity-menu="agent"][data-header-identity-closed]',
			],
			expectGone: ['[data-header-identity-menu="agent"] input'],
			/* THE CLAIM: focus did not fall to <body> when the list became a note. */
			expect: {
				expression:
					"document.activeElement?.matches('[data-header-identity=\"agent\"]') === true",
				message:
					"focus is not on the agent chip after the open list was replaced by the closed note",
			},
			dir: "strict-team-promoted-while-open",
		},
	],
	[
		"chat-header-identity--older-host-empty-identity",
		560,
		84,
		{
			expectPresent: [
				'[data-header-identity="agent"] [data-header-identity-cue]',
			],
			expectGone: ["[data-header-identity-closed]"],
			dir: "older-host-chip",
		},
	],
	[
		"chat-header-identity--older-host-empty-identity",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				'[data-header-identity-menu="agent"] [role="option"][aria-disabled="true"]',
				'[data-header-identity-menu="agent"] [role="option"]:not([aria-disabled])',
				'[data-header-identity="agent"] [data-header-identity-cue]',
			],
			expectGone: ["[data-header-identity-closed]"],
			dir: "older-host-agent-open",
		},
	],
	/*
	 * THE PAIR THAT CANNOT STAND (issue #861): `coder` is a leaf - not
	 * `lopdev`'s manager, and `delegate: false` - so the header must SAY so
	 * without hiding the persona. Three claims, each falsifiable:
	 *
	 * - `conflict-chip`: the cue at rest - the warning mark the unfixed header
	 *   does not draw, asserted on the chip itself.
	 * - `conflict-agent-open`: the panel where one pick resolves it - the rule
	 *   stated, the current refused row listed `disabled` with its reason, and
	 *   settable rows beside it (the ordering is the resolution path).
	 * - `conflict-chip-loading` / `agent-menu-loading`: the SAME pair with a
	 *   roster that never answers - the cue must be GONE (the false cue the
	 *   brief forbids) and the panel must show its loading line with no
	 *   caption, because a rule stated before its roster answered would be a
	 *   claim about a team made from data this app does not have.
	 */
	[
		"chat-header-identity--incompatible-pair",
		560,
		84,
		{
			expectPresent:
				'[data-header-identity="agent"] [data-header-identity-cue]',
			dir: "conflict-chip",
		},
	],
	[
		"chat-header-identity--incompatible-pair",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				'[data-header-identity-menu="agent"] [role="option"][data-current][aria-disabled="true"]',
				'[data-header-identity-menu="agent"] [role="option"]:not([aria-disabled])',
				'[data-header-identity="agent"] [data-header-identity-cue]',
				/*
				 * The refused pair's highlight lands on the first SETTABLE row (the
				 * manager) rather than on the refused current row (review round 1,
				 * D2/U1) - one Enter resolves the pair rather than two.
				 */
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
			],
			dir: "conflict-agent-open",
		},
	],
	[
		"chat-header-identity--incompatible-pair-loading",
		560,
		84,
		{
			expectGone: "[data-header-identity-cue]",
			dir: "conflict-chip-loading",
		},
	],
	[
		"chat-header-identity--incompatible-pair-loading",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-loading]",
			],
			expectGone: [
				"[data-header-identity-constraint]",
				"[data-header-identity-cue]",
			],
			dir: "agent-menu-loading",
		},
	],
	/*
	 * The trigger's own pre-click states (design D4): pointer hover and the
	 * keyboard's focus ring, each through the input path that makes the state
	 * real - the hover via `Input.dispatchMouseEvent` (which the rig asserts
	 * against `:hover` before the shutter, on this path as well as the
	 * `select.hover` one - agent review round 1, F1), the focus via real Tab
	 * presses, because Blink matches `:focus-visible` for a Tab walk and not for
	 * a programmatic `focus()`.
	 */
	[
		"chat-header-identity--team-bound",
		560,
		84,
		{ hover: '[data-header-identity="team"]', dir: "team-trigger-hover" },
	],
	[
		"chat-header-identity--team-bound",
		560,
		84,
		{ tabTo: '[data-header-identity="team"]', dir: "team-trigger-focus" },
	],
	/*
	 * The pencil revealed by FOCUS rather than pointer - the reveal is
	 * `group-focus-within` on the title block, and the claim is implicit in
	 * `tabTo`: a selector that never takes focus fails the run.
	 */
	[
		"chat-header-identity--team-bound",
		560,
		84,
		{ tabTo: "[data-header-rename]", dir: "pencil-focus" },
	],
	/*
	 * A keyboard-highlighted menu row: opened by pointer, then ArrowDown puts
	 * Radix's roving focus on the first row. The claim makes a lost highlight
	 * fail the run instead of shipping a resting menu under this name.
	 */
	[
		"chat-header-identity--team-bound",
		560,
		220,
		{
			press: '[data-header-identity="team"]',
			keys: [{ key: "ArrowDown", settleMs: 300 }],
			expectPresent: [
				'[data-header-identity-menu="team"]',
				/*
				 * The highlight contract, read from the COMBOBOX's own mark: the arrows
				 * move `aria-activedescendant` while focus stays in the field, so the
				 * active row is the one carrying `aria-selected`, not one Radix
				 * roving-focus `data-highlighted` (which a menu would set and a listbox
				 * does not). `[role="option"]` rather than plain `[aria-selected]`, so
				 * the claim names the thing it is about.
				 */
				'[data-header-identity-menu="team"] [role="option"][aria-selected="true"]',
			],
			dir: "team-menu-keyboard-highlight",
		},
	],
	[
		"chat-header-identity--team-bound",
		560,
		84,
		{ hover: "[data-header-title]", dir: "title-hover" },
	],
	/*
	 * THE INLINE RENAME (the operator's report, 2026-09-26): the report names
	 * exactly these moments - hovering the title reveals the pencil
	 * (`title-hover` above, unchanged), the pencil press AND the title's own
	 * double-click open the editor, and Enter, Escape and the X are the three
	 * exits - so each has a frame whose claim is asserted at shutter time. The
	 * editor's own hook (`[data-header-rename-input]`) must be PRESENT for the
	 * entries that open it and GONE for the entries that close it, and
	 * `rename-edit`'s `aria-label` claim is the pencil-becomes-X half; a frame
	 * cannot ship under a rename name with the editor never opened, never
	 * closed, or the X still labelled as the pencil.
	 *
	 * `rename-edit-typed` and `rename-save` split the save in two ON PURPOSE:
	 * the typed frame is where `Input.insertText` landing (and the select-all it
	 * replaces) is visible in pixels, and the save frame is the round trip - the
	 * story's bridge repaints the title with the name the command CARRIED, so
	 * the frame carries the submitted value rather than a claim about it.
	 */
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			press: "[data-header-rename]",
			pressSettleMs: 250,
			expectPresent: "[data-header-rename-input]",
			expectAttribute: {
				selector: "[data-header-rename]",
				name: "aria-label",
				equals: "Cancel rename",
			},
			dir: "rename-edit",
		},
	],
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			dblclick: "[data-header-title]",
			dblclickSettleMs: 250,
			expectPresent: "[data-header-rename-input]",
			dir: "rename-edit-dblclick",
		},
	],
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			press: ["[data-header-rename]", "[data-header-rename]"],
			pressSettleMs: 250,
			expectGone: "[data-header-rename-input]",
			expectAttribute: {
				selector: "[data-header-rename]",
				name: "aria-label",
				equals: "Rename conversation",
			},
			dir: "rename-cancel-x",
		},
	],
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			press: "[data-header-rename]",
			pressSettleMs: 250,
			keys: [{ key: "Escape", settleMs: 300 }],
			expectGone: "[data-header-rename-input]",
			dir: "rename-cancel-esc",
		},
	],
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			press: "[data-header-rename]",
			pressSettleMs: 250,
			insertText: "Rename round trip (rig)",
			insertTextSettleMs: 200,
			dir: "rename-edit-typed",
		},
	],
	[
		"chat-header-identity--rename-inline",
		560,
		84,
		{
			press: "[data-header-rename]",
			pressSettleMs: 250,
			insertText: "Rename round trip (rig)",
			insertTextSettleMs: 200,
			keys: [{ key: "Enter", settleMs: 400 }],
			expectGone: "[data-header-rename-input]",
			dir: "rename-save",
		},
	],
	/*
	 * The save IN FLIGHT (agent review round 1's NIT-2, UX round 1's U1-U3,
	 * fixed in round 1's remediation): the story holds the receipt for six
	 * seconds, the entry submits and the shutter reads the state the fixes ARE -
	 * `aria-busy` on the control, the spinner in the X's slot, and the field
	 * present AND `[readonly]` in one selector (the element the claim is about,
	 * not a sibling). A frame that arrived after the receipt resolved fails
	 * rather than lying.
	 */
	[
		"chat-header-identity--rename-inline-saving",
		560,
		84,
		{
			press: "[data-header-rename]",
			pressSettleMs: 250,
			insertText: "Rename round trip (rig)",
			insertTextSettleMs: 200,
			keys: [{ key: "Enter", settleMs: 250 }],
			expectPresent: [
				"[data-header-rename-input][readonly]",
				"[data-header-rename] .animate-spin",
			],
			expectAttribute: {
				selector: "[data-header-rename]",
				name: "aria-busy",
				equals: "true",
			},
			dir: "rename-saving",
		},
	],
	["chat-header-identity--no-team-no-agent", 560, 84],
	[
		"chat-header-identity--no-team-no-agent",
		560,
		220,
		{
			press: '[data-header-identity="team"]',
			expectPresent: '[data-header-identity-menu="team"]',
			dir: "assign-team-menu",
		},
	],
	[
		"chat-header-identity--agent-and-team",
		560,
		84,
		{
			/*
			 * The pair is LEGAL - a delegating profile beside `lopdev`'s manager -
			 * so the cue must NOT be there (issue #861). This is the claim that
			 * keeps a name-inequality regression from flagging the coordinating
			 * profiles the rule accepts.
			 */
			expectGone: "[data-header-identity-cue]",
		},
	],
	["chat-header-identity--before", 560, 84],
	/* The operator's own width: the same arrangement the screenshot showed. */
	["chat-header-identity--wide", 1380, 84],
	/*
	 * THE WIDTH BOUND'S TWO FRAMES (design round 1, D1/D2): an eighty-character
	 * label - the core contract's ceiling - at the 560 band the header's frames
	 * are priced against and at the app's own 800 minimum. The claim pins the
	 * chip's tooltip to `Label (slug)`, so a regression that drops the slug from
	 * the title, or restores the action-only tooltip, fails the run instead of
	 * shipping under these names; the cap's truncation itself is read off the
	 * frame against the same label rendered whole in the title.
	 */
	[
		"chat-header-identity--long-label",
		560,
		84,
		{
			expectAttribute: {
				selector: '[data-header-identity="team"]',
				name: "title",
				equals:
					"Data Quality, Sanctions Screening and Regulatory Reporting (Global Markets Desk) (data-quality)",
			},
		},
	],
	[
		"chat-header-identity--long-label-min-width",
		800,
		84,
		{
			expectAttribute: {
				selector: '[data-header-identity="team"]',
				name: "title",
				equals:
					"Data Quality, Sanctions Screening and Regulatory Reporting (Global Markets Desk) (data-quality)",
			},
		},
	],
	/* The menu's two honest states, from the catalogue's own answers: no teams
	 * registered, and the registry's refusal in its own words. */
	[
		"chat-header-identity--team-menu-empty",
		560,
		220,
		{
			press: '[data-header-identity="team"]',
			expectPresent: '[data-header-identity-menu="team"]',
		},
	],
	[
		"chat-header-identity--team-menu-refused",
		560,
		220,
		{
			press: '[data-header-identity="team"]',
			/*
			 * The settle condition, not a longer clock (design D1): the story's
			 * latch holds `capturePending` until the refusal row is in the DOM,
			 * and this second claim re-states the row at shutter time so a
			 * regression fails the run rather than filing a loading row under
			 * the refusal's name.
			 */
			expectPresent: [
				'[data-header-identity-menu="team"]',
				"[data-header-identity-error]",
			],
		},
	],
	/*
	 * The switch IN FLIGHT (design D4's busy spinner): the story holds the
	 * receipt for six seconds, two ArrowDowns walk the roving focus off the
	 * current row, and Enter commits the pick. The claim is the attribute the
	 * busy state IS - `aria-busy="true"` on the trigger - so a frame that
	 * arrived after the receipt resolved fails rather than lying, and the
	 * trigger's box is the docblock's claim (the spinner takes the chevron's
	 * slot, nothing moves).
	 */
	[
		"chat-header-identity--team-menu-busy",
		560,
		84,
		{
			press: '[data-header-identity="team"]',
			keys: [
				{ key: "ArrowDown", settleMs: 300 },
				{ key: "ArrowDown", settleMs: 200 },
				{ key: "Enter", settleMs: 250 },
			],
			expectAttribute: {
				selector: '[data-header-identity="team"]',
				name: "aria-busy",
				equals: "true",
			},
			dir: "team-busy",
		},
	],
	/*
	 * UX round 1's U2, as a claim that can fail rather than a frame alone: the
	 * operator's own 49-character title at the 560 band, and a real press
	 * thrown at the AGENT chip's own centre must open its panel. The entry
	 * records the fold this story used to show - the identity wrapped onto the
	 * clipped second line, the chip present but not painted, so
	 * `elementFromPoint` at its centre hit the band and the press opened
	 * nothing - and it would have failed before the block stopped wrapping
	 * while the controls are its second half (`chat-header.tsx`).
	 */
	[
		"chat-header-identity--narrow-fold",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: '[data-header-identity-menu="agent"]',
			dir: "narrow-fold-agent-menu-open",
		},
	],
	/*
	 * The boundary frame itself (design D3): the same 49 characters at the 560
	 * band. It photographed the fold as a decision until U2 measured its
	 * pointer cost; the block no longer wraps for the controls, so the frame
	 * now shows them ON the painted line with the title truncated - and the
	 * press entry above is what keeps that claim honest.
	 */
	["chat-header-identity--narrow-fold", 560, 84],
	/*
	 * THE BOUND, THE FILTER AND THE RECENTS BAND (the operator's second report,
	 * 2026-09-26: "the height is unbounded and goes past the height of the
	 * screen ... add a search filter to each ... recents separated from all").
	 *
	 * Seven entries, and each one is a state the report names rather than a
	 * variation of one:
	 *
	 * - `long-roster-agent-open` is the bound at a window with room for it. The
	 *   claim is two-fold and ASSERTED (`expectPresent`): the panel is up, and it
	 *   has rows - a shutter that fired before the popover mounted would otherwise
	 *   photograph the resting chip under a name that says otherwise.
	 * - `long-roster-short-window` is the SAME panel at 220px of window, where the
	 *   352px ceiling is no longer the binding term and Radix's available height
	 *   is. This is the frame that separates a ceiling from a bound: a fixed
	 *   `max-height` would render a panel taller than the window here.
	 * - `menu-near-window-bottom` puts the band at the BOTTOM of the viewport, so
	 *   the panel has to flip up - the operator's third case.
	 * - `search-results` and `search-no-results` are the field's two ends; the
	 *   second asserts `[data-header-identity-no-matches]`, because "the filter
	 *   matched nothing" is a sentence the panel claims and a frame cannot.
	 * - `recents-agent-open` and `recents-team-open` are the band with history, in
	 *   BOTH menus (the operator asked for the two pickers to agree, and one frame
	 *   plus an assurance about the other is not agreement).
	 * - `no-recents-team-open` is the other half: a fresh install's ring, where the
	 *   panel renders no band and no heading at all - `expectGone` on the band
	 *   heading is what makes "an empty Recents header is a defect" a check rather
	 *   than a promise.
	 */
	[
		"chat-header-identity--long-roster",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				'[data-header-identity-menu="agent"] [role="option"]',
				/*
				 * The constraint travels to the 150-name roster (issue #861): the
				 * caption is up, a leaf row is disabled with its reason, and the
				 * first settable non-manager row (`architect`, a delegating
				 * profile) is on screen beside them.
				 */
				"[data-header-identity-constraint]",
				'[data-header-identity-menu="agent"] [role="option"][aria-disabled="true"]',
				'[data-header-identity-menu="agent"] [role="option"]:not([aria-disabled])',
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
				/*
				 * THE FOOTER IS BACK (review round 1, Q-1): the measure effect used to
				 * read a ref that was still null on its only open-time run, so an
				 * overflowing list silently lost its count line - this frame's own
				 * subject. The effect now runs on the NODE appearing (the scroller is
				 * mirrored into state), and the hook makes the footer a claim rather
				 * than something this frame hopes shows.
				 */
				"[data-header-identity-footer]",
			],
			dir: "long-roster-agent-open",
		},
	],
	[
		"chat-header-identity--long-roster",
		560,
		220,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				'[data-header-identity-menu="agent"] [role="option"]',
			],
			dir: "long-roster-short-window",
		},
	],
	[
		"chat-header-identity--long-roster-at-the-bottom",
		560,
		520,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				'[data-header-identity-menu="agent"] [role="option"]',
			],
			dir: "menu-near-window-bottom",
		},
	],
	[
		"chat-header-identity--long-roster",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			type: "rev",
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]',
				/*
				 * EVERY MATCH IS REFUSED HERE, SO THE FOOTER CARRIES THE WAY OUT
				 * (review round 1, D1): four `rev` matches, none settable - the
				 * frame's claim is the resolution sentence, not the count the first
				 * draft printed over a list nothing could be picked from.
				 */
				"[data-header-identity-resolution]",
			],
			dir: "search-results",
		},
	],
	/*
	 * THE CONFIRM KEY ON A REFUSED ROW ANSWERS (review round 1, D2/U1): the
	 * sharpest form of the reported defect was "type rev, one refused hit,
	 * Enter, nothing" - no dismissal, no state change, an empty live region.
	 * The seeded highlight cannot save THIS list (no settable row matches `rev`
	 * at all), so this frame is the other half of the fix: the footer's live
	 * region says which row cannot take the seat. The sentence is asserted
	 * rather than photographed - its presence IS the state.
	 */
	[
		"chat-header-identity--long-roster",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			type: "rev",
			thenKeys: [{ key: "Enter" }],
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				/*
				 * THE EXITS LINE SURVIVES THE ANSWER (review round 2, D7(a)):
				 * this state is all-refused, so the resolution is what the footer
				 * was saying before Enter; the claim holds the shutter to it STILL
				 * being rendered under the announcement - the first cut swapped
				 * it out, deleting the way out with the key pressed hoping to pick.
				 */
				"[data-header-identity-resolution]",
			],
			expectSentence: {
				selector: "[data-header-identity-footer]",
				includes: "cannot take the seat.",
			},
			dir: "refused-enter",
		},
	],
	[
		"chat-header-identity--long-roster",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			type: "zzzz",
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-no-matches]",
			],
			dir: "search-no-results",
		},
	],
	[
		"chat-header-identity--recents",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				'[data-header-identity-menu="agent"] [role="option"]',
				"[data-header-identity-constraint]",
				// The highlight landed on a settable row (D2/U1) and the band
				// filtered to nothing is GONE rather than empty (U6).
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
			],
			expectGone:
				'[data-header-identity-menu="agent"] [data-header-identity-band="Recent agents"]',
			dir: "recents-agent-open",
		},
	],
	[
		"chat-header-identity--recents-mixed",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				/*
				 * THE BAND IS UP AND FILTERED (review round 2, D8): `manager`
				 * (settable, remembered) survives inside it, `coder` (refused,
				 * remembered) is absent from it and still listed below with its
				 * reason - both halves asserted here, membership pinned in
				 * `header-identity-menu.test.mjs`. This is the frame the
				 * all-refused ring's collapse cannot show: a FILTER, not a fault.
				 */
				'[data-header-identity-menu="agent"] [data-header-identity-band="Recent agents"]',
				'[data-header-identity-menu="agent"] [role="option"][aria-disabled="true"]',
				'[data-header-identity-menu="agent"] [role="option"]:not([aria-disabled])',
				'[data-header-identity-menu="agent"] [role="option"][aria-selected="true"]:not([aria-disabled])',
			],
			dir: "recents-agent-mixed-open",
		},
	],
	[
		"chat-header-identity--no-settable-agent",
		560,
		640,
		{
			press: '[data-header-identity="agent"]',
			expectPresent: [
				'[data-header-identity-menu="agent"]',
				"[data-header-identity-constraint]",
				/*
				 * THE UNTYPED RESOLUTION, RENDERED (review round 2, D9): no row
				 * is settable (the roster carries no manager row and every flag
				 * is false) and the list overflows, so the footer states the one
				 * exit that remains. The sentence is asserted as well as the
				 * hook, because the sentence IS the state; the typed variant is
				 * measured on `search-results`.
				 */
				"[data-header-identity-resolution]",
			],
			expectSentence: {
				selector: "[data-header-identity-footer]",
				includes: "No profile can take the seat",
			},
			dir: "no-settable-agent",
		},
	],
	[
		"chat-header-identity--recents",
		560,
		640,
		{
			press: '[data-header-identity="team"]',
			expectPresent: [
				'[data-header-identity-menu="team"]',
				'[data-header-identity-menu="team"] [role="option"]',
			],
			dir: "recents-team-open",
		},
	],
	[
		"chat-header-identity--long-roster",
		560,
		640,
		{
			press: '[data-header-identity="team"]',
			expectPresent: [
				'[data-header-identity-menu="team"]',
				'[data-header-identity-menu="team"] [role="option"]',
			],
			/* The fresh-install half: no ring, so no band and no heading. A panel
			 * that grew an empty `Recent teams` strip would match everything the
			 * frame shows except this selector. */
			expectGone: '[data-header-identity-menu="team"] [role="presentation"]',
			dir: "no-recents-team-open",
		},
	],
	/*
	 * The strip's own arithmetic at the pane's width, and the route's strip at the
	 * same tab count (design round 1, D1's remainder; QA round 1, Q2). The pair is
	 * the claim: four tabs fit a 640 pane whole and six do not, and where they do not
	 * the pinned control carries the count of what is missing - including on the
	 * route, where the same six tabs fit and the control is therefore absent.
	 */
	["browser-pane--pane-overflow-count", 640, 460],
	["browser-pane--narrow-overflow-count", 480, 460],

	/* The TUI-parity tool rows. Swept for the states that are slow or awkward
	   to reach live — an interrupted call needs a turn stopped at the right
	   moment, an MCP name needs a server connected — and captured NARROW as
	   well as wide, because the shed order under pressure is half the design. */
	/* The canonical rows that CARRY the pictures, which no frame held before this
	   round: `CanonicalImage` was exercised only through the shared component's own
	   story, never through the tool row that mounts it, and a row with two images
	   (the `Screenshot 1`/`2` labels) was rendered nowhere at all (QA round 1, Q-3).
	   `user-attachments` is the other call site and the other label family. */
	["chat-tool-rows--screenshots", 1280, 900],
	["chat-tool-rows--screenshots-two", 1280, 900],
	["chat-tool-rows--user-attachments", 1280, 900],
	["chat-tool-rows--states", 1280, 900],
	/*
	 * The meta tools' operations, one row each (agent list/show/create, team,
	 * hub peek/send, secret, project, network, console, lsp, and a live wait):
	 * the rows that printed `Delegated` for everything now name what each call
	 * DID, through the same pipeline the transcript runs (`toolOp` →
	 * `summaryFromArgs` → `toolRowLabel`). Height paired with the story's own
	 * `Frame` (460): twelve consecutive actions condense into a fold, and the
	 * story OPENS it so the frame holds both the summary line and the rows.
	 */
	["chat-tool-rows--tool-ops", 1280, 570],
	/*
	 * The sessions tool's six ops, one row each (list bare and scoped, info,
	 * spawn listed and ephemeral, resume, stop, three peek windows, a live
	 * spawn): the desk half of the sessions lane (sibling
	 * `damianvtran/local-operator` #1825). Before it a row for any of them
	 * read `Called sessions <first scalar>` under the generic wrench; now the
	 * op's verb leads and the discriminator rides first in the object (a
	 * spawn's visibility, a peek's window). The fold on the frame reads
	 * `12 sessions`, the noun this lane adds to `KIND_NOUNS`. The BEFORE half
	 * is the declared set `sessions-ops-baseline/`, the same story captured
	 * from unmodified `origin/main` - see that set's README. Height paired
	 * with the story's own `Frame` (470): eleven actions condense into one
	 * fold, and the story OPENS it so the frame holds the summary line and
	 * every row beneath it.
	 */
	["chat-tool-rows--sessions-ops", 1280, 470],
	["chat-tool-rows--names-and-fallbacks", 1280, 900],
	/* The reported defect, and the only new surface this set added: a viewer that
	   joins a turn already in flight. Its rows are built by the PRODUCTION
	   reducer from wire-shaped frames, so the frame shows what the object column
	   is actually given rather than what a hand-written row can be made to say.
	   Sized to the four rows it holds, for the reason `working-labels` is. */
	["chat-tool-rows--joined-mid-turn", 1024, 340],
	/* `narrow` is a 420px column and `working-labels` is six short lines, so
	   both are captured in a viewport SIZED TO THEM rather than in the 1280x900
	   default. At the default they are mostly empty ground — and once the rows
	   tightened to the TUI's ~20px pitch they crossed `check-evidence`'s
	   uniformity ceiling, which is that guard working as designed: a frame that
	   is 99% one colour is not a picture of the app, however correct the few
	   pixels in the middle are. */
	["chat-tool-rows--narrow", 560, 276],
	["chat-tool-rows--working", 1280, 900],
	/*
	 * The compaction pass, before and after. The BEFORE frame is the change
	 * itself: `/compact` used to be answered by a modal dialog, and the pass was
	 * invisible in the transcript; the rung is now the only liveness statement
	 * the surface makes about it, and the AFTER frame is what replaces the dialog
	 * once the pass settles (the reducer's own info line, with the token counts).
	 * Sized to the two rows and the rung, for the reason `working-labels` is: at
	 * 900 tall the frame is mostly ground and `check-evidence`'s uniformity
	 * ceiling rejects it.
	 */
	["chat-tool-rows--compacting-rung", 1280, 300],
	["chat-tool-rows--compacting-settled", 1280, 300],
	["chat-tool-rows--compacting-settled-unchanged", 1280, 300],
	/* The third ending, and the one the dialog used to own: a pass that did
	   NOT run. Added by the round that gave the refusal a row. */
	["chat-tool-rows--compacting-refused", 1280, 300],
	["chat-tool-rows--working-labels", 760, 300],
	/* The operator's own report, in the two arms a resumed pane can be in: a
	   model call the band can only date from the producer's folded phase, and a
	   running batch the row and the band both date from its oldest card. Sized
	   to its content — a taller viewport is mostly ground, which is the
	   uniformity ceiling this list keeps running into. */
	["chat-tool-rows--resumed-running-clock", 1280, 400],
	/* The `write`/`edit` diff body: the expansion the TUI shows in place of the
	   arguments. Captured at the height the story declares, because the frame IS
	   the body — a viewport shorter than the content photographs a scrolled
	   corner of it and cuts the last three cases off. The 560px pass is the same
	   content under the wrap rule: the body must wrap its long lines rather than
	   grow a horizontal scrollbar inside a disclosure. */
	["chat-tool-rows--diff-body", 1280, 2110],
	/* The narrow pass is a SECOND story rather than a second width of the first:
	   under wrapping each body grows, and the honest picture of the wrap rule is
	   one you can see whole (two cases, sized to their content) rather than seven
	   cases cropped at the frame edge. */
	["chat-tool-rows--diff-body-narrow", 560, 1380],
	/* And the case neither of those can show: the body AT THE CAP in a wrapping
	   column, where the derived 740px ceiling is too short for 40 wrapped lines
	   and the `… N more diff lines` marker would scroll out of the well. Sized to
	   its own content — one row and its body — because the marker's visibility at
	   rest is the whole claim. */
	["chat-tool-rows--diff-body-narrow-wrapped-cap", 560, 830],
	/* The expanded detail: the operator's report was that it read as
	   `JSON.stringify(args)` in one bordered box with the output in a second. The
	   review question is a READING question — does the expansion read as one pane,
	   with a labelled block per argument and the result under a label — so the
	   frames are the evidence and the assertions are elsewhere (no JSON
	   punctuation reaches the pane, no envelope reaches a receipt row: see the
	   sections in `tool-row.test.mjs` and `transcript-reducer.test.mjs`, because
	   an absence cannot be photographed). Heights are the stories' own, read off
	   the rendered frame. */
	["chat-tool-rows--expanded-detail", 1280, 760],
	/* Three results side by side — a JSON object, a JSON array, and a result that
	   only looks like JSON — because the boundary between "structured" and
	   "printed verbatim" is the rule this surface can get wrong most quietly. */
	["chat-tool-rows--expanded-json-result", 1280, 760],
	/* The failed call, where the TUI keeps the arguments beside the error: a
	   failure produces no diff, so the inputs are the only account of what was
	   attempted. */
	["chat-tool-rows--expanded-failed-edit", 1280, 420],
	/* The two receipt rows on the shared ledger, with a collapsed peer row beside
	   an expanded one — the pair that shows what the disclosure is FOR. */
	["chat-tool-rows--receipt-rows", 1280, 560],
	/* The cap, which no earlier frame exercised: every pane committed before this
	   one had `scrollHeight == clientHeight`, so nothing showed that a long
	   argument list pushed the result's label off the pane and that a scroll
	   region's overflow is invisible at rest. Two viewports because the narrow
	   column wraps the same script into more rows, and the report has to be a
	   function of the content rather than of the wide layout. */
	["chat-tool-rows--expanded-overflow", 1280, 1100],
	["chat-tool-rows--expanded-overflow-narrow", 560, 1100],
	/* The same narrow story with every capped section parked at its own END, the
	   state the round-3 pages were measured at: 0.203px of the first section's last
	   line and 0.469px of the second's stay outside the box at this width, because
	   a non-composited scroller saturates on an integer offset, and the count read
	   that residue as a whole line. It is a SECOND entry for one story rather than
	   a second story because the difference is a scroll position, which is browser
	   state a story cannot set — the reason `scrollToEnd` exists above. The at-rest
	   frames stay in their own directory: the pair is the point, since the fix is
	   that the count goes QUIET here while the box does not move. */
	[
		"chat-tool-rows--expanded-overflow-narrow",
		560,
		1100,
		{
			dir: "expanded-overflow-narrow-end",
			scrollToEnd: "[data-detail-section] > div",
		},
	],
	/* The two results that hold nothing, and the row that holds nothing to
	   disclose. The third row is the readable half of the gate fix: a call whose
	   arguments are an all-empty container and which printed nothing is a STATIC
	   row here, where it used to offer a click onto an empty bordered box. */
	["chat-tool-rows--expanded-empty-result", 1280, 420],
	/* The hostile sender, built through the production `peerFields` so the frame
	   is a picture of the app's own sanitiser output rather than of a hand-built
	   sender the app cannot produce: a bidi override beside the pid, two control
	   sequences, and a name long enough to be bounded. */
	["chat-tool-rows--receipt-hostile-sender", 1280, 300],
	/* Both row KINDS in ONE run — three tool calls with a peer receipt and a wake
	   receipt between them — because every frame before it carried one kind at a
	   time, so "the receipts share the tool rows' own name column" rested on the
	   single `toolNameColumn` measurement rather than on a picture (design round 2
	   stated that gap itself). Sized to the five rows it holds with every one of
	   them opened, for the reason `working-labels` is. */
	["chat-tool-rows--mixed-run", 1280, 830],
	/* The spacing regression surfaces. `operator-spacing-cases` reproduces the
	   three runs the operator screenshotted when he reported the rows as "much
	   too wide" and "not very uniform"; `turn-boundary-and-working-line` is
	   where the hierarchy that must SURVIVE the tightening is judged. */
	["chat-tool-rows--operator-spacing-cases", 1024, 860],
	/*
	 * The HOVERED frame, and the pair it exists for.
	 *
	 * A settled row's identity ink is painted on the row's own hover ground
	 * (`tool-row.tsx`'s `hover:bg-elevated`), and that pair — `accentAlt` as 12px
	 * text on `elevated` — was the one nothing measured until PR #391's round 1:
	 * the role's text floor was asserted on `canvas`/`surface`/`sunken` only,
	 * because neither of its two sites had ever painted a state ground, and ten
	 * palettes sat under 4.5:1 there. The design round could not photograph it —
	 * a synthetic click leaves the capture on the plain canvas ground — so the
	 * pair was argued from tokens.
	 *
	 * `b1` is a settled `hub` row (the `(b)` frame of this story), which is the
	 * ink's own category on the ink's own ground. It is a `hover`-only entry, one
	 * frame per theme, and the coordinate the pointer lands on is the ROW — the
	 * same element a reader's pointer meets, not a parent of it.
	 */
	[
		"chat-tool-rows--operator-spacing-cases",
		1024,
		860,
		{ hover: '[data-record-id="b1"]', dir: "operator-spacing-cases-hovered" },
	],
	["chat-tool-rows--turn-boundary-and-working-line", 1024, 700],
	/* Where the 2px `trace` hairline applies and where it does not: a lone call,
	   a notice inside a run, and a run that opens a turn. `operator-spacing-cases`
	   above shows the pitch INSIDE a run, which a per-row margin would reproduce
	   exactly; only these three boundaries tell the two apart. */
	["chat-tool-rows--trace-gap-boundaries", 1024, 860],

	/*
	 * The run PANEL: the right pane that replaced the popover (`§ 3`), with its
	 * roster, its child reader, its plan and its MCP section.
	 *
	 * The pane is 420px wide and the chat column takes the rest, so a frame with
	 * the pane open is captured at 1280: a viewport narrower than the pane plus the
	 * column's own floor photographs the narrow layout instead of the layout these
	 * stories exist to show. `narrow-800` is the exception, captured at 800 on
	 * purpose, because it IS the floor.
	 *
	 * The two header-only frames (`trigger-idle`, `mcp-auth-required-closed`) are
	 * 460x220 for the reason the retired `header-trigger` pair was: the button and
	 * its dot are the subject, the pane is shut, and a wide viewport of an empty
	 * transcript under a trigger is mostly ground.
	 */
	["chat-run-panel--trigger-idle", 460, 220],
	/* The trigger's HOVER grounds (design review round 2, D2-1). A pointer cannot
	   be produced by a story, so the rig dispatches a real mouse move at the
	   trigger before the shutter — the same CDP input the scroll-paging harness
	   uses. The rest states are `trigger-idle` (closed, at rest) and `panel-empty`
	   (open, at rest), so the four grounds are `canvas` / `elevated` /
	   `accent-wash` / `accent-wash`, and the last one is the fix. */
	[
		"chat-run-panel--trigger-hover",
		460,
		220,
		{ hover: "[data-run-panel-trigger]" },
	],
	[
		"chat-run-panel--trigger-open-hover",
		1280,
		700,
		{ hover: "[data-run-panel-trigger]" },
	],
	["chat-run-panel--panel-empty", 1280, 700],
	["chat-run-panel--settled-history", 1280, 700],
	["chat-run-panel--roster-only", 1280, 700],
	/* The roster's MEMBERSHIP (`§ 4`): a payload carrying a child's own `bash`
	   job, the session's own `bash` job and a nested `task` row, of which only
	   the two top-level children are members. Every tool row is typed `bash` —
	   `JobType` is `Literal["bash","task"]` (`harness/jobs.py:216`) — so the
	   fixture cannot describe a tool row the runtime has no word for (round 3,
	   R3-1). Round 1's Q1/Q2 frame. */
	["chat-run-panel--roster-members", 1280, 820],
	["chat-run-panel--todos-only", 1280, 820],
	["chat-run-panel--both-in-flight", 1280, 700],
	/* The disclosure, before and after: the pair is the whole claim that every
	   child is reachable, and nine children at a cap of six is where they differ. */
	["chat-run-panel--roster-capped", 1280, 820],
	["chat-run-panel--roster-capped-expanded", 1280, 900],
	/* The plan's two frames: every phase named, against the implicit phase beside
	   a named one — which is the pair § 6.2's finding (2) is about. */
	["chat-run-panel--todos-phased", 1280, 820],
	["chat-run-panel--todos-implicit-phase", 1280, 820],
	/* The swap in both directions, through the real `ChatContent`: the same slot
	   with the canvas open and with the run panel open. */
	["chat-run-panel--swap-canvas-open", 1280, 700],
	["chat-run-panel--swap-run-open", 1280, 700],
	/* The reader. `reader-live` here is the FIXTURE-backed rendering of a running
	   child's page; the LIVE pair is a supplementary set the manifest declares
	   (`chat-run-panel-live/`), because the drill-in is a flow against a real
	   backend and no story can produce it (`§ 11.3`). */
	["chat-run-panel--reader-live", 1280, 900],
	/* The other half of `reader-live`: a running child that has reported no
	   activity, so the foot carries the relay's own default word (`§ 5.8`). The
	   pair is what shows the line renders a WIRE string when there is one and the
	   harness's fallback when there is not. */
	["chat-run-panel--reader-no-activity", 1280, 900],
	/* The foot at the pane's floor with the longest label the row can be handed —
	   the relay's named-tool fallback, 32 characters against the ~41 the floor
	   leaves — so truncation inside the row is photographed rather than assumed
	   (design round 1, D3), and `§ 5.8`'s recorded divergence from the parent's
	   own foot is pictured rather than only described. */
	["chat-run-panel--reader-live-floor", 800, 700],
	/* The reader's COMPOSER (`docs/SUBAGENT_COMPOSER.md` § 5): `reader-live`'s page
	   with `subagent_messaging` negotiated, so the foot is the parent's own
	   `MessageInput` addressed at the child; `reader-live` is the before half.
	   `-split` is the "Split evenly" preset at 1280 (a 640px pane); `-resume` is a
	   settled child, whose box says a send resumes it and offers no Stop. */
	["chat-run-panel--reader-composer", 1280, 900],
	["chat-run-panel--reader-composer-split", 1280, 900],
	["chat-run-panel--reader-composer-resume", 1280, 900],
	["chat-run-panel--reader-settled", 1280, 900],
	["chat-run-panel--reader-failed", 1280, 900],
	["chat-run-panel--reader-nested", 1280, 900],
	/* The nesting change's own three states (`§ 5`): a mid-level page that LISTS
	   its child's subagents, a grandchild's page whose row carries its own count,
	   and the leaf whose page has no section at all — the absence is the state a
	   reader has to be able to tell from "not loaded yet". */
	["chat-run-panel--reader-descendants", 1280, 900],
	["chat-run-panel--reader-deep-children", 1280, 900],
	["chat-run-panel--reader-childless", 1280, 900],
	/* The same three states with the pane at its 320px floor, which is the width
	   the row mark's shed rule exists for (design round 1, D1): at the default
	   420px the mark is drawn, at the floor it is dropped whole so the label keeps
	   the characters it would have spent. 800x700 for `narrow-800`'s reason — the
	   pane plus the chat column's own floor — and the pane is pinned to 320px by
	   the story itself, the way `reader-deep-floor` pins it. */
	["chat-run-panel--reader-descendants-floor", 800, 700],
	["chat-run-panel--reader-deep-children-floor", 800, 700],
	["chat-run-panel--reader-childless-floor", 800, 700],
	/* A member's page whose child count is ONE: the descend control's singular
	   label and its accessible name, in the only state that can show either
	   (round 1, Q8/U1-6), beside the peer stepper for the same child. */
	["chat-run-panel--reader-child-controls", 1280, 900],
	["chat-run-panel--reader-resumed", 1280, 900],
	/* The brief, in the one state that renders it: a child whose transcript does
	   NOT already carry the instruction, so the block is the only copy rather
	   than the same sentence twice. */
	["chat-run-panel--reader-brief", 1280, 900],
	/* `§ 10.1`'s two absences, with their separate copy — the states that break,
	   and the cheapest pair in the set to take. */
	["chat-run-panel--reader-pending", 1280, 900],
	["chat-run-panel--reader-gone", 1280, 900],
	/* A row the wire left unaddressable (`session_id` null): the reader's own
	   terminal line, reached through the breadcrumb or the sibling stepper
	   because the roster does not offer the row at all. */
	["chat-run-panel--reader-unaddressed", 1280, 900],
	/* A child's own image: its row carries a digest and the reader resolves it
	   through the child-scoped attachment op (`subagents.attachment`), which the
	   story's relay stub answers with real bytes. The renderer's half of the
	   path, in a picture. */
	["chat-run-panel--reader-image", 1280, 900],
	/* A lineage of depth 3 with the pane at its 320px floor: the width the
	   breadcrumb's cap has to survive (round 2's open residual risk). */
	["chat-run-panel--reader-deep-floor", 800, 700],
	/* The result, in the two states the reader can be in when it is on the wire:
	   `reader-result-inline` paints it where the conversation is on disk (the
	   page's own last row, with a foot that says nothing), and
	   `reader-result-preview` paints the bounded, honestly-labelled preview the
	   reader keeps for the states that have no conversation at all. Taken as a
	   pair because the defect they settle was one block growing over the pane:
	   the same long result once WITH something to push against and once without. */
	["chat-run-panel--reader-result-inline", 1280, 900],
	["chat-run-panel--reader-result-preview", 1280, 900],
	/* The two states round 1's reviews could not photograph, both of them about
	   what the foot must NOT paint. `reader-cancelled-before-start` is the parked
	   cancel whose `result_text` is the runtime's own state stamp — the state the
	   preview used to claim as a shortened result, now carried as the row's state
	   word with an empty foot, and a frame is the only evidence for an absence.
	   `reader-result-preview-floor` is the preview at the pane's declared 320px
	   floor, where the honesty line wraps and the box shows about two lines; 800x700
	   for the same reason the three floor frames above use it (design round 1, D3
	   and D4). */
	["chat-run-panel--reader-cancelled-before-start", 1280, 900],
	["chat-run-panel--reader-result-preview-floor", 800, 700],
	/* The preview's THIRD branch, and the one whose evidence was markup only until
	   round 2: a value the wire left WHOLE (under its bound, no clip marker) over a
	   page with no conversation, where the label drops to `Result` and the
	   shortening sentence is not printed at all. Design round 2's D2 and QA round
	   2's Q2 both asked for these pixels, because a frame-only reviewer could see
	   the two cut-value states and neither of the two ways the honesty rule can
	   invert. */
	["chat-run-panel--reader-result-whole", 1280, 900],
	/* The two EXITS from a reader, which are the one kind of state this set can
	   photograph and a keyboard walk could not: the press moves the TREE.
	   `back-to-roster` is where the defect was and is the after half of the pair
	   whose before half is `docs/evidence/run-panel-back-before/` (a supplementary
	   set, declared in the manifest, captured from `origin/main`'s own
	   `run-panel.tsx` with this story). `back-pop` is the rule that did NOT change -
	   one level up while there is a level to pop - and `close-from-reader` is the
	   control that still closes the pane, from the same state, in the same bar.
	   All three drive themselves; see the stories' own note for why the rig cannot
	   press one control after another. */
	["chat-run-panel--back-to-roster", 1280, 900],
	["chat-run-panel--back-pop", 1280, 900],
	["chat-run-panel--close-from-reader", 1280, 900],

	/* A conversation image, expanded. The operator's report was that a `read` row's
	   screenshot could not be read at the ceiling the transcript gives a picture,
	   and that on a canonical row clicking one did nothing at all. Three states:
	   `in-thread` is what the press acts on, `expanded` is the overlay with the app
	   still visible behind its scrim, and `expanded-small-image` is the SIZE RULE —
	   a 240x180 picture offered nearly the whole viewport stays 240x180, where a
	   fit-to-viewport rule would smear it. That last frame is sized to itself for
	   the reason the notification states are: the scrim covers the whole viewport,
	   so at 1280x900 the frame would be one colour over `check-evidence`'s
	   uniformity ceiling and a picture of nothing. `expanded` and
	   `expanded-small-image` reach the overlay by pressing the picture; `in-thread`
	   is the at-rest state that press acts on, and the story's own note says so.
	   (Review round 3, R3-5: this said "the first three", which counted the state
	   the press acts on among the states the press produces.) */
	["chat-image-expand--in-thread", 1280, 900],
	["chat-image-expand--expanded", 1280, 900, { press: IMAGE_EXPAND_PICTURE }],
	[
		"chat-image-expand--expanded-small-image",
		640,
		420,
		{ press: IMAGE_EXPAND_PICTURE },
	],
	/* THE ROUND-1 REVIEW'S SETS (design D1-3/D1-4/D1-5, review R1-1, UX U1-1, QA
	   Q-3/Q-5), and why each is a tuple rather than a story. `expanded-small-window`
	   is the STORY `expanded` at the smallest shape the app enforces (800x760, the
	   floor UX round 1 measured on the built app) — the same surface, one window
	   smaller. The two new aspect stories photograph what design D1-3 could only
	   reach by arithmetic: a picture at the viewport's own aspect, whose corner lands
	   as close to the close button as the geometry allows, and the phone-aspect
	   capture the same file's sizing note names as a real input. `expanded-failed`
	   carries its own latch — the story withholds the shutter until the failure copy
	   is painted, so a frame of an overlay whose picture merely had not decoded yet
	   cannot ship. `legacy` is ONE story the rig drives FOUR ways, because the four
	   frames are one surface in four states: at rest, under a real pointer, focused
	   by real Tab presses, and then ACTIVATED by Enter, whose capture fails if the
	   menu's items never appear — the keyboard half of review R1-1, in the engine
	   the finding is about. */
	[
		"chat-image-expand--expanded-near-viewport",
		1280,
		900,
		{ press: IMAGE_EXPAND_PICTURE },
	],
	[
		"chat-image-expand--expanded-portrait",
		1280,
		900,
		{ press: IMAGE_EXPAND_PICTURE },
	],
	/* NOT press-driven, and that is the state's own reason rather than an oversight:
	   the transcript's copy of a picture that failed to decode is `BrokenAttachment`
	   and not a button, so no press can reach this overlay — the story mounts it and
	   holds the shutter until the failure copy paints. Its close button therefore
	   carries the same `:focus-visible` artifact the other five no longer do; the
	   README names it per frame rather than leaving a reader to guess. */
	["chat-image-expand--expanded-failed", 1280, 900],
	[
		"chat-image-expand--expanded",
		800,
		760,
		{ dir: "expanded-small-window", press: IMAGE_EXPAND_PICTURE },
	],
	["chat-image-expand--legacy", 1280, 900],
	[
		"chat-image-expand--legacy",
		1280,
		900,
		/*
		 * `hoverSettleMs` because the reveal is a real transition, not a class
		 * swap: the control fades in over `duration-fast`, so the shutter waits for
		 * the fade instead of trusting that it landed after it. On this machine the
		 * frame came out complete either way — the trigger's brightest pixel reads
		 * `inkMuted` (measured 179,175,170 against the palette's `#b5afa2`), which is
		 * the ghost glyph at full opacity — and the wait is kept so a slower machine
		 * cannot photograph a half-faded control.
		 */
		{ dir: "legacy-hovered", hover: IMAGE_EXPAND_PICTURE, hoverSettleMs: 400 },
	],
	[
		"chat-image-expand--legacy",
		1280,
		900,
		{ dir: "legacy-tabbed", tabTo: IMAGE_EXPAND_FILE_ACTIONS },
	],
	[
		"chat-image-expand--legacy",
		1280,
		900,
		{
			dir: "legacy-tabbed-open",
			tabTo: IMAGE_EXPAND_FILE_ACTIONS,
			pressKey: { key: "Enter", reveals: '[role="menu"]' },
		},
	],
	/*
	 * THE IMAGE ACTION MENUS (`image-actions.stories.tsx`), the operator's ask of
	 * 2026-10-11: hovering a picture offers its actions — open file location,
	 * open in OS, open in canvas, copy to clipboard and the siblings. The kinds
	 * are the point of the set: a durable digest (the shape that had NO menu at
	 * all before this change), an inline `data:` payload, a path-backed legacy
	 * attachment, a condensed-strip thumbnail and a markdown image. Each state
	 * is taken twice over — at rest and with the menu REVEALED under a real
	 * pointer (CDP `Input.dispatchMouseEvent`, the instrument the
	 * chat-canonical-links set established) — and the open-menu tuples press
	 * the trigger and assert the items are IN the DOM (`expectPresent`), so a
	 * frame cannot ship of a menu that never opened. The canvas-viewer states
	 * need no hover: its chrome controls are always visible, so its open tuple
	 * presses directly. The trigger is reached through the picture because it
	 * does not exist to a pointer until the picture is hovered — the measured
	 * reveal `image-attachment.tsx`'s wrapper carries.
	 */
	["chat-image-actions--canonical-durable", 900, 480, { dir: "durable" }],
	[
		"chat-image-actions--canonical-durable",
		900,
		480,
		{
			dir: "durable-hover",
			hover: '[data-shot="durable"] img',
			hoverSettleMs: 400,
		},
	],
	[
		"chat-image-actions--canonical-durable",
		900,
		480,
		{
			dir: "durable-menu-open",
			hoverChain: ['[data-shot="durable"] img', IMAGE_ACTIONS_TRIGGER],
			hoverChainSettleMs: 500,
			press: IMAGE_ACTIONS_TRIGGER,
			pressSettleMs: 400,
			expectPresent: '[role="menuitem"]',
		},
	],
	[
		"chat-image-actions--canonical-live",
		900,
		480,
		{ dir: "live-hover", hover: '[data-shot="live"] img', hoverSettleMs: 400 },
	],
	[
		"chat-image-actions--legacy",
		900,
		480,
		{
			dir: "legacy-hover",
			hover: '[data-shot="legacy"] img',
			hoverSettleMs: 400,
		},
	],
	[
		"chat-image-actions--legacy",
		900,
		480,
		{
			dir: "legacy-menu-open",
			hoverChain: ['[data-shot="legacy"] img', IMAGE_ACTIONS_TRIGGER],
			hoverChainSettleMs: 500,
			press: IMAGE_ACTIONS_TRIGGER,
			pressSettleMs: 400,
			expectPresent: '[role="menuitem"]',
		},
	],
	[
		"chat-image-actions--thumbnail",
		900,
		300,
		{
			dir: "thumbnail-hover",
			hover: '[data-shot="thumbnail"] li:nth-child(2) img',
			hoverSettleMs: 400,
		},
	],
	[
		"chat-image-actions--thumbnail",
		900,
		300,
		{
			dir: "thumbnail-menu-open",
			hoverChain: [
				'[data-shot="thumbnail"] li:nth-child(2) img',
				'[data-shot="thumbnail"] li:nth-child(2) button[aria-label^="Actions for"]',
			],
			hoverChainSettleMs: 500,
			press:
				'[data-shot="thumbnail"] li:nth-child(2) button[aria-label^="Actions for"]',
			pressSettleMs: 400,
			expectPresent: '[role="menuitem"]',
		},
	],
	[
		"chat-image-actions--markdown",
		900,
		480,
		{
			dir: "markdown-hover",
			hover: '[data-shot="markdown"] img',
			hoverSettleMs: 400,
		},
	],
	[
		"chat-image-actions--markdown",
		900,
		480,
		{
			dir: "markdown-menu-open",
			hoverChain: ['[data-shot="markdown"] img', IMAGE_ACTIONS_TRIGGER],
			hoverChainSettleMs: 500,
			press: IMAGE_ACTIONS_TRIGGER,
			pressSettleMs: 400,
			expectPresent: '[role="menuitem"]',
		},
	],
	["chat-image-actions--canvas-viewer", 900, 520, { dir: "canvas-viewer" }],
	[
		"chat-image-actions--canvas-viewer",
		900,
		520,
		{
			dir: "canvas-menu-open",
			press: IMAGE_ACTIONS_TRIGGER,
			pressSettleMs: 400,
			expectPresent: '[role="menuitem"]',
		},
	],
	/* The MCP section, whose states a live session cannot produce on demand: an
	   expired grant, a dead process, a word from a runtime this build has not been
	   taught, and the cold payload of a session with no runtime. */
	["chat-run-panel--mcp-all-connected", 1280, 700],
	["chat-run-panel--mcp-auth-required-closed", 460, 220],
	["chat-run-panel--mcp-auth-required", 1280, 700],
	["chat-run-panel--mcp-disconnected", 1280, 700],
	["chat-run-panel--mcp-unknown-status", 1280, 700],
	["chat-run-panel--mcp-cold", 1280, 700],
	["chat-run-panel--mcp-connecting", 1280, 700],
	/* The dot's whole discipline for the MCP ledger, driven through the real
	   trigger: the two frames below are the halves a single state cannot show —
	   the acknowledgement HOLDING once the pane closes, and the re-arm after the
	   server healed and broke again. Header-only, because both end with the pane
	   shut; the story holds the shutter until the sequence has arrived. */
	["chat-run-panel--mcp-dot-ack-acknowledged", 460, 220],
	["chat-run-panel--mcp-dot-ack", 460, 220],
	/* The remedy as a CONTROL, which is the change to § 7.2 (§ 4 of the design brief). The row's own frames
	   above show it at rest (a link where the sentence used to be, and the words
	   that survive on the states this surface cannot act on); these show the four
	   states a press produces, and all four come from the FIXTURE's `operations`
	   rather than from a handler, because that is where the row reads them. */
	["chat-run-panel--mcp-grant-running", 1280, 700],
	["chat-run-panel--mcp-grant-failed", 1280, 700],
	["chat-run-panel--mcp-grant-cancelled-removed", 1280, 700],
	/* One grant per session: the second problem row's control is disabled, in
	   colour rather than opacity. */
	["chat-run-panel--mcp-grant-locked", 1280, 700],
	/* The dialog, opened by clicking the row's own link and held until it is on
	   screen. Both consequences are in the copy because both are facts the reader
	   would otherwise discover afterwards. */
	["chat-run-panel--mcp-grant-confirm", 1280, 700],
	/* The key remedy, for a server whose transport cannot complete a browser
	   sign-in: the three decisions a payload makes (a stdio `env` name, an http
	   header name with OAuth refused, nothing declared) in one frame, and the
	   popout opened by the same click convention. The fields are the payload's own
	   declared names, never a value. */
	["chat-run-panel--mcp-key-auth", 1280, 700],
	["chat-run-panel--mcp-key-popout", 1280, 700],
	/* The settled-op state, which is where a remedy can vanish: two operations the
	   backend finished earlier in the session beside servers that are problems
	   again. Round 1's finding 1 was that this path blanked the row. */
	["chat-run-panel--mcp-grant-settled", 1280, 700],
	/* § 8's 64px shape: a grant line AND the runtime's own diagnosis under it. */
	["chat-run-panel--mcp-grant-failed-diagnosis", 1280, 700],
	/* The remedy link's hover ground and its `:focus-visible` ring. The pointer is
	   the rig's own CDP input (`{ hover }`), the same mechanism the trigger's hover
	   frames use; the ring is produced by the story, since a programmatic focus is
	   not the same thing as keyboard focus. */
	[
		"chat-run-panel--mcp-remedy-hover",
		1280,
		700,
		{ hover: '[data-mcp-remedy="grant"]' },
	],
	["chat-run-panel--mcp-remedy-focus", 1280, 700],
	/* The two dialog states a click cannot reach: the write in flight, and the
	   reconnect that came back without the credential taking. Captured at the size
	   of the dialog in its window rather than at the pane's, because the dialog is
	   portal-rendered and viewport-fixed (`check-evidence`'s uniformity ceiling is
	   the other half of the number). */
	["chat-run-panel--mcp-key-saving", 900, 620],
	["chat-run-panel--mcp-key-error", 900, 620],
	/* The pane's 320px floor with the longest action line it can hold. Round 1's D5
	   measured `Sign-in cancelled` + the credential sentence + `Try again` at 369px
	   in the 375px column a 420px pane gives, so the floor is where it has to wrap
	   rather than ellipsise. 800x700 for the reason `narrow-800` uses it: the pane
	   plus the chat column's own floor. */
	["chat-run-panel--mcp-floor-320", 800, 700],
	/* The window floor, and the two gated surfaces in one frame pair. */
	["chat-run-panel--narrow-800", 800, 700],
	["chat-run-panel--capability-absent", 1280, 700],
	/* The pane's two animated glyphs with motion reduced: the running child's
	   spinner and the MCP `connecting` mark. */
	["chat-run-panel--reduced-motion", 1280, 700, { reducedMotion: true }],
	/* The JOBS section, which is the pane's third live list: two running tool rows
	   and one settled row that is on the wire and deliberately not drawn, with a
	   child above them. The pair with `jobs-only` is the difference `openJobs`
	   makes — one section and its rows, or a quiet line. */
	["chat-run-panel--jobs-in-flight", 1280, 700],
	["chat-run-panel--jobs-only", 1280, 700],
	/*
	 * The VIDEO job family and its cancel (the video phase's post-turn rail):
	 * the family at rest — the control on the video row, none on the shell row
	 * beside it — then the control under the pointer and the keyboard, the
	 * placed confirmation, the engine's refusal sentence, and the write's
	 * in-flight hold. The flow cells hold their own shutter until the state
	 * lands (real presses against stub controls), and the hover goes through
	 * the rig's real pointer.
	 */
	["chat-run-panel--video-job-row", 1280, 820],
	[
		"chat-run-panel--video-job-cancel-hover",
		1280,
		820,
		{ hover: '[data-job-cancel="job-video"]', hoverSettleMs: 400 },
	],
	["chat-run-panel--video-job-cancel-focus", 1280, 820],
	["chat-run-panel--video-job-cancel-confirm", 1280, 820],
	["chat-run-panel--video-job-cancel-refused", 1280, 820],
	["chat-run-panel--video-job-cancel-busy", 1280, 820],
	/* The Wakes section (`docs/composer-wakes.md`) — the pane's fifth, and the one
	   surface that answers "is this session armed, and what will it fire". One band
	   is a schedule alone (the state nothing in the app could show before), one the
	   three cadences published OUT of due order (the ordering claim, which a fixture
	   in due order would hide), one the cap and its marker at a full scheduler's
	   nine schedules, one a prompt longer than its row, one the pane's 320px floor
	   where the due label is the longest first line any section draws, and one the
	   pair with the plan that most real sessions are in. */
	["chat-run-panel--wakes-only", 1280, 700],
	["chat-run-panel--wakes-recurring", 1280, 820],
	["chat-run-panel--wakes-many", 1280, 820],
	["chat-run-panel--wake-long-message", 1280, 700],
	["chat-run-panel--wakes-and-plan", 1280, 820],
	["chat-run-panel--wakes-floor-320", 1280, 700],
	/* The MONITORS section (the monitor design doc § 12's desktop row) — the Wakes
	   section's sibling and the session's second standing-fact list: something
	   being WATCHED on an interval rather than scheduled to fire. The block
	   mirrors the wakes one so the two lists can be read side by side: one watch
	   alone, the health vocabulary (live, mid-ladder, and parked by the failure
	   ladder — the state ink the wakes rows deliberately lack), the cap and its
	   marker one past the arm path's own eight, a description longer than its
	   row, the pair with the wakes (`wakes-and-plan`'s sibling, in the order both
	   surfaces draw: the wakes first), the pane's 320px floor, and that floor with
	   a dismissed refusal's record on it - the state design round 1's D1 collision
	   was worst in, because the record widens the action column by a further
	   ~90px on top of the plain floor's squeeze. */
	["chat-run-panel--monitors-only", 1280, 700],
	["chat-run-panel--monitors-health", 1280, 820],
	["chat-run-panel--monitors-many", 1280, 820],
	["chat-run-panel--monitor-long-description", 1280, 700],
	["chat-run-panel--monitors-and-wakes", 1280, 820],
	["chat-run-panel--monitors-floor-320", 1280, 700],
	["chat-run-panel--monitors-floor-320-refusal-record", 1280, 700],
	/*
	 * The cancel affordance's own states (the design's cancel paragraph, Unit B):
	 * the row control under the pointer, the control holding the point's
	 * `:focus-visible` ring, the confirmation the press opens, the confirmation
	 * after a refusal - the state where the dialog must stay open with the
	 * backend's own sentence - and the two records an attempt leaves on the row
	 * once its dialog is gone: the `Cancelled` settling mark a receipt buys, and
	 * the quiet `Cancel refused` note a dismissed refusal leaves (the round-1
	 * remediation's U4/U8 half). The hover goes through the rig's real pointer
	 * (the wash is a real hover state, hence `hoverSettleMs`); the refused,
	 * cancelled and refusal-record frames perform their own presses and hold the
	 * shutter until the state lands.
	 */
	[
		"chat-run-panel--monitor-cancel-hover",
		1280,
		820,
		{ hover: '[data-monitor-cancel="m1"]', hoverSettleMs: 400 },
	],
	["chat-run-panel--monitor-cancel-focus", 1280, 820],
	["chat-run-panel--monitor-cancel-confirm", 1280, 820],
	["chat-run-panel--monitor-cancel-refused", 1280, 820],
	["chat-run-panel--monitor-cancel-cancelled", 1280, 820],
	["chat-run-panel--monitor-cancel-refusal-record", 1280, 820],
	/*
	 * The WAKES section's cancel affordance (the wakes control slice), the
	 * monitors' block one list over and deliberately the same shape: the control
	 * under the pointer, the point's `:focus-visible` ring, the `Cancelled`
	 * receipt a one-press write leaves, the refusal's sentence as the row's own
	 * note (there is no card on the one-press path), the managed row with the
	 * visible lever (`/aida pause`), the chief of staff's confirmation and its
	 * refused state, and four 320px-floor frames the width budget is read off —
	 * the refused floor is the state design round 1's D1 was measured in. The
	 * one-press cells hold their own shutter until the state lands; the hover
	 * goes through the rig's real pointer.
	 */
	[
		"chat-run-panel--wake-cancel-hover",
		1280,
		820,
		{ hover: '[data-wake-cancel="w1"]', hoverSettleMs: 400 },
	],
	["chat-run-panel--wake-cancel-focus", 1280, 820],
	["chat-run-panel--wake-cancel-cancelled", 1280, 820],
	["chat-run-panel--wake-cancel-refused", 1280, 820],
	["chat-run-panel--wake-managed", 1280, 820],
	["chat-run-panel--wake-chief-confirm", 1280, 820],
	["chat-run-panel--wake-chief-refused", 1280, 820],
	["chat-run-panel--wakes-controls-floor-320", 1280, 700],
	["chat-run-panel--wakes-controls-floor-320-refused", 1280, 700],
	["chat-run-panel--wakes-controls-floor-320-managed", 1280, 700],
	["chat-run-panel--wakes-controls-floor-320-chief", 1280, 700],
	/* The trigger's activity blip: the pane is CLOSED and a child is running, so
	   the dot is drawn in `info`. Read against `trigger-idle` (nothing to say) and
	   `panel-empty` (pane open, no activity ink) — the ink switch is the whole claim
	   and a still is the only instrument for it. */
	["chat-run-panel--trigger-activity-dot", 1280, 700],
	/*
	 * Settings > Appearance: the theme picker, in the settings page's own 896px
	 * column — the surface a palette port is judged on, and the only story that
	 * renders the whole theme set at once (fifty-nine tiles, forty-one under
	 * `Dark` and eighteen under `Light`).
	 *
	 * Captured at the picker's own height rather than the 900 default: the frame
	 * IS the grid, and a viewport that clips the light group cannot answer the
	 * question the tiles exist for — whether fifty-nine palettes read as a set
	 * you can take in at a glance. The rendered column measures 1200.8px at this
	 * width; 1420 is that plus the ground the pair shares with the before frames
	 * in `docs/evidence/settings-appearance-before/`, which are taken at the
	 * same viewport so the two are a like-for-like comparison.
	 */
	["settings-appearance--gallery", 1000, 1420],
	/*
	 * Settings > Integrations: the surface `/mcp` LANDS ON, and the four states
	 * that report was about — the deep link revealing a named server, an argument
	 * that names nothing, the section's own search, and the borrow when no
	 * conversation is open.
	 *
	 * Captured at 1000x860 rather than the 1280 default because the section is drawn
	 * on the settings page's own column (`max-w-3xl`), so a wider viewport only adds
	 * ground either side of it; 860 is tall enough that the search box, the note and
	 * every row are in frame at once, which is what the search and borrow frames are
	 * about (`check-evidence`'s uniformity ceiling is the other half of the choice).
	 */
	["settings-integrations--deep-link-hit", 1000, 860],
	["settings-integrations--deep-link-verb-hit", 1000, 860],
	/* The shadowed case, which is the one frame where the resolution RULE becomes
	   visible: with a server named `login`, `/mcp login hubspo` resolves to `login`
	   and the section says so instead of landing in silence (round-1 code review,
	   finding 4). Recorded here so nobody re-shoots the frame above expecting a
	   delta: `deep-link-verb-hit` (`reauth hubspot`) is byte-identical to
	   `deep-link-hit` by DESIGN — the verb is a token that is not a server, it is
	   dropped, and a resolution that had something else to say would be the bug. */
	["settings-integrations--deep-link-verb-shadowed", 1000, 860],
	["settings-integrations--deep-link-miss", 1000, 860],
	["settings-integrations--no-session-fallback", 1000, 860],
	["settings-integrations--filtered", 1000, 860],
	["settings-integrations--filtered-empty", 1000, 860],
	["settings-integrations--no-servers", 1000, 860],

	/*
	 * Backend settings: the whole registry — 102 keys in 19 sections — which had no
	 * frame, no story and no fixture in this set until the redesign. The four states
	 * that matter most are arrival (nothing touched), all-expanded (the long scroll
	 * the complaint is about), filtered (a search that force-opens the sections it
	 * lands in and says how many rows it found) and one-section-open (a header's
	 * own geometry).
	 *
	 * 1380x900 is the app's default window and 1000x900 the step below where the
	 * settings rail collapses to its icon column, so both are swept for the
	 * arrival state; 620x900 is deliberately NARROWER than the row's own 560px
	 * column breakpoint, because the rows stack on the COLUMN and a viewport that
	 * never crosses it would photograph the layout that already worked.
	 *
	 * `all-expanded` declares 1700 rather than 900: with the advanced tier held
	 * back, every section open is ~1500px of registry, and a 900px frame of it
	 * would be a picture of the first 14 rows. `changed-rows` is the configured
	 * fixture — off-default rows, changed dots, `Use default` — and the other
	 * three are the states a reader reaches by searching, by a deep link and by a
	 * gate that is switched off.
	 *
	 * `dirty`, `saving` and `save-failed` are the SAVE MODEL, which is the half of
	 * this redesign that had no frame at all: eleven stories and 144 frames showed
	 * no draft, so "saving is no longer silent" was unit-test-only evidence (design
	 * round 1, D3). All three drive the registry's one `cascade` row through a
	 * stubbed transport that hangs and then refuses, because the cascade is also
	 * the row that used to keep claiming unsaved after a save that had landed
	 * (review round 1, M1; QA round 1, Q3) — the frame and the fix are about the
	 * same row.
	 */
	["settings-backend--arrival", 1380, 900],
	["settings-backend--arrival", 1000, 900],
	["settings-backend--all-expanded", 1380, 1700],
	["settings-backend--collapsed", 1380, 900],
	["settings-backend--one-section-open", 1380, 900],
	["settings-backend--filtered", 1380, 900],
	["settings-backend--no-results", 1380, 900],
	["settings-backend--changed-rows", 1380, 900],
	["settings-backend--read-only-and-redacted", 1380, 900],
	["settings-backend--gated-children", 1380, 900],
	["settings-backend--deep-link", 1380, 900],
	/*
	 * The registry's provider and model rows, which are the operator's report.
	 *
	 * `provider-model-rows` is the five rows at rest — `hosting` and `model_name`
	 * from the configured fixture, a placeholder on the three subagent tiers —
	 * and the two `*-list-open` frames are the feature itself: the WHOLE login
	 * registry with its credential state shown, and the model list narrowed by
	 * the hosting beside it (with the field's own stored value rescued into its
	 * own group, which is the state the configured fixture is in by itself).
	 * `catalogue-deferred` and `catalogue-unknown-credentials` are the two
	 * degradations: a per-provider failure, which is a note over a list that
	 * still has rows, and an unreadable credential store, where nothing may be
	 * badged.
	 *
	 * `provider-model-rows` is also the BEFORE frame's counterpart in
	 * `docs/evidence/settings-model-combobox/`, which carries the driver pair
	 * from the real app; these frames are the same states under a stubbed
	 * transport, which is what makes them reproducible across twelve themes.
	 */
	["settings-backend--provider-model-rows", 1380, 900],
	["settings-backend--hosting-list-open", 1380, 900],
	/*
	 * The same open list at the narrowest window the product can render
	 * (`WINDOW_MIN_WIDTH` 800, so the settings column is ~688px by the arithmetic
	 * the section's own stories record). The design checklist asks for exactly
	 * this frame - a popover anchored to a 384px field must not overflow the
	 * window - and the only narrow frame before it was a 620px column, which is
	 * below the app's own minimum (design round 1, D5.2).
	 */
	["settings-backend--hosting-list-open", 800, 900],
	["settings-backend--model-list-open", 1380, 900],
	["settings-backend--catalogue-partial", 1380, 900],
	["settings-backend--catalogue-in-flight", 1380, 900],
	["settings-backend--catalogue-unknown-credentials", 1380, 900],
	["settings-backend--dirty", 1380, 900],
	["settings-backend--saving", 1380, 900],
	["settings-backend--save-failed", 1380, 900],
	["settings-backend--narrow", 620, 900],
	/*
	 * The settings page's own search (issue #1492): the field's resting state
	 * with its panel open, results, the no-result answer, and the narrow-width
	 * pressure case. No dark twin is listed — these stories take no theme of
	 * their own, so the sweep photographs each row once per theme (design D4).
	 *
	 * Added on the reviewer's finding (design round 1, D3): without these rows
	 * this round's frames could only be produced from a patched copy of this
	 * file, which is not evidence a later round can regenerate.
	 */
	["settings-search--idle", 1380, 900],
	["settings-search--results", 1380, 900],
	["settings-search--no-results", 1380, 900],
	["settings-search--long-query", 420, 900],
	/*
	 * And the control those rows are built on, which had never been photographed
	 * in ANY theme or state before this change — its own story was in no row of
	 * this table since it was written. It arrives in `ui/` with the frames it
	 * never had, including the one that is the whole feature: the list OPEN.
	 *
	 * `open-grouped` is the whole registry as the component sees it, headings and
	 * all; `open-filtered` is a query narrowing model rows by their selector;
	 * `no-matches` is the message that must not read as an error; and
	 * `unknown-value` is a stored value no listing contains, which must render
	 * rather than blank — with the clear affordance, which only exists on a field
	 * that is set.
	 */
	["settings-model-combobox--labelled", 560, 240],
	["settings-model-combobox--chrome-less", 560, 200],
	["settings-model-combobox--open-grouped", 560, 420],
	["settings-model-combobox--open-filtered", 560, 420],
	["settings-model-combobox--no-matches", 560, 300],
	["settings-model-combobox--unknown-value", 560, 240],
	["settings-model-combobox--active-row", 560, 460],
	["settings-model-combobox--loading", 560, 240],
	["settings-model-combobox--scoped-notice", 560, 300],
	["settings-model-combobox--unresolved-scope", 560, 300],
	["settings-model-combobox--disabled", 560, 240],
	/*
	 * Settings -> Speech voicing, the group `speech-section.stories.tsx` exists to
	 * photograph: WHICH rung of the text-to-speech cascade would serve this
	 * machine, WHY the rungs above it did not, and WHAT to do when none can. Five
	 * states, because each is a claim a single frame cannot carry - and two of
	 * them (`stored-provider-key`, `nothing-available`) are the pair a sign-in
	 * notice gets wrong: a cascade that serves through a STORED provider key with
	 * no Radient session at all, against one that can speak through nothing.
	 *
	 * The five live on ONE story, so each names its own `dir` under the set: the
	 * state is the label a reader follows, and `--dirs=` can re-shoot one of them
	 * without re-taking the rest.
	 *
	 * THE PAGE THESE STATES SIT ON HAS NO ROW, deliberately, and it is a finding
	 * rather than an omission. `shell-app-shell--settings` does not render on this
	 * tree: its story frame draws `SidebarNavigation` outside `ChatLayout`, which
	 * throws `useSidebarFrame: the sidebar must be rendered inside ChatLayout`.
	 * Composing the page the way `app.tsx` does instead (a temporary story, never
	 * committed) gets past that and then holds: `SettingsPage` never passes its
	 * own early return under the story's fixture, so the rig's shutter times out at
	 * its 60s bound and the only frame that surface can produce is a skeleton.
	 * The committed `shell-app-shell/settings/` frame is exactly that - a rail and
	 * an empty ground, captured before 2026-09-24's `feat(chat): one sidebar` - so
	 * there is no before/after page pair to be had until the story is repaired.
	 * `docs/evidence/settings-speech/README.md` carries both measurements.
	 *
	 * The section is captured at 1024 wide because it is a `max-w-4xl` (896px)
	 * settings section in its own ground - the page's own content column - and at
	 * 640 tall because the rig grows the viewport to the rendered height: 640 is a
	 * floor, not a crop. (The story mounted at `max-w-3xl` until design review
	 * round 1, D3, which is a width the settings page never renders.)
	 */
	["settings-speech--radient-pass", 1024, 640, { dir: "radient-pass" }],
	[
		"settings-speech--stored-provider-key",
		1024,
		640,
		{ dir: "stored-provider-key" },
	],
	[
		"settings-speech--nothing-available",
		1024,
		640,
		{ dir: "nothing-available" },
	],
	["settings-speech--backend-older", 1024, 640, { dir: "backend-older" }],
	["settings-speech--unreadable", 1024, 640, { dir: "unreadable" }],
	/*
	 * Settings -> Keyboard shortcuts (issue #928): the six registry rows, the
	 * recorder's states and the Reset affordance. Five states, because each is a
	 * claim one frame cannot carry — the default/unbound mix, populated
	 * overrides, the recording focus, a REAL refusal (the story's play presses
	 * the canvas chord at the console field) and the cleared row after a REAL
	 * Reset press. Captured at 1024x640 like the settings-speech set beside it:
	 * the section is one settings column in its own ground, and the rig grows
	 * the viewport to the rendered height, so 640 is a floor rather than a crop.
	 *
	 * THE REFUSED AND CLEARED FRAMES ARE REACHED, NOT STAGED: their sentences
	 * come from the shipped component handling a real keydown and a real click,
	 * and the shutter-time claims below refuse a frame where the play's outcome is
	 * missing. The keyboard rows read `Ctrl+…` here because the harness carries
	 * no window-chrome facts — the display tables' shared fallback, exactly as
	 * the mini view's own stories read it.
	 *
	 * EVERY CLAIM BELOW POLLS FOR THE DRAWN STORY (`pollMs` 30000; precedent the
	 * rail host's 3000, sized up because these mounts are heavier): the settings
	 * section is a six-row form, and under the fleet's load the drawn state lands
	 * several seconds after navigation — a bare read beat the story mount (the
	 * design leg measured `dom_audit` scans at 0 two seconds in, 43 by eight) and
	 * refused frames that are correct a moment later. The poll is bounded, so a
	 * story that never draws still fails with the last reading.
	 */
	[
		"settings-keyboard-shortcuts--default-mix",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const consoleField = document.querySelector('input[data-shortcut-action="panel.console"]');
					if (!consoleField) return "the console row is not rendered";
					if (consoleField.value !== "Ctrl+J") return "the console field reads " + JSON.stringify(consoleField.value) + ", not its shipped default";
					const browserField = document.querySelector('input[data-shortcut-action="panel.browser"]');
					if (!browserField) return "the browser row is not rendered";
					if (browserField.value !== "No shortcut") return "an unbound row must read No shortcut, read " + JSON.stringify(browserField.value);
					return true;
				})()`,
				message:
					"the default/unbound mix shows the console's default chord and the unbound rows' No shortcut",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--overrides",
		1024,
		640,
		{
			expectPresent: 'button[aria-label="Reset Browser to its default"]',
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="panel.browser"]');
					if (!field) return "the browser row is not rendered";
					if (field.value !== "Ctrl+I") return "the overridden row reads " + JSON.stringify(field.value) + ", not the stored chord";
					return true;
				})()`,
				message:
					"a populated override is on the row and its Reset is available",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--recording",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const active = document.activeElement;
					if (!active || active.getAttribute("data-shortcut-action") !== "panel.canvas") return "the canvas field does not hold focus, so the frame is not the recording state";
					return true;
				})()`,
				message: "the recording state is the focused field",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--refused",
		1024,
		640,
		{
			/*
			 * This row has no `expect` expression of its own, so the drawn gate is
			 * ADDED rather than extended (rig repair, design leg 1): the poll waits for
			 * the story AND its play, so the `expectSentence` below reads a refusal that
			 * exists rather than racing the mount.
			 */
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="panel.console"]');
					if (!field) return "the console row is not rendered";
					const refusal = document.querySelector("output");
					if (!refusal) return "the refusal line is not rendered";
					return true;
				})()`,
				message:
					"the console row and its refusal line are drawn before the sentence is read",
			},
			expectSentence: {
				selector: "output",
				includes: "Already assigned to Open canvas.",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--cleared",
		1024,
		640,
		{
			expectGone: 'button[aria-label="Reset Browser to its default"]',
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="panel.browser"]');
					if (!field) return "the browser row is not rendered";
					if (field.value !== "No shortcut") return "the cleared row reads " + JSON.stringify(field.value) + ", not No shortcut";
					return true;
				})()`,
				message: "the cleared row is back to No shortcut with its Reset gone",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--sending-empty",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="composer.send_queue"]');
					if (!field) return "the send queue row is not rendered";
					if (field.value !== "No shortcut") return "an unbound send row must read No shortcut, read " + JSON.stringify(field.value);
					return true;
				})()`,
				message: "the Sending group shows three unbound send rows",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--sending-assigned",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="composer.send_queue"]');
					if (!field) return "the send queue row is not rendered";
					if (field.value === "No shortcut") return "the captured chord did not take";
					return true;
				})()`,
				message: "a captured primary+enter press is shown on the send row",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--sending-recording",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const active = document.activeElement;
					if (!active || active.getAttribute("data-shortcut-action") !== "composer.send_steer") return "the send steer field does not hold focus, so the frame is not the recording state";
					return true;
				})()`,
				message: "the send recording state is the focused send field",
			},
		},
	],
	[
		"settings-keyboard-shortcuts--sending-refused",
		1024,
		640,
		{
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const field = document.querySelector('input[data-shortcut-action="panel.console"]');
					if (!field) return "the console row is not rendered";
					const refusal = document.querySelector("output");
					if (!refusal) return "the refusal line is not rendered";
					return true;
				})()`,
				message:
					"the console row and its refusal line are drawn before the sentence is read",
			},
			expectSentence: {
				selector: "output",
				includes: "Reserved: sends the message from the composer.",
			},
		},
	],
	/*
	 * And the state this list deliberately does NOT carry, so the omission is a
	 * decision rather than an oversight: `no-sessions-at-all` renders ONE line (the
	 * section asked the roster and there is nothing to borrow), so it never clears
	 * the ≥8-element "prepared" count this file asserts before a shutter, and the
	 * paint guard below it would refuse a frame of one sentence on ground anyway.
	 * Both guards are right. The story stays for review and QA; the frame would be
	 * padding, so it is absent and this comment says why.
	 */
	/* `/usage`: the provider quota dialog, whose rules are a port of the TUI's
	   `usage_panel.py`. Swept for the states that cannot be produced on demand
	   live — an OAuth grant has to die, a provider has to go idle past its
	   cache TTL, a weekly window has to actually run out. 1100x760 is a
	   comfortable window for the `wide` dialog (max-w-3xl = 768px) with room
	   for the scrim around it, so the frame is a picture of the dialog in its
	   ground rather than of the dialog alone.

	   `narrow` is captured at 720 because the dialog is portal-rendered and
	   viewport-fixed: a wrapper div constrains nothing, so the VIEWPORT is the
	   only thing that can produce the narrow layout. The shorter states
	   (loading, empty, error, single-provider) are captured in a viewport sized
	   to them — at 1100x760 they are mostly scrim and cross
	   `check-evidence`'s uniformity ceiling, which is that guard working. */
	["chat-usage--multi-provider", 1100, 760],
	["chat-usage--percent-only", 900, 420],
	["chat-usage--remaining-balance", 900, 400],
	/* Tall enough for all three skeleton blocks: the loading body is now
	   skeleton rows shaped like the blocks that replace them, and at 360 the
	   third one was sliced through its own card border — which is the very
	   reading ("a rendering defect, not more content below") the scroll edge
	   treatment exists to prevent, reproduced in the frame meant to show it. */
	["chat-usage--loading", 900, 470],
	/* The same open, one read later: the automatic check is out and the cached
	   rows are already up. Sized like `fetching`, its sibling in the toolbar —
	   same payload density and the same tall title-plus-tally block above it. */
	["chat-usage--checking", 1000, 560],
	["chat-usage--empty", 900, 380],
	["chat-usage--query-error", 900, 400],
	["chat-usage--fetching", 1000, 560],
	["chat-usage--stale-report", 1100, 620],
	["chat-usage--unavailable-with-last-known", 1000, 480],
	["chat-usage--reauth-required", 1000, 480],
	["chat-usage--not-reported", 1000, 480],
	/* Real-account density (eleven reports, twenty-eight windows, five
	   accounts of one provider): the one story whose body overflows its scroll
	   box, so the one that evidences the fold treatment — the 20px bottom
	   fade, the `border-control` rule under the body, and their ABSENCE on
	   every state that fits. 1100x1000 is `real-data`'s own viewport, chosen
	   for the same reason: at 1000px tall the body cap `min(60vh,520px)`
	   bottoms out at the 520px constant against ~1300px of content, so the
	   fold is deep enough that a shallow overhang cannot masquerade as it.
	   The density cannot be re-derived from the backend on demand (it needs
	   live credentials at every provider), which is exactly why it is a story:
	   the sweep can always re-take this frame. */
	["chat-usage--dense", 1100, 1000],
	["chat-usage--narrow", 720, 620],
	/* The session status strip. Captured at a viewport SIZED TO THE FRAMES for
	   the same reason the tool rows are: these are short rows in a box, and at
	   1280x900 they are mostly empty ground, which crosses `check-evidence`'s
	   uniformity ceiling. The two tooltip stories need vertical room for the
	   panel to open ABOVE the trigger, which is why they are taller than the
	   content they hold. */
	["chat-session-status-strip--states", 860, 1140],
	["chat-session-status-strip--cost-states", 860, 780],
	["chat-session-status-strip--effort-states", 860, 780],
	["chat-session-status-strip--long-model-name", 860, 420],
	["chat-session-status-strip--absolute-rungs", 860, 600],
	["chat-session-status-strip--honest-unknowns", 860, 760],
	/* The 220px column is the canvas-open floor, and the width the composer's
	   button row was already over budget at. Captured narrow, because the shed
	   order under pressure is half the design. */
	["chat-session-status-strip--collapsed-column", 340, 560],
	["chat-session-status-strip--context-tooltip", 860, 400],
	["chat-session-status-strip--tooltip-honesty", 860, 400],
	["chat-session-status-strip--cost-tooltip", 860, 400],
	/*
	 * THE CHANNEL STORIES (the cost-channels project). The tooltip frames need
	 * the vertical room of the whole breakdown: the trigger sits at the bottom
	 * of the canvas and the panel opens ABOVE it, so the declared height is what
	 * keeps every line inside the shutter. The two tooltip heights here were
	 * raised again when the breakdown round added the agent block, the source
	 * list and the note (see that block below). `channels-gated` stacks two
	 * strips and opens no tooltip, and `channels-zero-states` is a two-frame
	 * stack of the two zero chips.
	 *
	 * THE 980 WIDTH IS THE 900 FRAME PLUS ITS OWN PADDING (48 + the story's
	 * 2×8): the stories render the strip at `width={900}` because the strip's
	 * shed ladder (issue #918) hides the cost chip below a 705px content box,
	 * and the chip is what these frames exist to show. At the 860 viewport the
	 * set used through round 2 the frame's right edge was clipped; 980 shows
	 * it whole.
	 */
	["chat-session-status-strip--channels-tooltip", 980, 1080],
	["chat-session-status-strip--channels-untracked", 980, 560],
	["chat-session-status-strip--channels-gated", 980, 480],
	["chat-session-status-strip--channels-zero-states", 980, 480],
	/*
	 * The two round-3 states (design D3-1): the children parenthetical with a
	 * floored inference row — the longest clause the composition produces, so
	 * this tooltip needs its own 720 — and the
	 * dropped-row payload, whose empty row list sits beside the panel's
	 * "could not be read" sentence (the panel half is
	 * `channels-dropped-row-end`). Both are dark+light narrowed runs. */
	["chat-session-status-strip--channels-children-floored", 980, 720],
	["chat-session-status-strip--channels-dropped-row", 980, 980],
	/*
	 * THE BREAKDOWN STORIES (the spend-breakdown-hover round, design §10.3).
	 * The tooltip grew a by-agent block, a by-source list and the note line, so
	 * `channels-tooltip`'s old height no longer covered its own body (raised
	 * above, as was `channels-untracked`'s). The four new states are one frame
	 * each: a single-category session, the paygo-only pass (markers, no note),
	 * the legacy object (no breakdown/vocabulary → today's body), and the
	 * malformed breakdown (entries dropped, body standing). All are dark+light
	 * narrowed runs like the round-3 pair.
	 */
	["chat-session-status-strip--channels-single-category", 980, 720],
	["chat-session-status-strip--channels-paygo-only", 980, 900],
	["chat-session-status-strip--channels-legacy-body", 980, 760],
	["chat-session-status-strip--channels-malformed-breakdown", 980, 980],
	/*
	 * The sidebar's session-status mark, in the one place it can be photographed
	 * as a specimen: the read/unread matrix, every code beside its own name (see
	 * the note below for why the live sidebar frames are not a substitute). Added
	 * by the receipt round, whose whole visible delta is one glyph's resting state
	 * -- without a frame here, that change had no evidence anywhere.
	 *
	 * Still the specimen frame now that the sidebar HAS a story: the matrix covers
	 * every code twice at one size, where `chat-sidebar-status-feed--*` below shows
	 * three of them in their own rows, which is what a transition needs and not what
	 * a vocabulary needs.
	 *
	 * TALLER THAN IT WAS, because the story now opens with the `error`/`wedged`
	 * PAIR above the matrix: the marking change is a separation, and a separation
	 * is not visible in the fixed state it produced — the two rows have to be in
	 * the frame together. 120px is the pair's own two rows plus its rule and the
	 * gap the matrix below them keeps.
	 */
	["chat-session-status--neighbours", 860, 720],
	/*
	 * THE AMBER CLASS IN ONE COLUMN (design round 1, D4), which the set could not
	 * answer before: the four marks a reader meets in one list were legible only by
	 * cross-referencing the matrix's two columns, and the closest pair — the waves
	 * against `Pause`'s bars — never appeared together. One column, four rows, ~300px
	 * tall.
	 */
	["chat-session-status--amber-class", 520, 300],
	/*
	 * The conversation sidebar's row status, delivered by the machine-wide feed
	 * rather than by a catalogue read. THREE frames, and the pair they are half of
	 * is the claim: `chat-sidebar-status-feed-baseline/` is the same story captured
	 * from unmodified `origin/main`, where the frame type is unknown to the renderer
	 * and is ignored - so the branch's frame moves the row and the pre-change tree's
	 * does not. The width is the sidebar's own 360px column plus the readout that
	 * names the value under the pixels; the height holds three rows and the caption.
	 * Before this, the sidebar had no story at all and its frames came from live
	 * captures (`new-chat-row/`, `sidebar-new-chat/`), which cannot produce a
	 * before/after pair of one transition on two trees.
	 */
	["chat-sidebar-status-feed--gate-answered", 780, 560],
	["chat-sidebar-status-feed--gate-parked", 780, 560],
	["chat-sidebar-status-feed--completion-unseen", 780, 560],
	/*
	 * The state the operator reported, in the sidebar that draws it, with the
	 * failed row directly under it: `wedged` and `error` used to share one mark in
	 * one ink, and this frame is where the separation is visible. 600px rather than
	 * the 560 the states above take, because the readout now prints the rows'
	 * COMPOSED tooltips - the remedy clause lives only in a native `title`, which
	 * is not photographable - and the caption is a line taller for it.
	 *
	 * `expectSentence` ON THE CLAUSE, AND IT IS THE SUBJECT OF THE FRAME (review
	 * round 2's MAJOR 1, QA Q-5, UX U8). The readout fills from a 200ms poll
	 * (`chat-sidebar-status-feed.stories.tsx`), so a shutter that lands before the
	 * tick that saw the rows writes `Row tooltips: (none on screen)` - which is
	 * exactly what the fold re-captured here and what `check-evidence` could not
	 * see, because its predicate is paint plus the manifest stamps and never the
	 * content. Height was bought for that line, so the line has to be in the frame:
	 * this entry now refuses to commit one whose readout does not carry the clause.
	 */
	[
		"chat-sidebar-status-feed--wedged-owner",
		780,
		600,
		{
			/*
			 * SCOPED TO THE READOUT, because the clause is RENDERED elsewhere on the page
			 * too: the row's own `sr-only` remedy span is in the document's text whatever
			 * this paragraph says, so a document-wide search would pass on
			 * `(none on screen)` - which is exactly how a subject-less frame got committed
			 * here once. The subject of this frame is the READOUT LINE, and the gate names
			 * it.
			 */
			expectSentence: {
				selector: "[data-readout-titles]",
				includes: "/stop if it stays silent",
			},
		},
	],
	/*
	 * A row re-filing INSIDE its section (local-operator #1224's renderer half).
	 * Five states rather than five transitions: the same four-row roster once with
	 * the completed row still in the working band (`completion-in-place`, which IS
	 * the operator's report) and once with it leading the list after the catalogue
	 * frame and the reordered read (`completion-reordered`), a completed block that
	 * is already two rows deep, the same row re-filing again when the completion is
	 * READ, and the overflowing list, where the viewport rather than the row is the
	 * subject. The last one is taller on purpose: the panel is a window onto a list
	 * it cannot hold, which is the state the scroll container is asked about, and
	 * the height is the one its own content produces so the rig measures the layout
	 * the frame is shot at rather than a shorter one beside it.
	 */
	["chat-sidebar-status-feed--completion-in-place", 780, 660],
	["chat-sidebar-status-feed--completion-reordered", 780, 660],
	/*
	 * The completion that moves the row's TIME BIN: same shape as the two above,
	 * with the frames a finished turn always publishes and no `catalogue` frame
	 * at all - the half the base tree's client could not act on.
	 */
	["chat-sidebar-status-feed--completion-moves-bin", 780, 660],
	["chat-sidebar-status-feed--completion-second-in-band", 780, 660],
	["chat-sidebar-status-feed--completion-acknowledged", 780, 660],
	["chat-sidebar-status-feed--completion-reordered-offscreen", 780, 660],
	/*
	 * A ROW'S TITLE BOX, ON A TITLE THAT REACHES IT (design round 1, D1 of the
	 * per-row mark's removal). The other states in this set have titles short
	 * enough that the 28px the deleted mark reserved is invisible in them: the
	 * width claim had no frame, and the only artifact that ever stated it - the
	 * deleted `browser-conversation-mark--slot-cost` specimen - went with the
	 * control. This state is one row whose title truncates at this panel's own
	 * width, so the box's own edge is what the frame is about; its before half is
	 * `chat-sidebar-browser-mark-baseline/truncating-title/`, the same story on
	 * unmodified `origin/main` at `10926b782`, where the same title truncates 28px
	 * earlier because the mark's slot sat between the title and the row's end.
	 */
	["chat-sidebar-status-feed--truncating-title", 780, 560],
	/*
	 * The bulk read receipt, on the same real tree: the pile of unacknowledged
	 * completions the operator reported, the PARTIAL clear (the backend refuses a
	 * superseded token per item, and the receipt names the row that stays unread),
	 * and the fully cleared pile with the control gone.
	 *
	 * The five negatives are the states the control must NOT appear in: an older
	 * backend that does not advertise `completion_ack_bulk`, a catalogue read
	 * that never answers, one that failed, an empty list, and the operator's own
	 * report — rows still carrying `unseen` whose live state (busy, a parked gate,
	 * not answering) has taken the row over, so nothing on screen is drawing a
	 * mark and there is nothing for the control to clear. Each is an absence
	 * claim, which is why each frame carries the readout line that states it in
	 * words beside the panel.
	 *
	 * Sized at 600 rather than the siblings' 560: the readout below the panel
	 * carries two more lines (the frame tally and the control's own state), and a
	 * clipped caption is a claim a reviewer cannot read.
	 */
	["chat-sidebar-status-feed--mark-all-read-pile", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-unseen-without-mark", 780, 600],
	/*
	 * The other half of the count: the marks it KEEPS. Sized with its siblings so the
	 * two are readable side by side, and registered here because a story with no entry
	 * is a story no sweep visits (design D3).
	 */
	["chat-sidebar-status-feed--mark-all-read-mixed-marks", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-partly-read", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-cleared", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-unsupported", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-loading", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-failed", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-empty", 780, 600],
	/*
	 * The states a single 360px width cannot photograph, all three asked for by
	 * design round 1: the header row at the app's own clamps (`chat-layout.tsx`
	 * allows 240-360, 280 is the default preference), where the action's label
	 * sheds so the group's own name never breaks (D1, the round's blocker); and
	 * the interval between the click and the receipt, which is the only progress
	 * cue an irreversible write has (D4).
	 *
	 * 280 and 240 are the panel widths, so the frame is the panel plus the 420px
	 * readout beside it — 720 and 680 — and the header row inside them measures
	 * 271px and 223px.
	 */
	["chat-sidebar-status-feed--mark-all-read-narrow-default", 720, 600],
	["chat-sidebar-status-feed--mark-all-read-narrow-minimum", 680, 600],
	/*
	 * The one surface the `chat-session-status--neighbours` matrix above cannot
	 * draw, and the reason these two rows exist beside it: that story is a column
	 * of glyph-and-label pairs, so it answers "which mark" and nothing about a ROW
	 * - a truncated title, the trailing statement's slot, or the mark column's
	 * fixed position. The delegating arm is a row state, so design round 1's D4
	 * asked for the row itself, at the same two panel widths the narrow pair above
	 * uses and for the same reason: 280 is the default panel and 240 is the floor
	 * `ui-preferences-store.ts` clamps to, and the floor is where a long title is
	 * truncated hardest - the state a reader could mistake for the mark moving.
	 *
	 * Both draw ONE roster (the story file builds it once, so the pair differs by
	 * the viewport and nothing else), and it places `busy`, an unread completion
	 * and an `attached` row around the delegating rows on purpose: those are the
	 * neighbours a reader has to tell this mark apart from in the same slot.
	 */
	["chat-sidebar-status-feed--delegating-row-default", 720, 660],
	["chat-sidebar-status-feed--delegating-row-minimum", 680, 660],
	/*
	 * The rows that OWN subagents while the primary mark says something else
	 * (the operator's report, 2026-09-29). Same pair of widths and the same
	 * reason the delegating pair above carries them: the second frame is the
	 * 240px floor `ui-preferences-store.ts` clamps to, where the longest title is
	 * truncated hardest and the new mark has the least room beside it.
	 *
	 * The roster deliberately includes the delegating arm's own row as its last
	 * entry - the one state whose primary mark already IS the subagent mark - so
	 * the frames answer the question a reader will have about it (why is there no
	 * second glyph there) on the same surface, rather than in prose alone.
	 */
	["chat-sidebar-status-feed--subagent-rows-running", 720, 660],
	["chat-sidebar-status-feed--subagent-rows-running-minimum", 680, 660],
	["chat-sidebar-status-feed--subagent-rows-resting", 720, 980],
	["chat-sidebar-status-feed--subagent-rows-resting-minimum", 680, 980],
	/*
	 * THE OTHER STORY THAT CAN SILENTLY NO-OP (review round 2's MINOR). Its
	 * subject is a SELECTED row, and "selected" is a prop the story passes rather
	 * than a state the row reaches on its own - so a story that spelled that prop
	 * wrong would photograph two resting rows and still look like evidence. The
	 * guard is the row's own hook: `data-chat-row` is the attribute every harness
	 * addresses a row by, and `aria-current="page"` is what the current row
	 * carries (`chat-sidebar.tsx`: `aria-current={current ? "page" : undefined}`).
	 *
	 * IT EARNED ITS KEEP IMMEDIATELY: the story was passing `session/<id>` while
	 * the row compares `selectedConversation` (through `currentSessionRowId`
	 * when no draft is active) against `row.session_id`, i.e. the BARE
	 * id the app passes (`sidebar-navigation.tsx`), so no row was ever current -
	 * the frame claimed the operator's own case and drew two resting rows. The
	 * story passes the bare id now, and this entry is what keeps that true.
	 */
	[
		"chat-sidebar-status-feed--subagent-selected-row",
		720,
		660,
		{ expectPresent: '[data-chat-row][aria-current="page"]' },
	],
	/*
	 * `expectPresent` IS THE GUARD THIS STORY OWED (QA round 1, Q-1). Its first
	 * version typed no query at all - the play's label lookup matched two elements
	 * and died - so the rig photographed the unarchived twin and wrote the frame
	 * without complaint. The selector is the row's own archive attribute, so the
	 * rig now refuses to write these frames unless an archived row is on screen.
	 */
	[
		"chat-sidebar-status-feed--subagent-archived-row",
		720,
		660,
		{ expectPresent: '[data-session-archived="true"]' },
	],
	/*
	 * The pile scrolled to the bottom of its own box: the frame that proves the
	 * header row is STICKY, since at rest a sticky row and a static one are the
	 * same pixels and the defect design D2 found (the control 632px above the
	 * marks it clears) exists only past the first screenful.
	 */
	["chat-sidebar-status-feed--mark-all-read-scrolled", 780, 600],
	/*
	 * The filter case (agent review R4): one unread mark on screen, the store's
	 * forty behind it, and no control — the frame that shows the scope being
	 * withheld rather than silently narrowed.
	 */
	["chat-sidebar-status-feed--mark-all-read-filtered", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-in-flight", 780, 600],
	["chat-sidebar-status-feed--mark-all-read-refused", 780, 600],
	/*
	 * The sidebar's CURRENT ROW, and the caps beside it on that row.
	 *
	 * Two surfaces, and both are the row the reader is on: a conversation row
	 * wearing the selection ground, and the New chat row wearing it with its `⌘`
	 * and `N` caps on top — the one state where the caps used to need a
	 * caller-supplied outline to be visible at all, because the cap's fill and
	 * the row's ground were the same `sunken` role. The box is the panel's own
	 * column plus the caption that names the state, the same shape its sibling
	 * above uses.
	 *
	 * `scripts/chat-sidebar-selection.test.mjs` resolves the class expressions
	 * this pair is about, and a green assertion there says the merge is right —
	 * not that the panel READS as marked, which is what a frame is for. The
	 * before halves are `chat-sidebar-current-row-baseline/` (unmodified
	 * `origin/main`, same story, same viewports) for the ground and
	 * `command-palette-commandpalette-baseline/` for the caps on the palette's
	 * own footer, which was the other spelling of a key.
	 */
	["chat-sidebar-current-row--selected-row", 780, 560],
	["chat-sidebar-current-row--new-chat-row-current", 780, 560],
	/*
	 * The two arrangements where the mark is drawn on an ink no other state here
	 * reaches, added in round 2's remediation (design round 1, D5; QA's N3 and
	 * N6): a row carrying a `· lopdev` BINDING inside a current row — `ink-muted`
	 * on `highlight`, the ink the floors are measured for, and the case in the
	 * operator's own screenshot — and a NESTED row under its agent, which is the
	 * one place the mark is drawn at the row's own inset inside a disclosure.
	 * Before these two, every fixture row was unbound and top-level, so both were
	 * assertions in `pnpm check-themes` and in no frame at all.
	 */
	["chat-sidebar-current-row--bound-row-current", 780, 560],
	/*
	 * THE TEAM MARK ON A SELECTED ROW (design round 1, D5), and it is the one frame
	 * of this component's own contract nobody had looked at: the mark's plate is
	 * `sunken`, the selected row paints `rowSelected`, and in `localOperatorLight`
	 * those two are 1.005:1 apart - the mark is carried by its 1px edge alone. The
	 * `bound-row-current` entry above cannot reach it, because that row binds an
	 * AGENT and an agent binding stays text; this story binds a TEAM, which is what
	 * puts a mark in the trailing slot. Shoot it in the light palette as well as the
	 * sweep's own (`--themes=localOperatorLight,localOperatorDark`) - the pairing is
	 * tightest there.
	 */
	["chat-sidebar-current-row--team-bound-row-current", 780, 560],
	["chat-sidebar-current-row--nested-row-current", 780, 560],
	/*
	 * The SAME story with a real pointer on the neighbour row ABOVE the current
	 * one, because the pair it produces is a state a still at rest cannot hold:
	 * a hover is browser state, so the rig moves a real pointer through the input
	 * pipeline (`hover`, the option the trigger-hover frames already use) and
	 * shuts the shutter with the pointer still there.
	 *
	 * `data-chat-row` marks the ROW'S BUTTON, and since design R2 (folded in from
	 * `main`) that button sits inside the row's own wrapper beside the browser mark,
	 * so the wrapper is the element with a sibling row and the button is taken
	 * inside it. The previous spelling —
	 * `[data-chat-row]:has(+ [data-chat-row][aria-current="page"])` — described the
	 * pre-R2 flat list and matched NOTHING at this head, which the rig reports
	 * rather than photographing the resting state; it is written down here because a
	 * hover frame's provenance is the selector that found it. The row above the
	 * current one is still "Migrate the deploy script" while "Quarterly revenue
	 * model" is current: the story's roster is newest-first and its third row is the
	 * selected conversation. That is the pair design round 1's D1 is measured on and
	 * the one a reader needs to judge the hierarchy: the current row paints
	 * `highlight` and the row under the pointer paints `elevated`, and whether the
	 * persistent mark still outranks the transient one is a fact about two grounds
	 * side by side in one frame.
	 *
	 * An entry of its own with a `dir` rather than a second plain tuple: a plain
	 * tuple for this story would write into `selected-row/` and overwrite the
	 * resting frame already committed there (the leaf is derived from the story
	 * id when no `dir` is given). Same arrangement as the activity-stacked hover
	 * pair above.
	 */
	[
		"chat-sidebar-current-row--selected-row",
		780,
		560,
		{
			dir: "selected-row-neighbour-hovered",
			hover:
				'div:has(+ div > [data-chat-row][aria-current="page"]) > [data-chat-row]',
		},
	],
	/*
	 * The SETTINGS RAIL's current section, which is the other `surface` panel that
	 * paints this role and the one two earlier rounds stated as a gap: the shipped
	 * `settings-appearance` story sets `capturePending` and never clears it offline,
	 * so the sweep waited out its bound there and every row after it went stale. The
	 * story renders the rail component directly instead, which needs no bridge and
	 * no store, so the surface is photographed rather than described.
	 *
	 * 1280 wide rather than its siblings' 780: `SettingsSidebar` switches between its
	 * labelled and its 48px icon-only layouts at `(min-width: 1040px)`, and the
	 * labelled one is the surface whose current row has to carry text on the ground.
	 */
	["chat-sidebar-current-row--settings-rail", 1280, 760],
	/*
	 * The same rail with the pointer on the row ABOVE the current one, which is the
	 * pair the chat panel's own neighbour frame exists for: whether the persistent
	 * mark still out-ranks the transient one is a fact about two grounds side by side
	 * in ONE frame. The rail's rows are `li`s wrapping their own button, so the
	 * selector addresses the neighbouring `li` and lands the pointer on the button
	 * inside it; `aria-current="page"` is the rail's own marking of its current row.
	 *
	 * A NESTED state's neighbour is not in this list on purpose: the row above a
	 * nested current row is its agent's entity row, which is not `elevated` — the
	 * entities own their own hover — so a pointer there measures a different pair.
	 */
	[
		"chat-sidebar-current-row--settings-rail",
		1280,
		760,
		{
			dir: "settings-rail-neighbour-hovered",
			hover: 'li:has(+ li > button[aria-current="page"]) > button',
		},
	],
	/*
	 * The current row with the KEYBOARD on it, which is the one arrangement where
	 * two outline rules meet on one box: the row's `highlight` ground plus the
	 * app's `focus-visible` ring drawn around it. Design round 2's N3 asked for it
	 * and it has never been photographed; round 3's N4 kept it open. Shot on the
	 * ten themes the design named (the six pinned plus the four re-authored
	 * values), where a mark paid on the cast is the thing most worth looking at.
	 *
	 * 780x560 like its siblings: the ring is drawn OUTSIDE the row's box, so the
	 * frame has to include the margin it sits in.
	 */
	[
		"chat-sidebar-current-row--focused-row-current",
		780,
		560,
		{ tabTo: '[data-chat-row][aria-current="page"]' },
	],
	/*
	 * The two-swatch wash frame (design round 3, D3), labelled in the picture as a
	 * colour-only frame rather than a screen: this rig's states cannot co-shoot a
	 * current row and an `accentWash` element, and the claim is about the distance
	 * between two grounds rather than about a layout. Narrower than its siblings
	 * because there is no panel to fit - a caption and two blocks.
	 */
	["chat-sidebar-current-row--wash-swatches", 780, 260],
	/* The draft's three readings, which only exist on a session-less pane. Its
	   frames are declared here rather than left to the live app because the
	   preview op they need ships on a different branch: what a story can judge is
	   the RENDERING rule (no cost chip, an empty ring, inert labels), and that is
	   the part this set owns. The box is 900 - the composer's own width in the
	   live frames - rather than the 720 its siblings use, so the draft and the
	   populated session can be compared at one width. The tooltip story needs
	   room for the panel above the trigger. */
	["chat-session-status-strip--draft", 1000, 400],
	/*
	 * The SAME draft on a backend that can select for it. Captured beside `--draft`
	 * so the pair is a like-for-like: the affordance is the only difference, and the
	 * strip measures 92px in both, at every width this set declares, with only the
	 * chips' ink differing (review round 1, R5). The pane is 1000 wide so the wide
	 * reading and the 220px floor both fit in one board, at the same viewport the
	 * inert draft uses. The boards differ in number by design: each story carries its
	 * own empty state.
	 */
	["chat-session-status-strip--draft-actionable", 1000, 400],
	["chat-session-status-strip--draft-tooltip", 1000, 520],
	/*
	 * The same tooltip and the same chip one capability apart, plus the hover the
	 * control's affordance actually rests on: `--draft-actionable-tooltip` is the
	 * accessible name of the chip that DOES open, and
	 * `--draft-actionable-hovered` is that chip under the pointer, which the
	 * harness performs and asserts (design round 1, D1).
	 */
	["chat-session-status-strip--draft-actionable-tooltip", 1000, 520],
	[
		"chat-session-status-strip--draft-actionable-hovered",
		1000,
		400,
		{ hover: 'button[aria-label^="Model:"]' },
	],
	["chat-session-status-strip--commands-off", 1000, 300],
	/* The composer's status row: the goal and the plan, above the box.
	 *
	 * Four frames, each carrying several bands so every claim has its control
	 * beside it — the row's states in the record's own order, a goal that fits
	 * above one that truncates, the collapsed row above its expanded form, and
	 * that pair again at the column floor. A single band would be one number
	 * with nothing to compare it to.
	 *
	 * Viewports are SIZED TO THE CONTENT for the reason the strip's frames are:
	 * these are one line and a box, and at 1280x900 the frame would be almost
	 * entirely ground, which crosses `check-evidence`'s uniformity ceiling.
	 *
	 * `states` opens with the band where the row renders NOTHING: that band is
	 * the pre-change composer, so it is the "before" half of the pair whose
	 * "after" is the same frame's fourth band. 900 is the composer's own column
	 * width and 172 is the column floor with the canvas pane open — the width QA
	 * measured on the built app, not the 220 this entry used to say, and the story
	 * now derives the small-view step from its own band width so the floor's
	 * numbers are the product's (design review round 1, D3). The two stories with
	 * an expanded band are clicked open by the rig's own convention.
	 */
	["chat-composer-status-row--states", 1000, 880],
	/* Three bands now: the two goal lengths, plus the long goal beside all four
	   chips (design review round 1, D4) — the width the goal YIELDS is the change
	   and it was unmeasured, so the band prints the goal item's box against its
	   text's `clientWidth`/`scrollWidth`. */
	["chat-composer-status-row--long-goal", 1000, 560],
	["chat-composer-status-row--expanded", 1000, 500],
	["chat-composer-status-row--column-floor", 300, 620],
	/* The two ACTIVITY chips, one band per state, with the state they must not
	   render for as the last one — a session whose rows have all settled, where
	   `frontend.jobs` still holds the rows and the row says nothing about them.
	   Sized to content for the reason the four above are. */
	["chat-composer-status-row--activity-chips", 1000, 1000],
	/* The MIXED open set, which is the ordinary shape of a large delegation rather
	   than an edge (`DEFAULT_MAX_RUNNING_JOBS = 15` parks the rows a fan-out cannot
	   run), and the state no committed frame showed — which is why the sentence that
	   counted parked rows as running survived four review streams (design review
	   round 2, D6). Three bands: the fan-out QA measured live, the same rule through
	   the jobs list, and a uniform set as the control. */
	["chat-composer-status-row--activity-mixed", 1000, 1000],
	/* The width story, and the only frame that can carry the numbers: each band
	   prints its own row height and `overflowX` into the picture, because a reader
	   of a still cannot measure the boxes in it. 900 is the composer's own column,
	   240 is `CHAT_CHIP_ICON_ONLY_PX`, and 172 is the floor QA measured on the built
	   app — the three widths at which the row behaves differently. */
	["chat-composer-status-row--activity-widths", 1000, 1000],
	/* The wake chip (`docs/composer-wakes.md`): one band per claim, with the count
	   GATE's own control as the fourth — the same plan and activity with no wakes,
	   where the chip's absence has to be legible as an absence. The fifth band is
	   the row at its widest, all five chips on one line. */
	["chat-composer-status-row--wake-chip", 1000, 1000],
	/* The width story with the FOURTH count chip, whose numbers are printed into the
	   frames because a reader of a still cannot measure the boxes in it. It carries
	   the same three widths as `activity-widths` plus 220, the column floor the wake
	   change was specified against. */
	["chat-composer-status-row--wake-widths", 1000, 1200],
	/* The monitor chip (the monitor design doc § 12): the wake chip's count one
	   over, one band per claim — a watch alone at the row's start, the
	   wakes-and-watches pair in their own order, and the health band whose whole
	   point is that this row does NOT move for a monitor's health (the ink is the
	   pane's). `monitor-widths` is `wake-widths`' four widths with the fifth
	   count chip in the group, each band printing its own numbers. */
	["chat-composer-status-row--monitor-chip", 1000, 1000],
	["chat-composer-status-row--monitor-widths", 1000, 1200],
	/* THE DISMISS AFFORDANCES and the loop chip (this change): the two RESTING states
	   only.

	   There were five more tuples here - `goal-clear-hovered`, `goal-clear-focused`,
	   `goal-clear-dismiss-focused`, `loop-clear-hovered` and `loop-clear-focused` -
	   and they are DELETED rather than fixed, because they were a claim of work that
	   never ran and five directories exist nowhere in the repository (agent review
	   round 1's MINOR 3, design review's D2). The obstacle is not laziness: this
	   machine's operator policy forbids a screenshot produced by a scripted browser
	   engine, so the rig cannot take them, and the browser tool has no hover verb, so
	   the `{ hover }` half of two of them could not be taken even at the tool.
	   What covers those states instead is `docs/evidence/composer-status-clear/`,
	   whose frames were taken through the FOCUS path in the operator's browser and
	   whose README says exactly that - including that no `:hover` frame exists and
	   that the hover paint is therefore unverified by pixels, while the class string
	   both activators share is asserted as two equal SETS in
	   `scripts/composer-tabs.test.mjs`.

	   The two tuples below remain because the rig CAN take them, and the swept set
	   owes them: they are the same two stories' resting states. */
	["chat-composer-status-row--goal-clear", 1000, 760],
	["chat-composer-status-row--loop-chip", 1000, 1000],
	/* THE GOAL'S LIFECYCLE (this change): the settled state, the control it grows,
	   and the two judge states that paint nothing.

	   WHY THEY ARE HERE AT ALL. The row's input gained four fields in one backend
	   change (`goal_status`, `goal_judge`, `goal_history`, `goal_history_truncated`,
	   typed in `src/shared/desktop-session-contract.ts`), and the state a reviewer
	   has to judge is the SETTLED chip - the struck value, the unstruck `— done`
	   tag and the `Dismiss` that replaces nothing. A story nobody captures is a
	   state the sweep never renders, so the design round that signs this change off
	   would be reading source rather than pixels; these six rows are what makes
	   `--only=chat-composer-status-row--goal` an answer rather than an empty run.

	   THE PAIRS ARE THE MEASUREMENT, which is why four of the six carry TWO bands:
	   the active chip is the control the done one is read against (the value is the
	   same text in both bands on purpose), `GoalWorking`'s second band is the same
	   pixels with the word `working` only in the accessible name, and
	   `GoalActionsRevealed`'s is the goal that fits against the 300-character one
	   the pair's held width is what the snippet yields to. `GoalStalled`'s two bands
	   differ by the label's ink STEP (`text-ink-muted` -> `text-ink`), which is the
	   whole of what that state paints. A single band would be one reading with
	   nothing to compare it to.

	   THE REVEAL IS FOCUSED, NOT HOVERED, and that is this surface's own limit
	   rather than a choice: there is no hover verb here (the deleted `goal-clear-*
	   hovered/focused` tuples above say why), and both the gone control and the
	   new pair reveal on `group-focus-within` as well as `group-hover`, so a
	   programmatic focus paints the same held boxes a pointer would. What a still
	   of it cannot carry is the distance from each control to the words it acts on
	   (`RowFacts` prints it into the band) and the accessible name `Dismiss the
	   finished goal — it stays in the goal history`, which no frame shows.

	   THE FLOOR STORY IS 300 WIDE, not 240: `Composer`'s outer box is its band
	   width plus the 48px of `p-6`, so the 240 band is 288px of content, and a
	   viewport narrower than that would clip the very step the story exists for.
	   Its two bands are the `@max-[240px]` step and the app's real 172px floor -
	   the widths the record's § 2.4 was corrected to (design review round 1, D3) -
	   and `overflowX === 0` is the assertion the frames carry.

	   THE FRAME PASS ADDED TWO ROWS, FOR THE TWO STATES THE ROUND COULD NOT SETTLE
	   WITHOUT ONE. `--goal-done-floor` IS design review round 1's D1 as a story: the
	   finding could name its two remedies - the done band at 240/172, or
	   `NARROW_HIDDEN` on the tag - but could not choose between them, because neither
	   `goal-done` nor `goal-done-dismiss-focus` sets a width and `GoalActionsFloor`
	   measures the ACTIVE pair only. The one state whose whole job is to say WHICH
	   goal was settled was therefore the one state with no frame at the width where
	   the value is cheapest to lose. Its two bands are that story's own two widths
	   and the goal is the 300-character one in both, so the value's `clientWidth`
	   against its `scrollWidth` is the number the finding asked for.
	   `--goal-capability-off` is the spec table's `capability-off` row: a frontend
	   carrying none of the four lifecycle fields renders the shipped chip and NO new
	   control, and an ABSENCE is only evidence beside the band that has the control
	   painted - which is why the row is a pair and why the capable band's `Done` is
	   focused rather than left at rest.

	   BOTH NEW ROWS ARE 300 WIDE WHERE THE FLOOR IS THE CLAIM, for the reason the
	   paragraph above gives: the band is the width plus the box's 48px of `p-6`, so a
	   viewport sized to the width itself would clip the step the story exists for. */
	["chat-composer-status-row--goal-done", 1000, 460],
	["chat-composer-status-row--goal-done-dismiss-focus", 1000, 300],
	["chat-composer-status-row--goal-stalled", 1000, 460],
	["chat-composer-status-row--goal-working", 1000, 460],
	["chat-composer-status-row--goal-actions-revealed", 1000, 460],
	["chat-composer-status-row--goal-actions-floor", 300, 620],
	["chat-composer-status-row--goal-done-floor", 300, 620],
	/*
	 * THE DISCLOSURE'S OWN TOOLTIP AT THE FLOOR (design review round 2, D4). Every goal
	 * row above that paints a tooltip paints the DISMISS's, so the panel that carries the
	 * whole `goalLabel` had never been measured — while the control beside it has been
	 * clamped to four lines since `TOOLTIP_CLAMP` was written. Its bands are at rest and
	 * with the goal trigger focused, which is the state that opens the panel (this rig
	 * has no hover verb, and a hovered frame carries no tooltip by design). 300 wide for
	 * the floor band's own reason: the band is the width plus the box's 48px of `p-6`.
	 */
	["chat-composer-status-row--goal-tooltip-floor", 300, 620],
	["chat-composer-status-row--goal-capability-off", 1000, 520],
	/* THE GOAL'S AND THE LOOP'S OWN ROWS (this change): the operator's own ask, the
	   three widths it is argued at, and the states the per-row arrangement's empty
	   cases and interactions live in.

	   WHY THEY ARE HERE. The row's arrangement moved in this change - the goal and the
	   loop each own a full-width line, the count strip keeps its own - and the states
	   a reviewer has to judge are the ones no earlier frame can show: six chips with
	   the goal and the loop apart (900, the 520px band where the two used to SHARE a
	   line, and the 240 band), the app's floor, each source alone, the long goal and
	   the long clause beside each other, the expanded body in the per-row form, the
	   goal's dismiss revealed, and the all-absent state. A story nobody captures is a
	   state the sweep never renders.

	   THE WIDTHS ARE THE STORIES' OWN, sized like the floor above: `Composer`'s outer
	   box is the band width plus the box's 48px of `p-6` (288 for the 240 band, 220
	   for the floor), and the tuples below give the 240/172 stories 300 of viewport —
	   the floor precedent's own safe width, above both outer boxes — the 520 band 700
	   (>= its 568) and the 900-width stories 1000 (>= their 948).

	   THE DISMISS-FOCUS STORY FOCUSES PROGRAMMATICALLY, like
	   `--goal-done-dismiss-focus` above and for the same reason: this rig has no
	   hover verb, and the story's own effect paints the same held box a pointer
	   would, so a still of it carries the reveal. */
	["chat-composer-status-row--goal-loop-rows", 1000, 500],
	["chat-composer-status-row--goal-loop-rows-band-240", 300, 640],
	["chat-composer-status-row--goal-loop-rows-band-520", 700, 520],
	["chat-composer-status-row--goal-loop-rows-floor", 300, 640],
	["chat-composer-status-row--goal-loop-rows-alone", 1000, 560],
	["chat-composer-status-row--goal-loop-rows-long", 1000, 560],
	["chat-composer-status-row--goal-loop-rows-expanded", 1000, 560],
	["chat-composer-status-row--goal-loop-rows-dismiss-focus", 1000, 560],
	["chat-composer-status-row--goal-loop-rows-empty", 1000, 300],
	/* The activity mark with motion reduced, which is the OTHER half of the paint
	   the mark's own animation cannot prove: `styles/index.css` CAPS durations at
	   0.01ms rather than cancelling anything, so the frame has to show that the
	   mark lands on a visible end state and that the shape still reads as the
	   state it stands for. A second entry with its own `dir` because the state is a
	   viewport feature, which a story cannot set. */
	[
		"chat-composer-status-row--activity-chips",
		1000,
		1000,
		{ dir: "activity-chips-reduced-motion", reducedMotion: true },
	],
	/* The 240px arrangement, which is where the row's edges differ (design review
	   round 1, D2/D5): the goal's line, then the counts as one group. Three tuples
	   of ONE story, differing only in the browser state the rig applies — at rest,
	   with a real pointer on the goal's trigger, and with the real Tab key having
	   walked to a chip. `:hover` and `:focus-visible` are both browser state, so
	   neither can be a story prop, and a story that faked the class would be a
	   picture of the fake. */
	["chat-composer-status-row--activity-stacked", 260, 320],
	[
		"chat-composer-status-row--activity-stacked",
		260,
		320,
		{ dir: "activity-stacked-hovered", hover: "[aria-expanded]" },
	],
	[
		"chat-composer-status-row--activity-stacked",
		260,
		320,
		{ dir: "activity-stacked-focused", tabTo: "[data-status-subagents]" },
	],
	/* The SECOND hover, on a count chip rather than the goal, because one frame can
	   hold one pointer: the pair is what shows that the goal's ground (the row's
	   leading chip, `-ml-1.5`) starts at the row's own edge and the stacked chips'
	   grounds start at theirs. A hovered frame carries no tooltip, which is why this
	   pair is the clean way to compare two grounds. */
	[
		"chat-composer-status-row--activity-stacked",
		260,
		320,
		{ dir: "activity-stacked-chip-hovered", hover: "[data-status-jobs]" },
	],
	/* THE MOTION PAIR, and the only frames in this repository captured with live
	   animation: the rig's default injects `animation: none !important` before every
	   shutter, so no two stills of one story could ever differ by a spin. These two
	   are the same story, the same theme and the same rig, a rotation angle apart -
	   the composer's running-state mark actually turning. They prove the mark animates
	   in the built stylesheet; they do NOT prove the mark's resting visibility under
	   reduced motion (that is the `-reduced-motion` tuple) and they are not a live
	   app: the wire is a fixture. `docs/evidence/chat-composer-status-row/README.md`
	   states both limits. */
	[
		"chat-composer-status-row--activity-mark-motion",
		1000,
		220,
		{ dir: "activity-motion-1", liveMotion: true, phaseMs: 0 },
	],
	[
		"chat-composer-status-row--activity-mark-motion",
		1000,
		220,
		{ dir: "activity-motion-2", liveMotion: true, phaseMs: 500 },
	],
	/* The fold with main's #223 (c17da5d4b): main appended its ACTIVITY entries at
	   this same point in the list while this branch appended the composer band's,
	   so the two sides are UNIONED rather than picked - every entry from both sides
	   present exactly once, in main's order for main's ten entries, with this
	   branch's six `chat-composer-band` entries appended after them. Nothing is
	   dropped, reordered within either side, or shadowed. `--long-goal` above keeps
	   MAIN's geometry (1000x560): #223 changed that band's height and this branch
	   never touched the entry, so there is no branch intent to preserve it against. */
	/*
	 * The composer band's empty-chat state: the suggestion sample, the ambient
	 * tip row, and the chips' new weight.
	 *
	 * `empty-chat` is the app's default layout, where the chat column IS the
	 * window, so the story's column is the viewport and the shared measure caps
	 * at 900px - the frame the design record's prediction 1 is about (whether
	 * the opening four take one row). `column-floor` renders the band at 550px
	 * inside an 830x572 viewport: the narrowest window whose chat column is still
	 * 550px, which is NOT the app's own minimum window (800x600, where the column
	 * is 300px and the whole prompt is absent - that is `small-view`'s case) and
	 * it is the only frame in which the band's height cap can bind (prediction 2).
	 * `small-view` is one step below the floor, where the whole prompt - the tip
	 * row included - is absent by width alone.
	 *
	 * `draft-held` and `reduced-motion` are the tip's two clock states: the one
	 * whose clock is suspended by a draft, and the one that does not rotate at
	 * all. `draft-held` doubles as the chips' DISABLED frame - a press while the
	 * box holds a draft would replace the user's sentence - and `long-labels` is
	 * the pool's longest four, which is the worst wrap a later sample can draw.
	 *
	 * `chip-hover` is the state the set's own README used to list as missing: one
	 * chip under the real pointer, which is the only state where a borderless
	 * control's control-ness has to hold (design round 1, N3). `dir` keeps it out
	 * of the width count so `empty-chat` keeps its plain path.
	 */
	["chat-composer-band--empty-chat", 1380, 872],
	["chat-composer-band--column-floor", 830, 572],
	["chat-composer-band--small-view", 830, 572],
	["chat-composer-band--long-labels", 900, 572],
	["chat-composer-band--draft-held", 1380, 872],
	/*
	 * THE RECORDING LANE, WITH A TAKE LIVE: the waveform is a function of a
	 * running analyser, so the frame must be taken while the composer's own
	 * take runs - the rig's press on the mic control starts it (nothing in the
	 * story does), and the settle holds the shutter until the acquisition, the
	 * indicator's own meter stream and the first bars have all landed.
	 * `expectPresent` makes the lane a CLAIM at shutter time: a frame that
	 * missed the take fails rather than shipping the resting band under the
	 * state's name.
	 */
	[
		"chat-composer-band--recording",
		1380,
		872,
		{
			press: "button[aria-label='Start recording']",
			pressSettleMs: 8500,
			expectPresent: "[data-recording-indicator]",
		},
	],
	["chat-composer-band--reduced-motion", 1380, 872, { reducedMotion: true }],
	/*
	 * AND THE CAPTURE OPEN ON THE SAME BAND (UX round 4, U16). The band centres
	 * its group only while the transcript is empty, and that is exactly the state
	 * in which the sentence above the box used to move the whole group by half
	 * its height - the movement live `origin/main` does not have. The two frames
	 * are the pair: `empty-chat` with no sentence, this one with the capture open.
	 */
	["chat-composer-band--empty-chat-credential", 1380, 872],
	[
		"chat-composer-band--empty-chat",
		1380,
		872,
		{ hover: "[data-lo-suggestion-stack] button", dir: "chip-hover" },
	],
	/* The two alignment surfaces. `prose-tool-alignment` is where the operator's
	   report is judged — agent prose and a ledger row sharing one left rail and
	   one right edge — and it is swept at two widths because a max-width cap
	   only binds on a wide column, so a single narrow capture would photograph
	   the defect as absent. `streaming-before-first-token` is the state that
	   used to paint a "Writing" row above the working line; its claim is an
	   ABSENCE, so it needs a frame of its own to be checkable. */
	["chat-tool-rows--prose-tool-alignment", 1024, 700],
	["chat-tool-rows--prose-tool-alignment", 1440, 900],
	/* The turn stamps, and the two surfaces the operator named: the date and time
	   under a user turn, and the same inside a tool call the reader has opened.
	   The wide pass carries all four shapes of the formatter in one frame (today,
	   `Yesterday`, a dated stamp from this year and one from last year) plus the
	   CLEAR - a call with nothing to disclose, which is a line with no stamp. The
	   420px pass is the NARROW COLUMN rather than the small view (the bubble takes
	   the comfortable `max-w-[75%]` there; the small view is pictured by
	   `admitted-send-before-first-frame-small-view`), and it is worth a frame
	   because the transcript is a different shape at that width - not because the
	   stamp's edge could be confused with another one: a user row is
	   `flex w-full justify-end` with no right inset, so the bubble's right edge IS
	   the row content box's right edge, at every width (review round 1, R2/D3).
	   Both are clipped to their content: the stamps are 12px captions, so a tall
	   frame is almost entirely ground and `check-evidence`'s uniformity ceiling
	   rejects it as a frame that is not a picture of anything. */
	["chat-tool-rows--turn-timestamps", 1024, 760],
	["chat-tool-rows--turn-timestamps-narrow", 420, 500],
	["chat-tool-rows--streaming-before-first-token", 1024, 620],
	/* The agent-side caption, added the same day as the report that "the agent
	   responses (just the final responses, not the in-progress tool
	   intent/response) don't have a time displayed on them". `answer-in-progress`
	   is the frame that separates the two halves of that sentence: a settled
	   answer with its caption, and the answer still arriving with none, under one
	   working line. `prose-between-calls` is the shape the caption's COUNT has to
	   survive - three intermediate paragraphs interleaved with the calls they
	   narrate, plus a closing answer - which was four captions in one turn under
	   the first gate (design round 1's D1) and is one under the rule that replaced
	   it, on the answer the turn ends on. `answer-then-statement` is the shape that
	   lost the time entirely: a notice and a peer receipt painting after the
	   answer, neither of which carries a `<time>` of its own nor a disclosure to
	   open, which is design round 2's D2-1. Sized to their content, for the reason
	   the turn-stamp pair is. */
	["chat-tool-rows--answer-in-progress", 1024, 340],
	["chat-tool-rows--prose-between-calls", 1024, 520],
	["chat-tool-rows--prose-between-calls", 420, 700],
	["chat-tool-rows--answer-then-statement", 1024, 470],
	/* The cold engage: a send the app has admitted and the owner has not answered
	   yet - the operator's "I hit send and nothing happens for three seconds".
	   Captured as a PAIR with its baseline, because the claim is a difference:
	   the baseline is the same transcript with the wait line absent (what the app
	   painted before this change), and the two frames differ by one quiet line at
	   the foot. A single frame of the fixed state would not say what was wrong,
	   and a single frame of the baseline would not say what replaced it. All four
	   are swept together from design review round 1: the SMALL-VIEW wrapper is a
	   different wrapper for the same rung (the 560px `narrow` entry above is a
	   narrow column, not the small view), and `transport-down` is the rung's
	   second clear, which the story could not express while its `status` was
	   hardcoded to `live`. */
	["chat-tool-rows--admitted-send-before-first-frame", 1024, 300],
	["chat-tool-rows--admitted-send-before-first-frame-baseline", 1024, 300],
	["chat-tool-rows--admitted-send-before-first-frame-small-view", 560, 300],
	["chat-tool-rows--admitted-send-transport-down", 1024, 300],
	/* The COMPOSER half of the same claim, and the head's. Design review round 2's
	   D3: this change adds a sentence to the composer ("Waiting for the agent")
	   and nothing committed showed it, so the round could not sign the string off.
	   All four are at the rung frames' 1024 width on purpose - the two surfaces
	   are read together, and a composer photographed at another width cannot be
	   laid beside the pane it sits under. `awaiting-reply-transport-down` is the
	   state D5 is about, taken AFTER the fix: the pane has withdrawn the line for
	   a dead transport and the composer's hint goes with it, so this frame reads
	   "Ask me for help" where the pre-fix app said "Waiting for the agent". */
	["chat-message-input--idle", 1024, 300],
	["chat-message-input--awaiting-reply", 1024, 300],
	["chat-message-input--awaiting-reply-transport-down", 1024, 300],
	["chat-message-input--awaiting-answer", 1024, 300],
	/* THE PENDING SEND, three moments of one press (operator report, 2026-09-23:
	   "the transcript already shows the user's message WITH its attachment while the
	   composer has cleared its text but still displays the attachment chip ... it
	   reads as the same file sent twice"). One payload used to leave on two clocks
	   - the words at the echo, the chip row when the send settled - and the composer
	   said nothing at all about the send it had made while it was unacknowledged.

	   THREE frames rather than one, because the pair is the claim. `chip-row` is a
	   file staged with nothing typed: the chip row's own geometry, which this
	   surface had no frame for, and whose play measures the row against the field it
	   sits above (the band bounds its own rows, so they cannot reach the field and
	   nothing clips them). `payload` is the press before the echo, with every
	   register of the payload still the composer's. `pending-send` is the echo
	   landed: the field and the row empty together, under the composer's own
	   sentence for a send it has made and not had answered. Against the pre-fix tree
	   that third frame would show the chip still in the row under "Ask me for
	   help", which is the state the operator photographed.

	   400 tall for the two that carry the chip row, and 300 for `pending-send`, which
	   does not: a 100px tile plus the field makes the composer taller than the
	   chip-less states beside these, and a frame cropped at 300 would cut the row the
	   pair is about - while `pending-send` is the same height as the `idle` frame it
	   is read against, so the two can be laid on top of each other. */
	["chat-message-input--pending-send-chip-row", 1024, 400],
	["chat-message-input--pending-send-payload", 1024, 400],
	["chat-message-input--pending-send", 1024, 300],
	/* AND THE SAME THREE AT THE COMPACT RUNG (design round 1, D3): this set carries
	   a 440px column for its neighbours (`credential-masked-small-view`, the pill
	   pair), and round 1's R6 argument was exactly the case where the arithmetic
	   said the row was safe and only a frame settled it. Same heights as their
	   full-width twins, so each pair can be laid on one another: 400 for the two
	   that carry the tile, 300 for `pending-send`, which carries none. */
	["chat-message-input--pending-send-chip-row-small-view", 440, 400],
	["chat-message-input--pending-send-payload-small-view", 440, 400],
	["chat-message-input--pending-send-small-view", 440, 300],
	/* THE FILE CARDS THE CONTRACT ADDED (attachment contract v1 §5/§6): a PDF chip
	   and a mixed image+PDF row, plus the sent history card in its two existence
	   states. 400 tall, like the chip-row frames beside them: the file card is
	   100px like the tile, and `pending_caption` adds one meta line under the row.
	   `sent-file-card` renders the leaf at 1024x240, centred: it is a row, not a
	   composer, and the frames are read against the pending chip above. */
	["chat-message-input--pending-send-pdf", 1024, 400],
	["chat-message-input--pending-send-pdf-remove-focus", 1024, 400],
	["chat-message-input--pending-send-mixed", 1024, 400],
	/* The largest row a send can carry, and the narrow rung where it wraps: the
	   single-PDF frame cannot show either (design round 1, D3). 520 tall because
	   eight cards at two rows plus the caption exceed the 400px used above. */
	["chat-message-input--pending-send-many-files", 1024, 520],
	["chat-message-input--pending-send-narrow-long-name", 440, 460],
	/* The image remove control over real fixture pixels, focused - the image
	   half of the reserved-corner claim. */
	["chat-message-input--pending-send-image-remove-focus", 1024, 400],
	["chat-sent-file-card--sent-file", 1024, 240],
	/* A long path whose visible line is truncated and whose copy control is the
	   only way to the full value (design D1), and a conversation whose placement
	   is not known (agent review n3). */
	["chat-sent-file-card--sent-file-long-path", 1024, 240],
	["chat-sent-file-card--placement-unknown-no-claim", 1024, 240],
	["chat-sent-file-card--moved-or-deleted", 1024, 240],
	/* An older row with no store path: no copy control at all, rather than one
	   that copies the dead origin path (design D2 follow-up). */
	["chat-sent-file-card--moved-or-deleted-no-stored-path", 1024, 240],
	["chat-canonical-user-card-measure--file-attachment", 1024, 620],

	/* THE NOTICE A FAILED SEND LEAVES - the six states the operator's own screen
	   was one of. Their frames answer the report directly: the message and its
	   file are IN the composer, and the sentence beside them is one line with at
	   most Retry and Clear, rather than the transport's twenty-second paragraph
	   over an empty box with two links under it.

	   THE SIX FAILED-SEND ROWS THAT USED TO SIT HERE ARE GONE (review round 2, D6,
	   and this paragraph was the prose that still pointed at them - review round 3,
	   n1). Their frames showed copy the app no longer produces, and a set that
	   cannot be re-swept on a machine whose Storybook index refuses those ids is a
	   set of frames that disagree with the app in the one place a reader looks to
	   see what the app says. The states are rendered instead by the notice-arms rig,
	   `scripts/composer-alert-geometry.mjs` -> `docs/evidence/composer-notice-arms/`,
	   which mounts the shipped notice row for each of them and asserts what the
	   frame is for. The deletion and its reason are recorded on the set's own page:
	   `docs/evidence/chat-message-input/README.md`.

	   420 tall for the chip-carrying arms (a 100px tile, the field, and the notice
	   row above them) and 480 for `failed-merged`, whose field holds two
	   paragraphs. Cropping any of these at 300 would cut the very row the frame
	   exists to show. */
	/*
	 * AND THE SIX FAILED-SEND ROWS ARE GONE, the same way the copy row above left
	 * (review round 2, D6). Their committed frames showed copy the app no longer
	 * produces - a 413 about half the app's length, and the unknown-outcome sentence
	 * without its "Sending it again is safe." clause - and their SET could not be
	 * re-swept here (a backend answers on the default port all session, and this
	 * machine's Storybook index refuses these ids even for a `--allow-backend`
	 * partial run). Rather than keep frames that disagree with the app about the same
	 * state, the states are covered where they are rendered from the SHIPPED composer
	 * with the app's own copy imported: `docs/evidence/composer-notice-arms/`. The
	 * stories themselves stay, as tests.
	 */
	/*
	 * AND THE COPY RULE ITSELF IS A TEST, NOT A FRAME (review round 1, D5). This
	 * row photographed an IDLE composer with no notice at all - the story's render
	 * passes no `sendError`, and its `play` is what reads the table - so twelve
	 * frames existed whose subject was the empty state the operator's report is
	 * about, which reads as a failed capture. The story keeps its `play` (it is the
	 * assertion that the composer's copy comes from `sendFailureCopy`) and stops
	 * being swept.
	 */
	/* The interrupt's own states, on the same 1024 measure as the rows above.
	   The third is the only one that SPEAKS: a stopped turn with nothing left
	   under it renders nothing at all, so the control's presence and its absence
	   are the pair a reviewer reads, and the notice is its own frame. */
	["chat-message-input--stop-control-while-streaming", 1024, 300],
	["chat-message-input--stop-control-without-capability", 1024, 300],
	/* THE INLINE CREDENTIAL CAPTURE, one frame per state the operator can be in
	   (design §1-§10), on the composer's own 1024 measure so they read beside the
	   rows above. Every one of them is driven by REAL KEYSTROKES in its play
	   function - `userEvent.type` dispatches the same keydowns a person does -
	   so the mask, the mint and the Escape restore are exercised by the frames
	   rather than photographed from a prop that fakes the state, and each play
	   fails loudly rather than releasing the shutter if its state did not
	   arrive. `escaped` is the one CREDENTIAL state where the canary is ON SCREEN,
	   and that is the point of it: it is the only exit that leaves a secret in the
	   composer, and it is there because the operator asked for it with Esc. That is
	   also why the draft store is cleared between frames: the escaped plaintext is
	   PERSISTED (design §6), so without the clear the six states captured after it
	   restored it and were photographed holding a secret they have nothing to do
	   with (design round 2, D1). */
	["chat-message-input--credential-armed", 1024, 300],
	["chat-message-input--credential-masked", 1024, 300],
	["chat-message-input--credential-pill-mid-prose", 1024, 300],
	["chat-message-input--credential-pill-at-line-start", 1024, 300],
	/*
	 * THE MARKER NOTHING BACKS (design round 4, D3). The state is a restored
	 * draft's: the marker text is persisted (§6) and the payload map is a ref, so
	 * a reload paints a citation nothing holds - in the NOT-STORED register, which
	 * round 3 gave a dashed edge (design round 4, D2) so its meaning survives its
	 * hue. The row above is its pair: the same characters, the same position, and
	 * a live payload.
	 */
	["chat-message-input--credential-pill-unbacked", 1024, 300],
	["chat-message-input--credential-escaped", 1024, 300],
	/* THE TWO SURFACES ROUND 3 FOUND UNPHOTOGRAPHED (design D3, D4), and the
	   reason the round-2 "the row grows by at most 7.5px" bound was wrong: the
	   five states above render on a bare 1024px column with no working-directory
	   chip and no readings strip, so no frame showed the sentence beside the two
	   neighbours whose widths decided whether it wrapped - and none paired
	   `isSmallView` with the capture at all, though the small-view rung is where
	   the bound measured 11px. `masked-session-pane` carries the chip and the
	   readings with the sentence; `masked-small-view` is the shipped compact rung
	   (a 440px column) with the capture open, at the same 300px height so the two
	   read beside the states above. */
	["chat-message-input--credential-masked-session-pane", 1024, 300],
	["chat-message-input--credential-masked-small-view", 440, 300],
	/* THE CHIP'S TWO NEW STATES (operator report, 2026-09-17: "the pill must look
	   like a real pill component ... with an x button to clear"). `pill-small-view`
	   is the SAME minted reference at the shipped compact rung, because the chip is
	   painted at a box MEASURED from the mirror: a rung that drops a type step and a
	   padding step moves that box, and no frame before this one paired the mint with
	   `isSmallView`. `pill-cleared` is the control's own state, driven by a real
	   `userEvent.click` on the chip's `x`; the frame shows the sentence with the
	   reference gone and the composer's sentence about what that cost. The numbers
	   behind both are printed by `scripts/credential-chip-geometry.mjs` rather than
	   read off these pictures. */
	["chat-message-input--credential-pill-small-view", 440, 300],
	["chat-message-input--credential-pill-cleared", 1024, 300],
	/*
	 * THE FOUR STATES ROUND 1 HAD NO FRAME FOR (each finding's own frame, as the
	 * review asked for).
	 *
	 * `scrolled` is UX round 1's blocker: the chip's measurement added the mirror's
	 * own scroll to a viewport-relative rect, so in any message long enough to
	 * scroll the chip sat exactly `fieldScrollTop` px off its run - an opaque ground
	 * and a live `x` over unrelated prose. The row scrolls the field itself
	 * (`scrollToEnd` sets the textarea's own `scrollTop` and FAILS if nothing
	 * scrolled), and the story's play measures the pair in a real browser at that
	 * offset as well, so the frame and the number agree.
	 *
	 * `hover` and `focused` are the control's own states (design round 1, D2/D3):
	 * `:hover` and `:focus-visible` are browser state no story can set, so the rig
	 * puts the real pointer on the control and walks to it with real Tab presses -
	 * and a selector that matches nothing throws rather than photographing the
	 * resting state under a name that claims otherwise.
	 *
	 * `cleared-undone` is UX round 1, U2's second channel: the toast's own `Undo`
	 * pressed, through a real click on the toast, with the play function asserting
	 * the marker and the payload are back.
	 */
	[
		"chat-message-input--credential-pill-scrolled",
		1024,
		300,
		{ scrollToEnd: "textarea" },
	],
	[
		"chat-message-input--credential-pill-hover",
		1024,
		300,
		{ hover: 'button[aria-label^="Remove credential"]' },
	],
	[
		"chat-message-input--credential-pill-focused",
		1024,
		300,
		{ tabTo: 'button[aria-label^="Remove credential"]' },
	],
	[
		/* The pressed control (design round 2, D7). Same story as the hover row, a HELD
		   press rather than a click, so the frame carries `:active`'s `bg-sunken` beside
		   the hover's ink step - the one state this component gained that no frame
		   showed. */
		"chat-message-input--credential-pill-hover",
		1024,
		300,
		{
			dir: "credential-pill-pressed",
			press: 'button[aria-label^="Remove credential"]',
			hold: true,
			label:
				"pressed: the clear control held down - the ink step plus the primitive's sunken ground, no ring",
		},
	],
	[
		/* And the same two control states at the COMPACT rung, where the control fills the
		   run box exactly (16x16 in a 16px box): the hover ground lands inside the chip
		   and only the ring leaves it, which is arithmetic until it is a frame (D7). */
		"chat-message-input--credential-pill-small-view",
		440,
		300,
		{
			dir: "credential-pill-hover-small-view",
			hover: 'button[aria-label^="Remove credential"]',
			label:
				"hover at the compact rung: the control under the pointer, its ground inside the chip and only the ring leaving it",
		},
	],
	[
		"chat-message-input--credential-pill-small-view",
		440,
		300,
		{
			dir: "credential-pill-focused-small-view",
			tabTo: 'button[aria-label^="Remove credential"]',
			label:
				"focus at the compact rung: the dense-size ring, offset inside the chip's own edge",
		},
	],
	["chat-message-input--credential-pill-cleared-undone", 1024, 300],
	["chat-message-input--interrupt-left-work-running", 1024, 300],
	/* The SETTLED idle row (UX round 1's U1 / QA's Q1, and the operator's report
	   that the first fix left a standing gap) at both rungs, the two shorter notice
	   branches (design round 1's N2), and the version-skew line. The slot is now
	   held for a grace window after a turn ends and is empty once the row has
	   settled, so these two frames are the pair that shows the reservation is GONE
	   at idle - read against `stop-control-while-streaming` (the same cluster,
	   occupied) and `stop-control-without-capability` (a backend that could never
	   hold it). The grace window itself is measured in the real app and framed under
	   `interrupt-live/`. */
	["chat-message-input--stop-slot-settled", 1024, 300],
	["chat-message-input--stop-slot-settled-small-view", 1024, 300],
	["chat-message-input--interrupt-left-children-only", 1024, 300],
	["chat-message-input--interrupt-left-jobs-only", 1024, 300],
	["chat-message-input--interrupt-unavailable-old-backend", 1024, 300],
	/* The COMMON case, which had no standing frame until design review round 1
	   (D4) asked for one: an answer mixing prose with a fenced code block, a
	   table and a list. The alignment frames above are plain paragraphs, and
	   `<pre>`/`<table>`/`<ul>` are exactly the blocks that escaped the measure
	   in two earlier rounds — so the surface the change is most about was the
	   surface the sweep could not see. Captured at 1440 because the room the
	   removed cap gives back is what the table uses.

	   The declared height MATCHES the story's own `Frame height={700}`. The
	   probe below floors the capture at the declared viewport, so declaring 900
	   against a 700px story padded the frame with 257px of empty ground that
	   no reviewer is meant to read (design review round 2, D9). */
	["chat-tool-rows--mixed-prose-code-and-tables", 1440, 800],
	/* The `ask` gate's options, which became real controls rather than an inert
	   numbered list, plus the approval card that later joined the same band. Swept
	   because these states are slow and awkward to hold
	   open live — a gate ends the moment anyone answers, and eight options, a
	   wrapping label, a multi-question ask and a secret ask (no options at all)
	   are not states a live session offers on demand. The two approval frames
	   replaced `chat-ask-options--approval-unchanged`, which retired with its
	   story when that card grew the options band.

	   Each height MATCHES its story's own `Frame height`: the capture floors at
	   the declared viewport, so declaring more than the story renders pads the
	   frame with empty ground and crosses `check-evidence`'s uniformity
	   ceiling. 1024 wide is the chat column at a realistic desktop width, where
	   the 900px measure cap actually binds. */
	["chat-ask-options--options", 1024, 470],
	["chat-ask-options--single-option", 1024, 380],
	/* The app's own default window is 1380x900, which leaves this pane about
	   617px once the header and the composer band come out. Captured here rather
	   than at the story's old 820 because 820 was chosen to fit the content, and
	   a viewport sized to fit cannot show that the content does not fit (design
	   round 1, D1). */
	["chat-ask-options--many-options", 1024, 620],
	/* Two widths, because the label only wraps below ~900px: at 1024 the story
	   photographed an unwrapped label while claiming to exercise wrapping (design
	   round 1, D5). 760 was the second width and it did NOT wrap the label either —
	   the label box there measures one 19.5px line (its single-line measure is
	   ~581px against a 616px button interior) and the thing that dropped to a
	   second line was the `Recommended` mark, so the committed pair showed the
	   ordinal pinned to a wrapped MARK, not to a wrapped label (design round 2,
	   D9). 560 puts the button interior under the label's own measure, which is
	   where the property this story exists for actually happens. */
	["chat-ask-options--wrapping-labels", 1024, 620],
	["chat-ask-options--wrapping-labels", 560, 620],
	["chat-ask-options--multi-question", 1024, 450],
	["chat-ask-options--answer-in-flight", 1024, 470],
	["chat-ask-options--secret-ask", 1024, 360],
	/*
	 * THE SECRET STATE'S OWN TWO EXTRAS, added with the credential-input
	 * change: the EMPTY field's frame above cannot show the mask doing its job,
	 * and it cannot show the in-flight reading at all.
	 *
	 * `secret-ask-typed` types INTO the field through CDP's own input pipeline
	 * (`Input.insertText`), the same instrument the rename frames use for
	 * `rename-edit-typed` - so the dots in the frame are a value a user put
	 * there, not a prop the story set. ITS CLAIM IS CHECKED AT SHUTTER TIME:
	 * the input the value went into must still be `type="password"`, because
	 * the mask is the whole of what this surface exists for and a frame filed
	 * under a secret name with a clear-text field would pass every existing
	 * guard (nodes present, theme painted, ground covering most of the frame).
	 */
	[
		"chat-ask-options--secret-ask",
		1024,
		360,
		{
			press: "[data-ask-secret] input",
			pressSettleMs: 150,
			insertText: "ghp_example_not_a_real_token",
			insertTextSettleMs: 150,
			expectAttribute: {
				selector: "[data-ask-secret] input",
				name: "type",
				equals: "password",
			},
			// And the value that made the dots is STILL on the field: a frame
			// under this name with an empty field would be a clear, not a mask.
			expectValueKept: "[data-ask-secret] input",
			dir: "secret-ask-typed",
		},
	],
	/* The submitting reading, from its own story (`SecretAnswerInFlight`): the
	   eyebrow says "Sending your answer…", the field and its Send control
	   refuse input, AND the typed value is still under the mask.

	   THE ROW DRIVES THE STATE (design round 1, D2; agent review round 1,
	   MINOR-1): the story renders the idle field and cannot be seeded from
	   props, so the rig types through the real input pipeline and submits
	   through the real key pipeline - the same two instruments the typed frame
	   uses - and the shutter is held until the story has flipped to in-flight
	   (`expectSentence` waits) AND the typed value is still on the field
	   (`expectValueKept`). The previous version photographed an empty field,
	   which is equally what a premature clear looks like. */
	[
		"chat-ask-options--secret-answer-in-flight",
		1024,
		360,
		{
			press: "[data-ask-secret] input",
			pressSettleMs: 150,
			insertText: "ghp_example_not_a_real_token",
			insertTextSettleMs: 150,
			keys: [{ key: "Enter", settleMs: 400, text: "\r" }],
			expectPresent: "[data-ask-secret]",
			expectAttribute: {
				selector: "[data-ask-secret] input",
				name: "type",
				equals: "password",
			},
			expectSentence: {
				selector: '[data-lo-question-dock="expanded"]',
				includes: "Sending your answer",
			},
			expectValueKept: "[data-ask-secret] input",
			dir: "secret-answer-in-flight",
		},
	],
	/* The HELD reading (`SecretAnswerHeld`): after an UNKNOWABLE outcome the
	   field and Send are disabled with the typed value kept, and the hint names
	   no dead control (design round 1, D1; UX round 1, U1; QA round 1, Q-1).

	   Driven the same way as the in-flight row, and the shutter waits for the
	   HELD HINT ITSELF - the sentence this state exists to show - scoped to the
	   card rather than the document, so a frame cannot be committed with the
	   idle sentence under a held name. */
	[
		"chat-ask-options--secret-answer-held",
		1024,
		360,
		{
			press: "[data-ask-secret] input",
			pressSettleMs: 150,
			insertText: "ghp_example_not_a_real_token",
			insertTextSettleMs: 150,
			keys: [{ key: "Enter", settleMs: 400, text: "\r" }],
			expectPresent: "[data-ask-secret]",
			expectAttribute: {
				selector: "[data-ask-secret] input",
				name: "type",
				equals: "password",
			},
			expectSentence: {
				selector: '[data-lo-question-dock="expanded"]',
				includes: "nothing can send again",
			},
			expectValueKept: "[data-ask-secret] input",
			dir: "secret-answer-held",
		},
	],
	["chat-ask-options--approval", 1024, 360],
	["chat-ask-options--approval-answer-in-flight", 1024, 360],
	/*
	   THE NINE-OPTION ALL-WRAPPED STATE, captured as issue #762's before/after
	   pair. Each description runs to a second line at the 1024 column, and the row
	   box has to grow with it or the next row's ordinal and label overprint it.
	   The story ships WITH the fix, so both halves of the pair render the same
	   story state: `before` is the pre-fix component in that story, `after` is the
	   fixed one, and `scripts/ask-options-geometry.mjs` measures both runs -
	   exiting non-zero on the pre-fix code, which is the pin's proof. 620 matches
	   the story's own `Frame height`.
	*/
	["chat-ask-options--wrapped-density", 1024, 620],

	/*
	   THE ASIDE PANEL'S QUESTION SIDE, captured as issue #763's pair: the settled
	   exchange at both rungs, so the visible role marker (`You:`) can be read
	   against the answer beside it. The small row is the compact step at a
	   phone-width viewport - `isSmallView` is the story's own prop, because a
	   narrow column alone would render the wide panel, which is not a state the
	   app can be in. 700 tall shows the whole panel and the composer box it sits
	   above at both rungs.
	*/
	["chat-aside-panel--settled", 1024, 700],
	["chat-aside-panel--settled-small-view", 440, 700],
	["chat-aside-panel--settled-wrapped-question", 1024, 700],
	["chat-aside-panel--settled-wrapped-question", 440, 700],
	["design-system-primitives--all-primitives", 1280, 1600],

	/* `/model`: the desktop model picker's FEEDBACK states, which is the
	   operator's report ("insufficient feedback on hover, click ... that the
	   model selection change has happened"). These are the states a live session
	   cannot be asked for on demand: a catalogue that never answers, a command
	   that is in flight while you look at the row you clicked, a per-provider
	   listing failure. The viewport is the dialog (max-w-xl = 576px) plus scrim
	   at the shipped window scale, and the shorter states are captured in a
	   viewport sized to them for the reason the usage states are — at 900 tall a
	   three-line spinner is mostly ground, which crosses `check-evidence`'s
	   uniformity ceiling.

	   `hovered` and `keyboard-highlight` are captured as a PAIR on purpose:
	   both reach the same row state, one by pointer and one by arrow key, so the
	   frames can be differenced to answer "can the user tell them apart?".
	   `narrow` is 560 because that is where the toolbar's persist checkbox and
	   refresh button stop fitting on one line. */
	/* `/goal`: the goal dialog's copy and its two gates (design review round 2, the sweep
	   workstream's D1). The change rewrote the settled sentence, the `Judge` row's gate,
	   the `stalled` line and the struck settled readout, and none of the four had a frame
	   anywhere - which is what made that finding MAJOR rather than a nit: the amended
	   sentence is also LONGER than the one round 1 read, in a panel nobody had measured.
	   The 300-character goal is this set's own long fixture, so the settled band measures
	   the wrap the finding is about.

	   FOUR ROWS, ONE PER STATE: settled, stalled, a capable backend with no goal (the
	   absence the `Judge` row's gate produces), and a legacy backend (no judge row, no
	   `Mark done`, so `/goal done` can never reach a build that stores the literal word
	   as the goal). The viewport is the dialog plus scrim at the shipped window scale,
	   the same shape `/model`'s rows use. */
	["chat-goalpicker--goal-picker-settled", 900, 900],
	["chat-goalpicker--goal-picker-stalled", 900, 800],
	["chat-goalpicker--goal-picker-no-goal", 900, 760],
	["chat-goalpicker--goal-picker-legacy-backend", 900, 760],
	["chat-model-picker--populated", 900, 760],
	["chat-model-picker--hovered", 900, 760],
	["chat-model-picker--keyboard-highlight", 900, 760],
	["chat-model-picker--busy", 900, 780],
	["chat-model-picker--result", 900, 820],
	["chat-model-picker--persist-checked", 900, 760],
	["chat-model-picker--refresh-pending", 900, 620],
	["chat-model-picker--loading", 900, 560],
	["chat-model-picker--empty", 900, 560],
	["chat-model-picker--partial-error", 900, 560],
	["chat-model-picker--narrow", 560, 820],
	/*
	   THE OPUS FRAMES, and why they are declared by `dir` rather than by story.

	   The operator's report is a difference between two LISTINGS under one
	   state of the dialog - open, `opus` typed - so `after-registry-only-opus`
	   is the in-flight half (the rows the dialog opens on, with the automatic
	   listing out) and `after-provider-listing-opus` is the settled one, with
	   the row the provider lists and the registry does not (`Claude Opus 5.5`,
	   absent from a registry that stops at `claude-opus-5`). Both are 620 tall:
	   the row sets are one to three rows, and a 760 frame of a one-row list is
	   mostly ground, which is what `check-evidence`'s uniformity ceiling refuses
	   (the same reason `refresh-pending` and `partial-error` are short).

	   THE `before-` HALF IS DELIBERATELY NOT DECLARED HERE. It is a frame of
	   ANOTHER TREE (`origin/main`'s own picker), and this table is swept from the
	   tree the run boots: a later unfiltered sweep would re-capture the same
	   story here - where it renders `Checking providers…` and a disabled control
	   - into the `before-` directory, silently replacing a base-tree claim with a
	   head-tree picture, and nothing checks per-frame digests (review round 1,
	   R1-3). It lives in `model-picker-live-listing-before/` instead, declared as
	   a `supplementary` set in `docs/evidence/manifest.json`, which is where this
	   repository keeps a cross-tree half (`chat-canonical-user-card-measure-before`,
	   `chat-composer-band/before`).

	   THE NARROW IN-FLIGHT FRAME is the design round's open question at 560px:
	   the same story, the same withheld live answer, at the width where the
	   toolbar has the least slack (review round 1, design D1's narrow half).

	   `after-live-listing-failed` is the state review round 1 filed twice from
	   two directions (code R1-1, UX U3): the automatic listing fails and the rows
	   stay, with the failure as a note above them. */
	[
		"chat-model-picker--registry-only-opus",
		900,
		620,
		{ dir: "after-registry-only-opus" },
	],
	[
		"chat-model-picker--registry-only-opus",
		560,
		820,
		{ dir: "after-registry-only-opus-narrow" },
	],
	[
		"chat-model-picker--provider-listing-opus",
		900,
		620,
		{ dir: "after-provider-listing-opus" },
	],
	[
		"chat-model-picker--live-listing-failed",
		900,
		620,
		{ dir: "after-live-listing-failed" },
	],
	/* The explicit current-model machine-default action and its refused write. */
	["chat-model-picker--set-current-as-default", 900, 820],
	["chat-model-picker--set-current-as-default-refused", 900, 820],
	/* Accepted and refused effort picks with the opt-in new-session default. */
	["chat-model-picker--effort-set-as-default", 900, 620],
	["chat-model-picker--effort-refused-does-not-save-default", 900, 620],
	/*
	   THE ACCESS-SCOPE STATES, added with the scope union itself.

	   `show-all-wire` is a NEW backend's answer driven end to end: the resting
	   view lists only rows this machine can run (no GLM row anywhere in it), the
	   control prints the backend's own count `(2 need sign-in)`, and the frame is
	   the state AFTER the press - both needs-sign-in rows under their heading.
	   `show-all-fallback` is the same press against an OLD backend (neither
	   `scope` nor `hidden` on the wire): the filter is the client's and the
	   control carries no count, which is the pair a reader needs to see the two
	   paths agree on the rows while differing honestly in what they promise.
	   `no-usable-models` is nothing-signed-in: the empty state is the way out
	   (`Connect a provider`), not a dead list, and it is short (560) for the
	   reason `empty` is - a spinner-sized state at 900 tall is mostly ground,
	   which crosses the uniformity ceiling.
	   `no-usable-wire` (round 1's D6a) is the same dead end against the NEW
	   backend: zero rows AND the wire's own `(2 need sign-in)` count, the
	   count-and-CTA composition no frame showed before.
	   `show-all-connect-footer` (round 1's D2 companion) is the reveal pressed
	   and the query narrowed to the one hidden row: the footer names the verb
	   Enter will actually perform (`Enter connects zai`), which the source-only
	   claim could not be checked against a frame.
	*/
	["chat-model-picker--usable-only-wire", 900, 760],
	["chat-model-picker--show-all-wire", 900, 760],
	["chat-model-picker--show-all-fallback", 900, 760],
	["chat-model-picker--no-usable-models", 900, 560],
	["chat-model-picker--no-usable-wire", 900, 560],
	["chat-model-picker--show-all-connect-footer", 900, 760],
	/*
	   THE SESSION BAND'S MODEL-ACCESS STATEMENT (`model_access: signed_out`):
	   the sentence naming the provider and the two ways out, at the composer
	   column's width and at the narrow-view inset where the sentence wraps.
	*/
	["chat-session-model-access-band--signed-out", 900, 280],
	["chat-session-model-access-band--signed-out-narrow", 460, 260],

	/*
	 * `/move`: NO SWEPT ENTRY, and the absence is the honest state of this
	 * branch's evidence rather than an oversight.
	 *
	 * The five chip states and the two picker states this block used to declare
	 * were withdrawn together with their committed frames - 84 `.webp`. Two
	 * reasons, and the second is the one that decides it:
	 *
	 *  1. They were taken by driving a scripted browser (this script, over CDP),
	 *     which is not an acceptable method for this feature's visual evidence.
	 *  2. They photograph the PRE-remediation UI. The chip gained a spinner for
	 *     the in-flight state, an at-rest chevron, a fixed path column, a
	 *     measured-overflow tooltip and a new refusal/announcement path; the menu
	 *     gained a bounded scrollable body. Frames of the old pixels under these
	 *     filenames would describe a superseded control, whatever their
	 *     provenance - which is why they were deleted rather than retained with a
	 *     disclosure.
	 *
	 * The replacement frames ARE captured, and they are deliberately NOT here:
	 * `docs/evidence/chat-cwd-move-live/` is a declared supplementary set of
	 * fifteen browser-tool frames in eleven states across three themes
	 * (`localOperatorLight`, `localOperatorDark` and `dracula`) with its own
	 * README, `source` and `why` — the counts here name the set's own entry in
	 * `docs/evidence/manifest.json`, which is where they are derived from and the
	 * only place a reader should take them from (agent review round 3, R3-2). The method is the operator's own rule -
	 * page interaction and screenshots go through the Local Operator browser tool,
	 * never a scripted or downloaded engine - so the capture can neither be
	 * produced nor reproduced by this file, and adding the stories back to STORIES
	 * below would re-commit the very thing the withdrawal was about.
	 *
	 * The picker states are GONE rather than merely unphotographed, and that is a
	 * product change: `/move` no longer mounts a dialog that hosts the chip (it
	 * focuses the composer's own chip), so there is no picker left to photograph
	 * and no story file left to sweep.
	 */

	/* The band's own half of U1: the model reading painted from the user's pick
	   before the owner's frame confirms it. Two frames in one story, so the
	   pending mark is judged against the same reading at full weight. */
	["chat-session-status-strip--model-switch-pending", 860, 480],

	/*
	 * App shell, swept for the rail-width finding.
	 *
	 * AND WHY THE `settings-appearance` ROW SITS AFTER THE FOUR `agents` ROWS.
	 * Position in this list is REACHABILITY, not presentation: an offline sweep
	 * visits these rows in order, and `shell-app-shell--settings-appearance` is
	 * the row that never clears — it holds `documentElement.dataset.capturePending`
	 * because the offline settings page never renders the Appearance switch the
	 * story waits for, so the readiness probe throws at its 60s bound, and the
	 * story loop has no per-story catch to survive a throw. The sweep therefore
	 * ENDS there and every row after it is a surface no future sweep can refresh:
	 * the four `agents` rows alone are 48 frames at twelve themes, plus
	 * `settings`, `agents-empty` and `rail-collapsed`. `manifest.json`'s
	 * `keycapsCapture.blocked` records the same measurement, and
	 * `docs/evidence/chat-sidebar-current-row/README.md` states it as a gap.
	 *
	 * That is why this row is not moved earlier for tidiness: the move reads as
	 * an ordering preference and is in fact a silent shrink of the reachable set,
	 * and no gate can see it — `check-evidence` validates committed frames against
	 * their stamps, and an aborted sweep never reaches the manifest write, so the
	 * frames that stop being re-captured go stale with nothing to report it.
	 * Giving those rows up is a decision for the set's README and the commit
	 * message, not a side effect of where a tuple sits.
	 */
	/*
	 * THE SHARED ATTENTION BADGE (operator, 2026-10-28; `sidebar-attention.stories.tsx`).
	 * Every sidebar attention count through the real rail's own data paths: the
	 * small counts with More folded (its badge is the SUM of Mesh and Team
	 * Bridge), More opened, the `99+` cap, and the collapsed strip in both, plus
	 * the strip at 5 / 12 / 125 for the corner's `9+` cap (design D1). The
	 * expectation waits for the badges the scene seeds, so a frame shot before
	 * the reads settle is a refusal rather than a picture of a quiet rail.
	 *
	 * The two OPEN states expect no `more` badge: an open group's rows carry
	 * their own pills and More draws none (design D2), so waiting for it would
	 * turn the correct frame into a refusal. The scene test pins its absence.
	 */
	...[
		["counts", ["aida", "notifications", "browser", "more"]],
		["more-open", ["aida", "notifications", "browser", "team-bridge", "mesh"]],
		["overflow", ["aida", "notifications", "browser", "team-bridge", "mesh"]],
		["collapsed", ["aida", "notifications", "browser", "more"]],
		["collapsed-overflow", ["aida", "notifications", "browser", "more"]],
		["collapsed-5", ["aida", "notifications", "browser", "more"]],
		["collapsed-12", ["aida", "notifications", "browser", "more"]],
		["collapsed-125", ["aida", "notifications", "browser", "more"]],
	].map(([state, rows]) => [
		`shell-sidebar-attention-badges--${state}`,
		/* 900 tall: the destinations region caps at 50dvh, and below ~880 More's
		   last row (Mesh) scrolls out of the frame it is meant to prove. */
		1024,
		900,
		{
			expect: {
				pollMs: 8000,
				/* Each seeded row's OWN badge, by its tour tag: a count is not
				   enough, because the mesh read lands last (membership, then
				   approvals) and a frame shot before it is a different picture.
				   The tags are the rows', not the shared badge's marker, so the
				   same row stands for the before frames shot from main's rail. */
				expression: `${JSON.stringify(rows)}.every((row) => document.querySelector('[data-tour-tag="nav-' + row + '-badge"]'))`,
				message: `the rail draws every seeded row's badge (${rows.join(", ")})`,
			},
		},
	]),
	/*
	 * THE BROWSER'S WAITS AS SIDEBAR NOTIFICATION ROWS (operator report
	 * 2026-11-15, "the browser is stealing the view"): a passkey hold, a held
	 * sign-in popup and an approval listed under the destinations instead of
	 * switching views, and the fold past three. Waits for the rows themselves.
	 */
	...[
		["browser-waits", 3],
		["browser-waits-folded", 3],
	].map(([state, rows]) => [
		`shell-sidebar-attention-badges--${state}`,
		1024,
		900,
		{
			expect: {
				pollMs: 8000,
				expression: `document.querySelectorAll('[data-browser-attention-row]').length === ${rows}`,
				message: `the sidebar lists ${rows} browser notification rows`,
			},
		},
	]),
	["shell-app-shell--agents", 1280, 800],
	["shell-app-shell--agents", 1000, 800],
	["shell-app-shell--agents", 900, 800],
	["shell-app-shell--agents", 800, 800],
	/*
	 * THE CLASS CONTROL, on the Agents view (`agent-class.stories.tsx`).
	 *
	 * WHY THESE ELEVEN AND NOT ONE. The brief asks for the four states a reader
	 * meets on the page — loading, empty, error, populated — and the populated
	 * state is two: the class an agent is in and the class the switch produces,
	 * which are only judgeable as a PAIR. So `reactive` and `proactive` are the
	 * two ends the section renders, `switched-on` and `switch-refused` are the
	 * same pair reached by PRESSING the control (the round trip, and the revert),
	 * and `loading`/`empty` are the page states the section has to behave itself
	 * in.
	 *
	 * THE OTHER FIVE ANSWER ROUND 2 RATHER THAN THE BRIEF, and each one closes a
	 * hole a reviewer named: `renamed-seat` and `renamed-seat-switched` because
	 * the name a reader sees was never photographed (UX U3), `long-named-seat`
	 * and the two narrow `proactive` rows because the row below 1280 px had no
	 * frame at all and the designer could not sign it off (D2).
	 *
	 * THE NARROW ROWS CARRY THEIR OWN `dir`: one story can write several
	 * directories, and the alternative - two rows over the same story id - would
	 * have had the second overwrite the first's twelve frames at a different size,
	 * which is the trap the STORIES header describes.
	 *
	 * THE PRESS ROWS PRESS THE CLASS SWITCH THROUGH THE INPUT PIPELINE, not with a
	 * script call: `element.click()` is treated as keyboard-ish by Blink for
	 * `:focus-visible`, so a programmatic switch would photograph a focus ring a
	 * mouse user never sees on the one control these frames exist to judge (the
	 * same distinction the credential-pill pressed row above states). The story
	 * holds `data-capture-pending` until the pressed state has SETTLED, which is
	 * what keeps the shutter off the pending window.
	 */
	["agents-class--reactive", 1280, 1000],
	["agents-class--proactive", 1280, 1000],
	/*
	 * The packaged starter: a shipped agent nobody has installed, which is the
	 * one state where the switch writes an INSTALL first (the profile route
	 * updates a row, and a starter has none) and the only state that carries the
	 * third sentence under the control. Twelve frames, and the state a fresh
	 * install's chief of staff is actually in.
	 */
	["agents-class--packaged-starter", 1280, 1000],
	[
		"agents-class--switched-on",
		1280,
		1000,
		{ press: '[data-testid="agent-class-switch"]' },
	],
	[
		"agents-class--switch-refused",
		1280,
		1000,
		{ press: '[data-testid="agent-class-switch"]' },
	],
	["agents-class--loading", 1280, 1000],
	["agents-class--empty", 1280, 1000],
	/*
	 * The narrow pair, on the populated proactive row: the detail column takes the
	 * full width under ~1000px, so these are the widths where the section's own
	 * wrapping, the switch's target and the two sentences are stretched by a
	 * layout the 1280 frames never show.
	 */
	/*
	 * PARKED AT THE PANE'S END, not left at rest: the pane is taller than these
	 * viewports, so the resting frame of a 600px window is the top of the page and
	 * the section this change is about sits below it - a frame captioned with a
	 * subject no pixel contains, which is the failure the `scrollTo` note in the
	 * STORIES header records.
	 *
	 * WHY THE END RATHER THAN THE SECTION'S OWN TOP: the pane is too SHORT to park
	 * the section against the top - at 800px the maximum scroll leaves it 208px
	 * down, so `scrollTo` is refused by the rig's own guard instead of quietly
	 * filing a frame that is not the state its name claims. Parking the end is
	 * reachable and puts the section in view above the composer.
	 */
	[
		"agents-class--proactive",
		800,
		800,
		{ dir: "proactive-800", scrollToEnd: "[data-agents-pane]" },
	],
	[
		"agents-class--proactive",
		600,
		800,
		{ dir: "proactive-600", scrollToEnd: "[data-agents-pane]" },
	],
	["agents-class--renamed-seat", 1280, 1000],
	[
		"agents-class--renamed-seat-switched",
		1280,
		1000,
		{ press: '[data-testid="agent-class-switch"]' },
	],
	/*
	 * THE LONG NAME, AT REST, at both widths - and deliberately NOT parked like
	 * the two rows above. The name is on the HEADER and the roster row, and the
	 * pane's end is where neither of them is: a parked frame of this state would
	 * be captioned with a subject it does not contain, which is the failure D2's
	 * own note in the STORIES header describes. At 1280 the roster row is in the
	 * frame beside the header; at 800 the roster steps aside and the header keeps
	 * the name, which is the pair the designer judges truncation against.
	 */
	["agents-class--long-named-seat", 1280, 1000],
	["agents-class--long-named-seat", 800, 800],
	["shell-app-shell--settings-appearance", 1280, 800],
	["shell-app-shell--settings", 1280, 800],
	["shell-app-shell--agents-empty", 1280, 800],
	["shell-app-shell--rail-collapsed", 1280, 800],
	/*
	 * THE DOCK, IN THE SHELL THAT DECIDES ITS TOP EDGE (canvas chrome, 2026-09-27).
	 *
	 * These two rows exist because the pane's own set cannot carry the operator's
	 * report: `canvas-workspace` and `chat-run-panel` are both `SplitFrame`, so no
	 * frame in either contains the rail the dock is meant to contrast with or the
	 * 32px lane that decides where the dock's ground starts - the only ground pair
	 * in shot is the dock against the conversation, which are the same token now
	 * (ΔE00 0), and the pair the change actually relies on appears in none of them
	 * (design review round 1, D2). This set already mounts the real rail, so the
	 * dock's frames belong here: `app.tsx` composes `ChatLayout` with
	 * `SidebarNavigation` beside `<main>`, and the story is that composition with a
	 * conversation stand-in in place of the one that needs a live session.
	 *
	 * A row is also how a NEW story becomes capturable at all: `--only` filters
	 * this literal, so a story that is not declared here is invisible to every pass,
	 * however it looks in the index (measured: `--only=shell-app-shell--chat-dock-files
	 * --dirs= matched no story`, and the message names the two filters rather than
	 * the missing row).
	 */
	/*
	 * #872: THE PANEL RAIL IN THE SHELL. Every `ChatDock*` arm now mounts the rail
	 * through the shell's own host, and each row below states at shutter time what
	 * the frame is a claim about: the host is 44px wide and ends on the window's
	 * edge, `data-slot-edge` is still the pane's own leading edge (the rail is a
	 * sibling AFTER the measured column, so the resolver's arithmetic is untouched),
	 * the pane ends where the rail begins, and the lit item is the pane that is
	 * drawn. The narrow pair (1192 -> a 408px dock, 1180 -> 396px) also asserts that
	 * the pane's own close control stays inside the pane and clear of the rail, and
	 * that its 40px bar does not overflow: the tools zone gives way first.
	 *
	 * THE ISSUE SAID 408 AT 1180. It is 396 at 1180 and 408 at 1192 (260 sidebar +
	 * 44 rail + 480 chat floor leaves `window - 784`), which is why both are rows.
	 * The BEFORE half of every pair is `shell-app-shell/panel-rail-before/`, taken by
	 * the recipe its README carries; it is not a row because a sweep of this tree can
	 * never take it.
	 */
	/*
	 * THE PANEL RAIL'S OWN STATES (#872), one frame per state, both themes: the
	 * run trigger's two dot inks, the browser badge at one and at the cap, the
	 * console blip in both inks, the files dot, each item lit, and the draft route
	 * where all six doors are present too (the always-visible rail, D1). The frames
	 * are small on purpose (the rail is 44px wide) and 256 tall, the seven-door
	 * rail's height (220 until the linked-projects door, 2026-11-15); the shell
	 * arms above carry the geometry.
	 */
	["navigation-panel-rail--idle", 132, 256],
	["navigation-panel-rail--run-attention", 132, 256],
	["navigation-panel-rail--run-activity", 132, 256],
	["navigation-panel-rail--browser-one", 132, 256],
	["navigation-panel-rail--browser-at-cap", 132, 256],
	["navigation-panel-rail--console-blip", 132, 256],
	["navigation-panel-rail--console-blip-resting", 132, 256],
	["navigation-panel-rail--canvas-files", 132, 256],
	["navigation-panel-rail--projects-linked", 132, 256],
	["navigation-panel-rail--projects-open", 132, 256],
	["navigation-panel-rail--run-open", 132, 256],
	["navigation-panel-rail--browser-open", 132, 256],
	["navigation-panel-rail--console-open", 132, 256],
	["navigation-panel-rail--canvas-open", 132, 256],
	["navigation-panel-rail--draft-route", 132, 256],
	/* ROUND 1, design D2/D4 and the three frames design listed as missing: the
	   focused LIT item (ring and bar together), the capped badge on the LIT item,
	   and the console blip with its own pane open. The non-brand-palette proof (sage
	   and iceberg) is these same stories captured with `--themes`. */
	["navigation-panel-rail--browser-open-focused", 132, 256],
	["navigation-panel-rail--browser-open-at-cap", 132, 256],
	["navigation-panel-rail--console-open-blip", 132, 256],
	/*
	 * THE BOUND CHORD IN THE TOOLTIP (#928), the pair: the console ships
	 * `primary+j` and its tooltip prints it in both registers, while an action
	 * that ships unbound prints no parens at all. The rig's own pointer opens
	 * the tooltip — `hoverSettleMs` 500 clears the wrapper's 400ms delay — and
	 * the frame is 360 wide because a tooltip opens LEFT of its item and the
	 * 132px rail-only frame would clip the sentence these two frames exist for.
	 *
	 * THE POLL GATES THE DRAW, NOT THE TOOLTIP (rig repair, design leg 1): these
	 * rows carried no `expect` expression, and the hover's single selector read
	 * — like the claims themselves — could beat the story's mount under load, so
	 * each row now polls for its item first. A story that never draws still
	 * fails; the poll cannot turn that into a pass.
	 */
	[
		"navigation-panel-rail--console-chord-tooltip",
		360,
		256,
		{
			hover: '[data-panel-rail-item="console"]',
			hoverSettleMs: 500,
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const item = document.querySelector('[data-panel-rail-item="console"]');
					if (!item) return "the console rail item is not rendered";
					return true;
				})()`,
				message:
					"the rail is drawn before the pointer is moved at the console item",
			},
			expectSentence: {
				selector: '[role="tooltip"]',
				includes: "Open console (Ctrl+J)",
			},
		},
	],
	[
		"navigation-panel-rail--browser-no-chord",
		360,
		256,
		{
			hover: '[data-panel-rail-item="browser"]',
			hoverSettleMs: 500,
			expect: {
				pollMs: 30000,
				expression: `(() => {
					const item = document.querySelector('[data-panel-rail-item="browser"]');
					if (!item) return "the browser rail item is not rendered";
					return true;
				})()`,
				message:
					"the rail is drawn before the pointer is moved at the browser item",
			},
			expectSentence: {
				selector: '[role="tooltip"]',
				equals: "Open browser",
			},
		},
	],
	/*
	 * WINDOWS/LINUX CAPTION CLEARANCE - SIMULATED, NOT PHOTOGRAPHED (#872). This
	 * host is macOS, so no frame here can show the OS buttons; these three arms set
	 * the integrated/trailing attributes and override `--chrome-inset-end` (138px) and
	 * `--chrome-inset-end-h` (40px) with a default Windows window's values
	 * (`useWindowsChromeSimulation`), so the frame is the LAYOUT's answer to them.
	 * The shutter-time claims are the change's own: the rail's first item starts
	 * below the 40px caption area; with no pane the header's action cluster ends 94px
	 * (138 - 44) short of the window's edge, with a pane open its close control does,
	 * and on a route with no rail (settings) the fleet drawer keeps the FULL 138px.
	 */
	[
		"shell-app-shell--windows-caption-no-pane",
		1280,
		900,
		{
			dir: "windows-caption-no-pane-SIMULATED",
			expect: {
				expression: `(() => {
					const host = document.querySelector("[data-panel-rail-host]");
					const first = document.querySelector("[data-panel-rail-item]");
					const spacer = document.querySelector(".chrome-reserve-trailing");
					if (!host || !first || !spacer) return "the frame is missing the rail, its first item or the header's trailing spacer";
					if (first.getBoundingClientRect().top < 40) return "the rail's first item starts at " + first.getBoundingClientRect().top + ", inside the 40px caption area";
					const width = spacer.getBoundingClientRect().width;
					if (Math.abs(width - 94) > 0.5) return "the header's trailing spacer is " + width + "px wide, expected 94 (138 - the rail's 44); the pre-rail reservation was 138";
					return true;
				})()`,
				message:
					"simulated Windows chrome: the rail's first item clears the 40px caption area and the header's trailing spacer keeps only the remainder, 94px = 138 - 44 (#872)",
			},
		},
	],
	[
		"shell-app-shell--windows-caption-pane-open",
		1280,
		900,
		{
			dir: "windows-caption-pane-open-SIMULATED",
			expect: {
				expression: `(() => {
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					const close = pane?.querySelector('[aria-label="Close browser"]');
					const first = document.querySelector("[data-panel-rail-item]");
					if (!pane || !close || !first) return "the frame is missing the pane, its close control or the rail";
					if (first.getBoundingClientRect().top < 40) return "the rail's first item starts inside the caption area";
					const paneRight = pane.getBoundingClientRect().right;
					const gap = paneRight - close.getBoundingClientRect().right;
					if (gap < 94 - 1 || gap > 94 + 16) return "the close control ends " + gap + "px inside the pane's trailing edge, expected about 94 plus the toolbar's own padding, not the old 138";
					return true;
				})()`,
				message:
					"simulated Windows chrome: with a pane open its close control keeps only the remainder (138 - 44) of the caption reservation (#872)",
			},
		},
	],
	[
		"shell-app-shell--windows-caption-fleet-asks-on-settings",
		1280,
		900,
		{
			dir: "windows-caption-fleet-asks-on-settings-SIMULATED",
			expect: {
				expression: `(() => {
					if (document.querySelector("[data-panel-rail-host]")?.getBoundingClientRect().width > 0) return "a rail is mounted on settings";
					const pane = document.querySelector('[data-tour-tag="ask-fleet-slot"]');
					if (!pane) return "the fleet asks drawer is not mounted";
					const close = pane.querySelector('button[aria-label^="Close"]');
					if (!close) return "no close control in the fleet drawer";
					const gap = pane.getBoundingClientRect().right - close.getBoundingClientRect().right;
					if (gap < 138 - 1) return "the close control ends " + gap + "px inside the edge: the full 138px reservation is missing on a route with no rail";
					return true;
				})()`,
				message:
					"simulated Windows chrome: with no rail on settings the fleet drawer keeps the FULL 138px reservation (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-browser",
		1280,
		900,
		{
			dir: "browser-open",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"browser-pane-slot\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "browser") return "the rail lights [" + pressed.join(",") + "], expected [browser]";
					return true;
				})()`,
				message:
					"the rail must sit on the window's edge at 44px, light only the drawn pane (browser) and leave data-slot-edge on the pane's leading edge (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-console",
		1280,
		900,
		{
			dir: "console-open",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"console-pane-slot\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="console-pane-slot"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "console") return "the rail lights [" + pressed.join(",") + "], expected [console]";
					return true;
				})()`,
				message:
					"the rail must sit on the window's edge at 44px, light only the drawn pane (console) and leave data-slot-edge on the pane's leading edge (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-browser",
		1192,
		900,
		{
			dir: "browser-narrow-1192",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"browser-pane-slot\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "browser") return "the rail lights [" + pressed.join(",") + "], expected [browser]";
					if (Math.abs(paneBox.width - 408) > 1) return "the dock is " + paneBox.width + "px, expected 408";
					const close = pane.querySelector('[aria-label="Close browser"]');
					if (!close) return "no Close browser control in the pane";
					const closeBox = close.getBoundingClientRect();
					if (closeBox.left < paneBox.left || closeBox.right > paneBox.right + 0.5) return "the close control (" + closeBox.left + ".." + closeBox.right + ") leaves the pane (" + paneBox.left + ".." + paneBox.right + ")";
					if (closeBox.right > railBox.left) return "the close control reaches the rail (" + closeBox.right + " > " + railBox.left + ")";
					const bar = close.closest(".h-10");
					if (!bar) return "the pane's 40px bar was not found";
					if (bar.scrollWidth > bar.clientWidth + 1) return "the bar overflows (" + bar.scrollWidth + " > " + bar.clientWidth + "): the tools zone did not give way before the close control";
					return true;
				})()`,
				message:
					"at 1192 the browser dock is 408px (window - 784), its close control stays inside it and the bar does not overflow (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-browser",
		1180,
		900,
		{
			dir: "browser-narrow-1180",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"browser-pane-slot\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "browser") return "the rail lights [" + pressed.join(",") + "], expected [browser]";
					if (Math.abs(paneBox.width - 396) > 1) return "the dock is " + paneBox.width + "px, expected 396";
					const close = pane.querySelector('[aria-label="Close browser"]');
					if (!close) return "no Close browser control in the pane";
					const closeBox = close.getBoundingClientRect();
					if (closeBox.left < paneBox.left || closeBox.right > paneBox.right + 0.5) return "the close control (" + closeBox.left + ".." + closeBox.right + ") leaves the pane (" + paneBox.left + ".." + paneBox.right + ")";
					if (closeBox.right > railBox.left) return "the close control reaches the rail (" + closeBox.right + " > " + railBox.left + ")";
					const bar = close.closest(".h-10");
					if (!bar) return "the pane's 40px bar was not found";
					if (bar.scrollWidth > bar.clientWidth + 1) return "the bar overflows (" + bar.scrollWidth + " > " + bar.clientWidth + "): the tools zone did not give way before the close control";
					return true;
				})()`,
				message:
					"at 1180 the browser dock is 396px (NOT 408: the issue's figure is the 1192 window), its close control stays inside it and the bar does not overflow (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-browser",
		900,
		900,
		{
			dir: "browser-narrow-900",
			expect: {
				expression: `(() => {
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!pane || !host) return "the frame is missing the pane or the rail host";
					const paneBox = pane.getBoundingClientRect();
					if (Math.abs(paneBox.width - 320) > 1) return "the dock is " + paneBox.width + "px, expected 320";
					const bar = pane.querySelector('[data-tour-tag="browser-pane-header"]');
					const conv = pane.querySelector('[data-tour-tag="browser-pane-scope-conversation"]');
					const all = pane.querySelector('[data-tour-tag="browser-pane-scope-all"]');
					const close = pane.querySelector('[data-tour-tag="browser-pane-close"]');
					if (!bar || !conv || !all || !close) return "the pane's bar is missing the switch or the close control";
					if (bar.scrollWidth > bar.clientWidth + 1) return "the bar overflows (" + bar.scrollWidth + " > " + bar.clientWidth + ")";
					const c = conv.getBoundingClientRect(), a = all.getBoundingClientRect(), x = close.getBoundingClientRect();
					if (c.right > a.left + 0.5) return "This conversation (..." + c.right + ") overlaps All tabs (" + a.left + "...)";
					if (a.right > x.left + 0.5) return "All tabs (..." + a.right + ") overlaps Close browser (" + x.left + "...) by " + (a.right - x.left) + "px";
					if (a.right > paneBox.right + 0.5 || x.right > paneBox.right + 0.5) return "a control leaves the pane";
					return true;
				})()`,
				message:
					"at 900 the browser dock is 320px and the bar's three members do not overlap or overflow: the title sheds below 330px of pane and the switch shrinks before the close control moves (#872, design D5)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-browser",
		800,
		900,
		{
			dir: "browser-narrow-800",
			expect: {
				expression: `(() => {
					const pane = document.querySelector('[data-tour-tag="browser-pane-slot"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!pane || !host) return "the frame is missing the pane or the rail host";
					const paneBox = pane.getBoundingClientRect();
					if (Math.abs(paneBox.width - 220) > 1) return "the dock is " + paneBox.width + "px, expected 220";
					const bar = pane.querySelector('[data-tour-tag="browser-pane-header"]');
					const conv = pane.querySelector('[data-tour-tag="browser-pane-scope-conversation"]');
					const all = pane.querySelector('[data-tour-tag="browser-pane-scope-all"]');
					const close = pane.querySelector('[data-tour-tag="browser-pane-close"]');
					if (!bar || !conv || !all || !close) return "the pane's bar is missing the switch or the close control";
					if (bar.scrollWidth > bar.clientWidth + 1) return "the bar overflows (" + bar.scrollWidth + " > " + bar.clientWidth + ")";
					const c = conv.getBoundingClientRect(), a = all.getBoundingClientRect(), x = close.getBoundingClientRect();
					if (c.right > a.left + 0.5) return "This conversation (..." + c.right + ") overlaps All tabs (" + a.left + "...)";
					if (a.right > x.left + 0.5) return "All tabs (..." + a.right + ") overlaps Close browser (" + x.left + "...) by " + (a.right - x.left) + "px";
					if (a.right > paneBox.right + 0.5 || x.right > paneBox.right + 0.5) return "a control leaves the pane";
					return true;
				})()`,
				message:
					"at 800 the browser dock is 220px and the bar's three members do not overlap or overflow: the title sheds below 330px of pane and the switch shrinks before the close control moves (#872, design D5)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-asks-covering-browser",
		1280,
		900,
		{
			dir: "asks-covering-browser",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"ask-drawer-slot\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="ask-drawer-slot"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "") return "the rail lights [" + pressed.join(",") + "], expected []";
					return true;
				})()`,
				message:
					"while the asks drawer holds the slot the rail lights NOTHING, though the browser's pane is the one the drawer borrowed from (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-files",
		1280,
		900,
		{
			dir: "chat-dock-files",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"canvas-dock\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="canvas-dock"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "canvas") return "the rail lights [" + pressed.join(",") + "], expected [canvas]";
					return true;
				})()`,
				message:
					"the canvas dock's rail must be 44px on the window's edge with only the canvas lit (#872)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-run-panel",
		1280,
		900,
		{
			dir: "chat-dock-run-panel",
			expect: {
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const host = document.querySelector("[data-panel-rail-host]");
					if (!lane || !column || !host) return "the frame is missing the lane, the column or the rail host";
					const railBox = host.getBoundingClientRect();
					if (Math.abs(railBox.width - 44) > 0.5) return "the rail host is " + railBox.width + "px wide, expected 44";
					if (Math.abs(railBox.right - window.innerWidth) > 1) return "the rail ends at " + railBox.right + ", the window at " + window.innerWidth + " - it is not on the window's edge";
					if (Math.abs(column.getBoundingClientRect().right - railBox.left) > 1 && !document.querySelector('[data-tour-tag=\"run-panel-dock\"]')) return "the column does not end where the rail begins";
					if (!document.querySelector("[data-panel-rail][role=toolbar]")) return "the rail is not a toolbar";
					const pane = document.querySelector('[data-tour-tag="run-panel-dock"]');
					if (!pane) return "the pane is not mounted";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the pane starts at " + paneBox.left + " - the lane's stop is no longer the pane's leading edge";
					if (Math.abs(paneBox.right - railBox.left) > 1) return "the pane ends at " + paneBox.right + " but the rail begins at " + railBox.left + " - something sits between them";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "run") return "the rail lights [" + pressed.join(",") + "], expected [run]";
					return true;
				})()`,
				message:
					"the run panel dock's rail must be 44px on the window's edge with only run details lit (#872)",
			},
		},
	],
	/*
	 * THE ALWAYS-VISIBLE RAIL (D1/D3): all six doors on a draft with nothing open,
	 * and each notice a door opens where its pane cannot act - code review on a
	 * draft, on a server without `features.code_requests`, while the capability is
	 * read, unpaired and on its two load errors; and run details while its frame is
	 * read and once that read has failed (design round 1, D1/D5). Each row asserts
	 * the six doors, the one lit door, the notice's own state attribute and its
	 * drawn sentence at shutter time (`railNoticeExpect`).
	 */
	[
		"shell-app-shell--chat-draft-rail",
		1280,
		900,
		{
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const ids = [...document.querySelectorAll("[data-panel-rail-item]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (ids.join(",") !== "run,ask,browser,console,canvas,code") return "the rail shows [" + ids.join(",") + "], expected all six doors";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "") return "the rail lights [" + pressed.join(",") + "], expected []";
					
					return true;
				})()`,
				message: "the always-visible rail: six doors, nothing lit (D1/D3)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-code-on-draft",
		1280,
		900,
		railNoticeExpect("code", "code-draft", "Code review needs a conversation."),
	],
	[
		"shell-app-shell--chat-dock-code-below-version",
		1280,
		900,
		railNoticeExpect(
			"code",
			"code-below-version",
			"The Local Operator server doesn't serve code review yet.",
		),
	],
	[
		"shell-app-shell--chat-dock-run-reading",
		1280,
		900,
		railNoticeExpect("run", "run-reading", "Reading this conversation's run…"),
	],
	[
		"shell-app-shell--chat-dock-run-unreadable",
		1280,
		900,
		railNoticeExpect(
			"run",
			"run-unreadable",
			"Run details could not be read for this conversation.",
		),
	],
	[
		"shell-app-shell--chat-dock-code-checking",
		1280,
		900,
		railNoticeExpect(
			"code",
			"code-checking",
			"Checking whether the server serves code review…",
		),
	],
	[
		"shell-app-shell--chat-dock-code-unpaired",
		1280,
		900,
		railNoticeExpect(
			"code",
			"code-unpaired",
			"credential for the running Local Operator server was refused",
		),
	],
	[
		"shell-app-shell--chat-dock-code-unreachable",
		1280,
		900,
		railNoticeExpect(
			"code",
			"code-unreadable",
			"The Local Operator server is not answering.",
		),
	],
	[
		"shell-app-shell--chat-dock-code-outdated",
		1280,
		900,
		railNoticeExpect(
			"code",
			"code-unreadable",
			"Update the server and try again.",
		),
	],
	/*
	 * #868: THE SLOT RELEASED WHERE THE ROUTE CANNOT DRAW ITS PANE.
	 *
	 * One row per flag that outlives its route - the run panel's, handed back by
	 * the asks drawer's close, and the drawer's own, left open on a session
	 * scope - carried onto a draft, where neither pane can mount. The claim is
	 * read at shutter time: no pane beside the column, the column reaching the
	 * row's own edge, and the lane's stop (`data-slot-edge`, the same fact the
	 * canvas's mode is) on the column's right edge. A frame with the empty
	 * elevated band this issue reports fails the run rather than shipping.
	 *
	 * The BEFORE half of each pair is
	 * `docs/evidence/shell-app-shell/slot-release-before/`, taken by the recipe
	 * its README carries (this branch's story under `origin/main`'s store and
	 * `chat-content` modules); it is NOT a row here, because a sweep of this tree
	 * can never take it.
	 */
	/*
	 * THE RUN ARM CHANGED WITH THE ALWAYS-VISIBLE RAIL (D2): on a draft the run
	 * pane now DRAWS - its "needs a conversation" notice - so the claim is the
	 * opposite of #868's release for this one flag: the notice is mounted in the
	 * slot, the lane stops on its leading edge, the pane ends on the rail, and the
	 * rail lights Run details and nothing else, with all six doors present. The
	 * asks arm below still releases: the session drawer has no home on a draft.
	 */
	[
		"shell-app-shell--chat-dock-run-panel-on-draft",
		1280,
		900,
		{
			dir: "run-panel-on-draft",
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const host = document.querySelector("[data-panel-rail-host]");
					const pane = document.querySelector('[data-tour-tag="run-panel-dock"]');
					if (!lane || !host) return "the frame is missing the lane or the rail host";
					if (!pane) return "the run pane's slot is not mounted on the draft";
					const notice = pane.querySelector('[data-slot-pane-notice="run-draft"]');
					if (!notice) return "the slot does not carry the run pane's draft notice";
					const paneBox = pane.getBoundingClientRect();
					const edge = Number(lane.getAttribute("data-slot-edge"));
					if (Math.abs(edge - paneBox.left) > 1) return "data-slot-edge is " + edge + " but the notice starts at " + paneBox.left;
					if (Math.abs(paneBox.right - host.getBoundingClientRect().left) > 1) return "the notice does not end where the rail begins";
					const ids = [...document.querySelectorAll("[data-panel-rail-item]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (ids.join(",") !== "run,ask,browser,console,canvas,code") return "the rail shows [" + ids.join(",") + "], expected all six doors";
					const pressed = [...document.querySelectorAll("[data-panel-rail] [aria-pressed=true]")].map((el) => el.getAttribute("data-panel-rail-item"));
					if (pressed.join(",") !== "run") return "the rail lights [" + pressed.join(",") + "], expected [run]";
					return true;
				})()`,
				message:
					"on a draft with the run panel's flag up, the slot must draw the run notice beside a six-door rail with only run details lit (D1/D2)",
			},
		},
	],
	[
		"shell-app-shell--chat-dock-asks-on-draft",
		1280,
		900,
		{
			dir: "asks-on-draft",
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const row = document.querySelector('[data-tour-tag="pane-row"]');
					const pane = document.querySelector('[data-tour-tag="canvas-dock"], [data-tour-tag="ask-drawer-slot"]');
					if (!lane || !column || !row) return "the frame is missing the lane, the column or the row";
					if (pane) return "a pane is mounted on a route that cannot draw one";
					const edge = Number(lane.getAttribute("data-slot-edge"));
					const columnRight = column.getBoundingClientRect().right;
					const rowRight = row.getBoundingClientRect().right;
					if (Math.abs(columnRight - rowRight) > 1) return "the column stops at " + columnRight + ", the row ends at " + rowRight + " - the slot kept its width";
					if (Math.abs(edge - columnRight) > 1) return "the lane's stop is at " + edge + ", the column's edge is " + columnRight + " - the slot kept a band";
					return true;
				})()`,
				message:
					"on a draft with the session-scoped drawer's flag up, the slot must release: the column must reach the row's edge and the lane's stop must sit on the column (#868)",
			},
		},
	],
	/*
	 * #868, REVIEW R2: THE SAME ARM AT THE REPORTER'S WINDOW WIDTH. The sidebar's
	 * yield to the canvas family (`resolveSidebarLayout`'s last argument) only acts
	 * in 1024-1139px, so the 1280px rows above cannot show it: with the drawer's
	 * flag stale on a draft, a reader that trusts the bare flag still collapses the
	 * docked sidebar to the 56px strip there. The claim is read at shutter time -
	 * the sidebar is DOCKED (the conversation column starts past the 56px strip) and
	 * the released slot is as in the rows above. Its BEFORE half is
	 * `slot-release-before/asks-on-draft-1024/`, taken by the same swap recipe
	 * (three modules, since the shell is the reader this pair is about).
	 */
	[
		"shell-app-shell--chat-dock-asks-on-draft",
		1024,
		768,
		{
			dir: "asks-on-draft-1024",
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const lane = document.querySelector("[data-titlebar-lane]");
					const column = document.querySelector('[data-tour-tag="chat-column"]');
					const row = document.querySelector('[data-tour-tag="pane-row"]');
					const pane = document.querySelector('[data-tour-tag="canvas-dock"], [data-tour-tag="ask-drawer-slot"]');
					if (!lane || !column || !row) return "the frame is missing the lane, the column or the row";
					if (pane) return "a pane is mounted on a route that cannot draw one";
					const sidebar = column.getBoundingClientRect().left;
					if (sidebar < 200) return "the sidebar is " + sidebar + "px wide at 1024 - a flag with no pane behind it collapsed it to the strip";
					const edge = Number(lane.getAttribute("data-slot-edge"));
					const columnRight = column.getBoundingClientRect().right;
					if (Math.abs(edge - columnRight) > 1) return "the lane's stop is at " + edge + ", the column's edge is " + columnRight + " - the slot kept a band";
					return true;
				})()`,
				message:
					"at 1024px with the session-scoped drawer's flag stale on a draft, the docked sidebar must stay docked and the slot must release (#868, review R2)",
			},
		},
	],

	/*
	 * Settings, Application updates and info, in the state the operator reported:
	 * the app is current and the server trails, so one press of Check for updates
	 * offers the server release. The story scripts the whole answer - both
	 * channels' own events and the verdict the check returns - because the defect
	 * is the panel and the snackbar disagreeing.
	 *
	 * ONE TREE, NOT TWO (design round 2, D3). This comment used to say the pair was
	 * captured on two trees, "this one and a worktree at the pre-fix commit". It is
	 * not, and the set contains no pre-fix-tree capture: every frame here is a frame
	 * of THIS build, and the `before-the-fix` half is the same build rendering the
	 * verdict `origin/main` produced for this machine's readings - the producer's
	 * answer quoted, which is what `before-the-fix/`'s own section in this set's
	 * README says and why a panel-copy change moves that half too. The stale sentence
	 * was left by the round that rewrote that README for the same finding.
	 *
	 * Captured from a PRODUCTION Storybook build, because the button does not check
	 * at all when import.meta.env.DEV is true; see the story's own note.
	 */
	[
		"settings-app-updates-section--server-update-offered",
		900,
		/*
		 * 572, WITH EVERY OTHER STATE OF THIS SURFACE, and it is the app's own
		 * MINIMUM window rather than a convenient frame: `WINDOW_MIN_HEIGHT = 600`
		 * minus the 28px of chrome the renderer does not own. This set used to be
		 * captured at two heights - 460 here and 900x620 for the states the
		 * serving-install change added - so the baseline could not be laid beside the
		 * states it has to be told apart from: the pane's geometry differs, and in the
		 * 460 frames all four version columns and the whole button label are visible
		 * where the new ones have the card over them (design round 1, D2). One height
		 * for the whole surface makes the comparison the states exist for possible,
		 * and 572 is the one that also carries the supported worst case (D1).
		 */
		572,
	],

	/*
	 * The other half of the same story: both channels proved current, so the
	 * verdict carries the affirmation and no offer is raised. Captured here
	 * because the sentence is new copy - the removed button stories drew their
	 * own "latest version" alert from a channel event, which is a state the
	 * shipped button can no longer produce, so the sweep had no frame of the
	 * sentence the fix introduces. Not captured on a pre-fix tree: the
	 * affirmation exists only on this one.
	 */
	["settings-app-updates-section--all-current", 900, 572],

	/*
	 * THE STATE THE RECORD IS KEPT IN (design review round 1, D1), and the one
	 * whose sentence this round's fix changes: the record's target (0.30.0) is
	 * still AHEAD of the app, so the record stays - correctly - and the sentence
	 * must print the version that IS running (0.29.5, the card's own live reading)
	 * rather than the version captured when the failure was written (0.29.2). The
	 * two differ on this frame on purpose: a fixture whose record agreed with the
	 * machine could not tell the two readings apart, which is the whole defect.
	 */
	["settings-app-updates-section--record-kept-while-target-ahead", 900, 572],

	/*
	 * THE OPERATOR'S OWN MACHINE, and the pair no existing frame covers: an
	 * app-managed server three releases behind its published release, reported as
	 * up to date.
	 *
	 * `before-the-fix` is the verdict origin/main reached for this machine's state
	 * (the whole check affirmed, while the same pane's Server version row printed
	 * the older daemon it was talking to), and `server-behind-serving-install` is
	 * what the check answers for the same state now: an offer naming the SERVING
	 * install, no affirmation, and no package-manager command for an install no
	 * package manager owns.
	 *
	 * Both are captured from the SAME production build, because the difference
	 * between them is the verdict the main process produces rather than anything
	 * the renderer decides - the story scripts the producer's own answer, and the
	 * two answers are quoted with their log lines on the pull request. There is
	 * therefore no pre-fix tree to capture the first one on: the payload is a
	 * value here, not a function of the tree.
	 */
	[
		"settings-app-updates-section--before-the-fix",
		900,
		/*
		 * THE APP'S MINIMUM WINDOW, like every other state here (design round 1, D1
		 * and D2). Measured rather than guessed: this entry was 620 because at 460 the
		 * pane's own fixed panel clipped the Details block - the line that names the
		 * install the check judged - and a frame whose subject is the copy has to
		 * include the copy. 620 was the one height at which the CARD happened to fit,
		 * which turned the knob on the capture instead of on the card: at 572 the
		 * unbounded card ran 53px past the window with no scroll container to reach the
		 * tail, and the committed frame could not show that because it was never taken
		 * there. The card is bounded to the viewport now (see `UpdateContainer`), so
		 * the worst case fits the frame as a closed card.
		 */
		572,
	],
	["settings-app-updates-section--server-behind-serving-install", 900, 572],
	["settings-app-updates-section--serving-server-behind-install", 900, 572],

	/* Canvas: the second-largest surface, and the one with the data grids. */
	["canvas-workspace--markdown-document", 1280, 900],
	["canvas-workspace--markdown-format-menu", 1280, 900],
	["canvas-workspace--spreadsheet", 1280, 900],
	["canvas-workspace--code", 1280, 900],
	["canvas-workspace--code-focused", 1280, 900],
	["canvas-workspace--files", 1280, 900],
	/*
	 * The panel's completeness states, and the four media viewers.
	 *
	 * These are the stories the design round judges the two changes this branch
	 * added to the panel: the head that states what the scan has and has not read
	 * (`files-scanning`, `files-scan-stopped`, `files-scan-stopped-empty` - the
	 * three states the head has to answer for, including the one where it is the
	 * only thing on screen), and the one chrome idiom the four viewers now share
	 * (`pdf-viewer`, `image-viewer`, `audio-viewer`, `video-viewer`). The viewers
	 * read bytes over IPC, which the story installs a fixture for, so each frame
	 * shows a real picture rather than an "Opening…" line; the video frame is the
	 * one state the offline harness can produce, and `canvas.stories.tsx` says so
	 * at the story.
	 */
	["canvas-workspace--files-scanning", 1280, 900],
	["canvas-workspace--files-scan-stopped", 1280, 900],
	["canvas-workspace--files-scan-stopped-empty", 1280, 900],
	/*
	 * The states the LIST introduced, one frame each, because each is a claim a
	 * picture carries better than a sentence:
	 *
	 * - `files-narrow` is the dock's 400px end, which is the width the directory
	 *   line's decision was taken at: the two clashing rows keep their directory
	 *   there and every other row spends the line on its name.
	 * - `files-filtered` and `files-no-matches` are the query's two outcomes. Both
	 *   are driven through the panel's own field by their story's play function -
	 *   the count line under a query (`3 of 12 files`) and the escape hatch in the
	 *   body of an empty one are the two things a prop cannot photograph.
	 * - `files-scrolled` is the END of a forty-eight-row list at maximum scroll,
	 *   which is the operator's own report: before the fix the last rows sat in a
	 *   band the dock clipped and the scroller's padding was inside it. The story
	 *   throws if the list did not scroll and if the last row's bottom is past the
	 *   window, so a frame that arrives is a frame that measured its own claim; the
	 *   app-level number is asserted by `mentioned-files-app-proof.mjs --geometry`.
	 */
	["canvas-workspace--files-narrow", 1280, 900],
	["canvas-workspace--files-filtered", 1280, 900],
	["canvas-workspace--files-no-matches", 1280, 900],
	["canvas-workspace--files-scrolled", 1280, 900],
	/*
	 * THE STATES THE SET HAD NO PICTURE OF, one entry each (design round 1, D1 and
	 * D4). They are not decoration: the dock's own default width is 450px, the
	 * hierarchy's no-files branch had never been rendered, and the filter's empty
	 * body was the one copy on this surface no round had seen.
	 */
	["canvas-workspace--files-dock-default", 1280, 900],
	["canvas-workspace--files-media", 1280, 900],
	["canvas-workspace--files-single", 1280, 900],
	["canvas-workspace--files-filtered-empty", 1280, 900],
	["canvas-workspace--files-no-files", 1280, 900],
	["canvas-workspace--nothing-open-empty", 1280, 900],
	/*
	 * THE BLANK CANVAS AT THE DOCK'S 400px FLOOR (design round 2, D9). The two
	 * `nothing-open*` frames above render at the `CanvasFrame` default - 720px, with
	 * the row box measuring 718px inside it - where the action row has room and its
	 * `flex-wrap` never fires, so the state the row was fixed FOR had no picture and
	 * the round-1 record claimed one. This entry is that state: the three actions,
	 * with files, inside a 351px content box.
	 */
	["canvas-workspace--nothing-open-narrow", 1280, 900],
	/*
	 * THE ROW'S INTERACTIVE STATES (design round 1, D1), each driven by the rig
	 * rather than by a story's play function - because `:hover` is set only by real
	 * pointer input and a `:focus-visible` ring only by a real keyboard
	 * interaction, so a story that dispatched its own events would photograph the
	 * resting row and file it under a hover. `chat-sidebar-current-row` measured
	 * exactly that: its programmatic `.focus()` came back with the ground and no
	 * ring.
	 *
	 * Six entries over two stories, three states each at the dock's 720 and two at
	 * its 400px floor, plus the field's own clear control - which only exists while
	 * a query does, so it hangs off the query story rather than off these. The
	 * pointer frames wait for the reveal's transition (`hoverSettleMs`) instead of
	 * trusting that it landed.
	 */
	[
		"canvas-workspace--files-row-states",
		1280,
		900,
		{
			dir: "files-row-hover",
			hover: '[data-tour-tag="file-row"]:nth-child(3) > button',
			hoverSettleMs: 400,
		},
	],
	[
		"canvas-workspace--files-row-states",
		1280,
		900,
		{
			dir: "files-row-focused",
			tabTo: '[data-tour-tag="file-row"]:nth-child(3) > button',
		},
	],
	[
		"canvas-workspace--files-row-states",
		1280,
		900,
		{
			dir: "files-row-actions-hover",
			hover:
				'[data-tour-tag="file-row"]:nth-child(3) [aria-label="File actions"]',
			hoverSettleMs: 400,
		},
	],
	[
		"canvas-workspace--files-row-states-narrow",
		1280,
		900,
		{
			dir: "files-row-hover-narrow",
			hover: '[data-tour-tag="file-row"]:nth-child(3) > button',
			hoverSettleMs: 400,
		},
	],
	[
		"canvas-workspace--files-row-states-narrow",
		1280,
		900,
		{
			dir: "files-row-focused-narrow",
			tabTo: '[data-tour-tag="file-row"]:nth-child(3) > button',
		},
	],
	[
		"canvas-workspace--files-filtered",
		1280,
		900,
		{
			dir: "files-filtered-clear-hover",
			hover: '[aria-label="Clear search"]',
			hoverSettleMs: 400,
		},
	],
	/*
	 * The blank canvas, with the conversation's own file count on its Files action.
	 * The third way out of the dead end this state used to be.
	 */
	["canvas-workspace--nothing-open", 1280, 900],
	["canvas-workspace--pdf-viewer", 1280, 900],
	["canvas-workspace--image-viewer", 1280, 900],
	["canvas-workspace--audio-viewer", 1280, 900],
	["canvas-workspace--video-viewer", 1280, 900],
	["canvas-workspace--variables", 1280, 900],
	/* The other seven states the code-memory panel defines. They are separate
	   stories rather than one story with a knob because each is a claim about
	   what the panel SAYS when the backend answers differently - and two of them
	   (no kernel, a draft) are claims about what it does not say, which a
	   populated frame cannot show. */
	["canvas-workspace--variables-empty-with-kernel", 1280, 900],
	["canvas-workspace--variables-no-kernel", 1280, 900],
	["canvas-workspace--variables-draft", 1280, 900],
	["canvas-workspace--variables-busy", 1280, 900],
	["canvas-workspace--variables-unsupported", 1280, 900],
	["canvas-workspace--variables-backend-too-old", 1280, 900],
	/* The refusal toast, driven through the real form by the story's play
	   function: the only frame in this set whose subject is a control's
	   outcome rather than a rest state. */
	["canvas-workspace--variables-write-refused", 1280, 900],
	/* The six states remediation round 1 added, each because a round named the
	   claim it could not judge from the frames that existed (design D2/D3/D5,
	   the backend's truncation edge, and the failure branch whose copy still
	   carried the advice this PR retires). */
	["canvas-workspace--variables-backend-unreachable", 1280, 900],
	/*
	 * The panel's FIRST question failing, as distinct from the read failing:
	 * the capabilities query rejects, so the panel cannot say whether the
	 * backend is old or absent and quotes the transport (design round 2, D4).
	 */
	["canvas-workspace--variables-capabilities-unreachable", 1280, 900],
	["canvas-workspace--variables-truncated", 1280, 900],
	["canvas-workspace--variables-row-actions", 1280, 900],
	["canvas-workspace--variables-uneditable-row", 1280, 900],
	["canvas-workspace--variables-delete-confirm", 1280, 900],
	["canvas-workspace--diff-review", 1280, 900],
	["canvas-workspace--edit-prompt", 1280, 900],
	/* The canvas pane's fourth view (this change): the settled goals, as the pane
	   draws them at the dock's default width and at its own 400px floor.

	   WHY THESE TWO AND NOT ONE. The view's EMPTY state and its CAPPED state are
	   different sentences - `No goals completed yet` names the next action, while a
	   capped list has to say that older settled goals are not carried here - and
	   `GoalHistoryEmptyAndCapped` is the only story that renders both, because a
	   frame showing only the empty one would be evidence for the state that is not
	   the risk: a truncated list must not read as a complete one. `GoalHistory` is
	   the populated band pair (the default dock width beside the 400px floor, where
	   the pane's own behaviour is decided rather than argued), and the three fixture
	   entries it seeds are the view's own grammar - a judge-settled `done` with a
	   long reason, a `superseded` goal with an empty one, and a goal at the entry
	   clip's own limit so the row's truncation is the browser's. */
	["canvas-workspace--goal-history", 1280, 900],
	["canvas-workspace--goal-history-empty-and-capped", 1280, 900],
	/* The pane's side of the capability gate (UX round 1, U4): a backend without the
	   goal lifecycle gets THREE segments and no `Goals` view. An absence is only
	   evidence beside the four-segment chrome every other canvas frame shoots, and
	   until QA round 2's Q-1 fixed the story's frame it rendered Storybook's failure
	   panel, so the row was left out rather than photographing an error. Same size
	   as `goal-history` because it is the same two-band pair (dock default and the
	   400px floor). */
	["canvas-workspace--canvas-without-the-goal-lifecycle", 1280, 900],

	["agent-hub-page--grid", 1280, 900],
	/*
	 * The rest of the hub's states, and why the sweep grew with this change.
	 * `grid` alone photographed one of the six things the surface can look like,
	 * so "the hub is empty", "the hub is loading" and "the hub refused" had no
	 * frames at all - and two of the three are unreachable by hand on a working
	 * machine, which is what a story is for.
	 */
	["agent-hub-page--signed-in", 1280, 900],
	["agent-hub-page--loading", 1280, 900],
	["agent-hub-page--empty", 1280, 900],
	["agent-hub-page--load-failed", 1280, 900],
	["agent-hub-page--empty-category", 1280, 900],
	["agent-hub-page--page-change-keeps-the-grid", 1280, 900],
	/*
	 * The states design round 1 asked for by name (D8) plus the width D5 is
	 * about: the search miss, the scope switched to description, a non-default
	 * sort, the focused control, and the grid at 920px — which is where the
	 * page's own `minmax(17.5rem,1fr)` lands on two columns beside the rail, with
	 * counts in the six- and seven-character range.
	 */
	["agent-hub-page--viewer-state-unknown", 1280, 900],
	["agent-hub-page--search-miss", 1280, 900],
	["agent-hub-page--scope-switched", 1280, 900],
	["agent-hub-page--sorted-by-name", 1280, 900],
	["agent-hub-page--focused-search", 1280, 900],
	["agent-hub-page--narrow-columns", 920, 900],
	/*
	 * The organization surfaces (local-operator-ui PR H, design §8.4). Four states,
	 * all of them unreachable by hand on a working machine: an org scope needs an
	 * organization with a plan, a lapsed plan needs a subscription to lapse, and a
	 * revoked membership cannot be revoked from the app. That is what a story is
	 * for — and each frame carries a claim the source alone cannot show (the badge
	 * naming the organization, a card footer with no heart, "no access" rendered as
	 * a state rather than as the outage panel, and a roster with a pull action).
	 */
	["agent-hub-page--org-scope-selected", 1280, 900],
	["agent-hub-page--org-teams", 1280, 900],
	["agent-hub-page--org-empty", 1280, 900],
	["agent-hub-page--org-plan-lapsed", 1280, 900],
	["agent-hub-page--org-access-revoked", 1280, 900],
	/*
	 * The hub's browse bar and Teams view (operator report, 2026-09-29: teams were
	 * a roster under the grid, the scope a select, the pager an off-centre box).
	 * `org-teams` is the same id as before and now photographs the promoted Teams
	 * tab over a POPULATED grid; the rest are new states of the same surface:
	 * the roster's empty and loading arms, the plan refusal read from the Teams
	 * view, the PUBLIC-scope explanation (teams are organization-only, so it is a
	 * state and not a list) in its signed-in and signed-out shapes, and the pager
	 * footer at both widths - one row of cards keeps it inside the frame.
	 */
	["agent-hub-page--org-teams-empty", 1280, 900],
	/*
	 * The Teams summary rows (operator report, 2026-09-30: "just a list view, it
	 * doesn't show a lot of information"). `org-teams` and `org-teams-loading` keep
	 * their ids and are RE-SHOT as the before/after pair; the rest are new. A narrow
	 * frame needs its OWN story because the per-state directory is named from the
	 * story id. The six-row set is one row per awkward shape (long description with
	 * an unbroken token, nine slots, every optional field absent, no manager, a
	 * description past the expanded ceiling), and the expanded pair opens three of
	 * them by pressing their triggers.
	 */
	["agent-hub-page--org-teams-narrow", 920, 900],
	["agent-hub-page--org-teams-varied", 1280, 900],
	["agent-hub-page--org-teams-varied-narrow", 920, 900],
	["agent-hub-page--org-teams-expanded", 1280, 900],
	["agent-hub-page--org-teams-expanded-narrow", 920, 900],
	["agent-hub-page--org-teams-loading", 1280, 900],
	["agent-hub-page--org-teams-plan-lapsed", 1280, 900],
	["agent-hub-page--teams-public-scope", 1280, 900],
	["agent-hub-page--teams-signed-out", 1280, 900],
	/*
	 * The public catalogue's own states (2026-10-05): the read in flight, a hub
	 * with nothing published, a hub that refused the read (and the same fixture
	 * pressed, which recovers), a search that matches nothing, and one team's
	 * brief opened - the LIST form omits it, so that frame is a `getPublicTeam`.
	 * The pager on its last page rides along, where focus has moved to Previous.
	 */
	["agent-hub-page--teams-public-loading", 1280, 900],
	["agent-hub-page--teams-public-none", 1280, 900],
	["agent-hub-page--teams-public-unavailable", 1280, 900],
	["agent-hub-page--teams-public-search-miss", 1280, 900],
	["agent-hub-page--teams-public-brief", 1280, 900],
	/*
	 * The pull-FAILURE state, added by design round 1's D2 (agent review round
	 * 1, M1): the failure used to render below an open brief, so pressing Pull
	 * showed nothing — and no frame carried the state.
	 */
	["agent-hub-page--teams-public-pull-failed", 1280, 900],
	/*
	 * The header reflow at 920 (design round 2, D8): the pull failure and the open
	 * brief are the two states whose layout this change moved, and this family's
	 * captured siblings carry the narrow width, so the floor is shown rather than
	 * inferred from a 1280 frame.
	 */
	["agent-hub-page--teams-public-pull-failed-narrow", 920, 900],
	["agent-hub-page--teams-public-brief-narrow", 920, 900],
	/*
	 * The hub failing to ANSWER (a rejected `fetch`, status null) rather than
	 * answering 503: QA round 2, Q3 found only the 503 arm pictured, and the two
	 * carry different copy.
	 */
	["agent-hub-page--teams-public-unreachable", 1280, 900],
	["agent-hub-page--pager-last-page", 1280, 900],
	["agent-hub-page--teams-public-retry-recovers", 1280, 900],
	["agent-hub-page--pager-footer", 1280, 900],
	["agent-hub-page--pager-footer-narrow", 920, 900],
	/*
	 * The chat sidebar's Agents section, at the width that column actually is:
	 * the frame is the 360px panel inside a little ground, because the section is
	 * three rows and an action, and a 1280px frame of it would be a picture of the
	 * app's empty right-hand side.
	 */
	["chat-sidebar-agents--empty-with-shortcut", 420, 760],
	/*
	 * The same offer AFTER the reader dismissed it: the whole empty-state block
	 * leaves and the section is its heading and the create row. The dismissal is
	 * a real click in the story's play, like the batch frames below, so the
	 * frame is the component reacting rather than a prop that fakes the state.
	 */
	["chat-sidebar-agents--offer-dismissed", 420, 760],
	["chat-sidebar-agents--empty-without-shortcut", 420, 760],
	["chat-sidebar-agents--installed-with-builtins", 420, 760],
	["chat-sidebar-agents--all-installed", 420, 760],
	["chat-sidebar-agents--installing", 420, 760],
	/*
	 * The mid-run frame: a bar with a fill in it, which is the state the
	 * determinate treatment exists for and the one the set could not show.
	 */
	["chat-sidebar-agents--installing-mid-run", 420, 760],
	["chat-sidebar-agents--install-summary", 420, 760],
	/*
	 * THE ROSTER'S NAVIGATION (issue #663): the same 360px column, now with a
	 * twelve-agent roster. `long-roster` is the state the section filter exists
	 * for - cap-bound, ordered by use, the field drawn because of the cap;
	 * `roster-filtered` is that filter with four matches, drawing EVERY match so
	 * the one row the cap would have hidden (patch-reviewer) appears;
	 * `roster-no-match` is the empty answer, which says so rather than falling
	 * back to a list that ignores the query; and `pinned-first` is the pin press
	 * (a real click in the play, like the batch frames above), which lifts a
	 * never-used agent above the most recently used one.
	 */
	["chat-sidebar-agents--long-roster", 420, 760],
	/*
	 * THE SECTION'S RAISED CAP, AND ITS RELEASE (issue #765) - the two states the
	 * shrink affordance is judged on, taken on the ONE shipped story that carries
	 * a cap-bound, collapsible section: `chat-sidebar-agents--long-roster` draws
	 * twelve agents against the shipped eight-row cap, so it is the only scene in
	 * the sweep with both a `Show N more` foot to press and a
	 * `data-chat-section="agents"` disclosure to close. No new story was authored
	 * for this pair: the state under test is a PRESS SEQUENCE on an existing scene
	 * (what an entry's `press` array is for), and a fixture with rungs past
	 * twelve would have been a source change this lane does not own - so the
	 * ladder's deepest reachable rung is the one rung the fixture holds.
	 *
	 * `cap/grown` is that raised state: one press of the section's own foot, which
	 * takes the cap from 8 to 16, draws all twelve rows and REMOVES the foot
	 * (`expectGone` asserts it at the shutter, so a frame that still shows the
	 * foot fails rather than being filed as the grown state). The raise itself is
	 * untouched by this change, which is why the same frame is ALSO taken on the
	 * base tree (`cap-baseline/grown`) as the pair's control: a difference between
	 * those two halves would be a regression this fix owes an answer for.
	 *
	 * `cap/reopened` is the fix's own claim. The foot is pressed first (the cap is
	 * now raised), then the section's heading is pressed TWICE - the first press
	 * collapses the section, which is the edge the fix hangs the release on, the
	 * second re-expands it. The shipped shape must come BACK: eight rows and the
	 * `Show 4 more` foot again, which is what `expectPresent` demands at the
	 * shutter. On the base tree the same presses leave the raised cap in place -
	 * the defect issue #765 reports - and that half (`cap-baseline/reopened`)
	 * carries the same entries with the foot's assertion inverted, spelling the
	 * defect as the frame's own claim rather than as an absence a reader has to
	 * notice.
	 */
	/*
	 * `cap/resting` is the same story with NO press: the shipped compact form, in
	 * THIS pass's own generation. It exists so the fix's claim is a comparison
	 * rather than an impression - `cap/reopened` must equal this frame, because a
	 * released cap means the section re-derives the shipped cap through the same
	 * `??` the resting render uses, so the two renders are the same render. The
	 * committed `long-roster/` frame is the same state from an older generation
	 * (head `9216759e7d`), and a cross-generation diff would report that set's own
	 * rasterization drift as this change, which is the trap
	 * `docs/evidence/chat-sidebar-sections-baseline/README.md` records.
	 */
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/resting",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
		},
	],
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/grown",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: '[data-sidebar-section-more="agents"]',
			pressSettleMs: 400,
			expectGone: '[data-sidebar-section-more="agents"]',
		},
	],
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/reopened",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: [
				'[data-sidebar-section-more="agents"]',
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
			],
			pressSettleMs: 400,
			expectPresent: '[data-sidebar-section-more="agents"]',
		},
	],
	/*
	 * THE JOURNEY'S MIDDLE RUNG (design re-check, D1/U1) - the state U1 warns
	 * destroys the view the reader was reading: the foot's press, then ONE press of
	 * the heading on the raised section, which takes twelve rows to none. Its claim
	 * is the CLOSED edge, asserted as an attribute rather than by a missing foot
	 * (the foot is already gone from the raise, so a foot selector would not
	 * discriminate this state from `grown/`).
	 */
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/collapsed",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: [
				'[data-sidebar-section-more="agents"]',
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
			],
			pressSettleMs: 400,
			expectAttribute: {
				selector: '[data-chat-section="agents"]',
				name: "aria-expanded",
				equals: "false",
			},
		},
	],
	/*
	 * THE JOURNEY'S LAST RUNG (design re-check): the foot pressed a SECOND time on
	 * the reopened section. The release must not have disarmed the raise - a reader
	 * who collapses, reopens and then asks for the long list again must get it, and
	 * the grown name must come back with it.
	 */
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/grown-again",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: [
				'[data-sidebar-section-more="agents"]',
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
				'[data-sidebar-section-more="agents"]',
			],
			pressSettleMs: 400,
			expectGone: '[data-sidebar-section-more="agents"]',
			expectAttribute: {
				selector: '[data-chat-section="agents"]',
				name: "aria-expanded",
				equals: "true",
			},
		},
	],
	/*
	 * THE LIST QUERY'S OWN PRESS (UX round 1's U2, in the shape the finding
	 * measured: a LIST query in force, not the section's own filter). The query is
	 * driven from here through the real input pipeline - `[data-sidebar-search]`
	 * opens the list's field and focuses it, then `insertText` types into the caret,
	 * which is the path the query-while-collapsed entry documents. The press after
	 * it is the ONE gesture that has to happen in that order, so it is driven as a
	 * keyboard activation: `tabTo` lands the focus on the section toggle and
	 * `pressKey` activates it, which is the reader's own Enter on the heading.
	 */
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/list-query-resting",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: "[data-sidebar-search]",
			pressSettleMs: 400,
			insertText: "b",
			insertTextSettleMs: 900,
			expectPresent: 'input[aria-label="Filter agents"]',
		},
	],
	[
		"chat-sidebar-agents--long-roster",
		420,
		760,
		{
			dir: "cap/list-query-pressed",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: "[data-sidebar-search]",
			pressSettleMs: 400,
			insertText: "b",
			insertTextSettleMs: 900,
			tabTo: '[data-sidebar-region="entities"] [data-chat-section="agents"]',
			/*
			 * THE PRESS HAS TO COME AFTER THE TYPE, and `pressKey` cannot spell it:
			 * its rawKeyDown+keyUp pair carries no keypress, so a NATIVE button's
			 * default action never runs - measured, the first attempt landed with the
			 * field still drawn and the run refused the frame rather than filing the
			 * resting state under a name that claims a press. `keys` with `text` is
			 * the spelling that produces the keypress Blink hangs the activation on,
			 * and it runs after `insertText`.
			 */
			keys: [{ key: "Enter", text: "\r", settleMs: 600 }],
			/*
			 * THE FIELD THAT SURVIVES THE PRESS (design re-check's prescription, round 3).
			 * Measured on the pre-fix head: with a LIST query in force and NO section filter,
			 * the press still took `Filter agents` off the screen and dropped the section box
			 * by 44px - the field's own height - because the gate read the disclosure alone.
			 * The gate now carries the section BODY's own term (`isOpen("agents", true) ||
			 * query !== ""`), so a query that keeps the body drawn keeps its control; this
			 * entry asserts that, so the frame cannot silently regress into the defect's
			 * picture a second time.
			 */
			expectPresent: 'input[aria-label="Filter agents"]',
		},
	],
	/*
	 * THE STATE THE FIX'S CLAUSE ACTUALLY NAMES - a LIST query AND the section's own
	 * filter together. `roster-filtered` already types `er` into the section field
	 * from its play, so the list query typed here is the second half. The pressed
	 * frame is the one the fix claims: the field an already-filtering reader had on
	 * screen survives the no-op press.
	 */
	[
		"chat-sidebar-agents--roster-filtered",
		420,
		760,
		{
			dir: "cap/filter-query-resting",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: "[data-sidebar-search]",
			pressSettleMs: 400,
			insertText: "b",
			insertTextSettleMs: 900,
			expectPresent: 'input[aria-label="Filter agents"]',
		},
	],
	[
		"chat-sidebar-agents--roster-filtered",
		420,
		760,
		{
			dir: "cap/filter-query-pressed",
			/* The frame must not inherit a previous entry's chevron press. */
			resetDisclosures: true,
			press: "[data-sidebar-search]",
			pressSettleMs: 400,
			insertText: "b",
			insertTextSettleMs: 900,
			tabTo: '[data-sidebar-region="entities"] [data-chat-section="agents"]',
			/*
			 * THE PRESS HAS TO COME AFTER THE TYPE, and `pressKey` cannot spell it:
			 * its rawKeyDown+keyUp pair carries no keypress, so a NATIVE button's
			 * default action never runs - measured, the first attempt landed with the
			 * field still drawn and the run refused the frame rather than filing the
			 * resting state under a name that claims a press. `keys` with `text` is
			 * the spelling that produces the keypress Blink hangs the activation on,
			 * and it runs after `insertText`.
			 */
			keys: [{ key: "Enter", text: "\r", settleMs: 600 }],
			expectPresent: 'input[aria-label="Filter agents"]',
		},
	],
	["chat-sidebar-agents--roster-filtered", 420, 760],
	["chat-sidebar-agents--roster-no-match", 420, 760],
	["chat-sidebar-agents--pinned-first", 420, 760],
	/*
	 * The remediation re-shoot adds the two states design round 1's D3 named:
	 * `pinned-at-rest` is the persistent pin with no pointer or focus on the row,
	 * and `truncating-name` is the one name long enough to reach the row's edge
	 * at 360px now that the pin's slot is reserved on every agent row.
	 */
	["chat-sidebar-agents--pinned-at-rest", 420, 760],
	["chat-sidebar-agents--truncating-name", 420, 760],

	/*
	 * The chat sidebar's sections, MERGED (operator report, 2026-09-26): one
	 * scroller, the entity sections and the chats list as its flow, with no
	 * boundary, no collapse cluster and no swap. `resting-default` is the panel
	 * as it ships, `narrow-240` is that panel at its own width clamp, and
	 * `query-while-collapsed` is what a query matching both regions draws.
	 *
	 * THE SPLIT'S SIX OTHER STATES ARE RETIRED (round 1 of this remediation,
	 * agent review R2 and QA's Q3): `dragged-split`, `entities-only`,
	 * `chats-only`, `short-window`, `chats-first` and `chats-first-narrow`
	 * photographed a boundary, a collapse, a stored height and a swap the
	 * merged panel cannot reach, and their plays could only spin against it -
	 * three of them threw outright. The frames were deleted with the stories
	 * and `docs/evidence/chat-sidebar-sections/README.md` carries each one's
	 * record and the reason.
	 *
	 * WIDTH is the panel plus the 380px readout beside it, and the readout is
	 * part of the evidence rather than decoration: it prints the regions that
	 * are actually mounted, the scroller's own content and box, the drawn row
	 * counts and the stored view, read out of the DOM. HEIGHT is declared
	 * ABOVE each story's natural content height, deliberately - the content
	 * height is self-referential here, so chasing the drawn height never
	 * converged - and a declaration above it makes the harness's resize a
	 * no-op and the caption describe the viewport the shutter opens on
	 * (agent review round 2, M-1; design round 2, D4).
	 */
	["chat-sidebar-sections--resting-default", 741, 760],
	/* The panel at its own width clamp, where the rows wrap hardest. */
	["chat-sidebar-sections--narrow-240", 621, 760],
	/*
	 * A query that finds one team and one conversation, both regions drawn, and the
	 * mark on the row the query MATCHED.
	 *
	 * THE QUERY IS DRIVEN FROM HERE, not from the story's play, and that is a
	 * measured decision rather than a preference: the play cannot reach the filtered
	 * state under the capture harness. Two mechanisms were tried against this rig -
	 * `@storybook/test`'s `userEvent` (press the control, then type into the field)
	 * and a direct native-setter plus `input` dispatch on the same field - and BOTH
	 * left the panel unfiltered at the shutter while the play was still asserting:
	 * both frames came back at 18642 bytes, `Rows drawn: 10 entity - 8 chats`, with
	 * no field drawn. `press` + `insertText` is the path this rig has always used for
	 * typed states (the rename and token frames), it goes through the real input
	 * pipeline, and it is what produced this state's first shipped frame.
	 *
	 * `expectPresent` IS THE D4 ASSERTION, at the shutter: the row the query matched
	 * draws a team mark. A filtered frame whose matched row carries no mark fails the
	 * run rather than being filed.
	 */
	[
		"chat-sidebar-sections--query-while-collapsed",
		741,
		460,
		{
			press: "[data-sidebar-search]",
			/*
			 * The field mounts on the frame after the press and focuses itself in a
			 * `requestAnimationFrame`, so `insertText` - which types into whatever holds
			 * the caret - lands in the body if it runs immediately: measured, the frame
			 * came back with the field OPEN and EMPTY beside an unfiltered list.
			 */
			pressSettleMs: 400,
			insertText: "helpdesk",
			insertTextSettleMs: 900,
			expectPresent: "[data-chat-row] [data-team-bubble]",
		},
	],
	/*
	 * THE TRUE MINIMUM (operator ask, 2026-10-01). `SIDEBAR_MIN_WIDTH` is 220
	 * (`chat-sidebar-layout.ts`), so `narrow-240` above is a width the panel can be
	 * dragged TO, not the floor it is clamped at. The team-mark change is a claim
	 * about the width a row has LEFT for its title, so the frame that has to exist
	 * is the one where the row has least - 220 - beside the 240 the older change
	 * was priced at. Width is the panel plus the 380px readout, as the three above
	 * are.
	 */
	["chat-sidebar-sections--narrow-min-220", 601, 760],
	/*
	 * THE TEAM MARK'S TWO CHANNELS (operator ask, 2026-10-01): the pointer and the
	 * keyboard, both on the resting panel, both hovering/focusing the FIRST bubble
	 * in the drawer - the pinned row's, which the fixture binds to `data-quality`.
	 *
	 * BOTH FRAMES ASSERT BOTH HALVES OF THE ONE-SURFACE RULE. `expectPresent` on
	 * `[data-side="top"]` is the mark's own tooltip (our `Tooltip` defaults to
	 * `top`); `expectGone` on `[data-side="right"]` is the row's flyout, whose
	 * `side="right"` the row sets. The row's flyout trigger is the row's own box
	 * and the mark sits inside it, so without the row's stand-down a single hover
	 * opens BOTH panels - the doubling D7 deleted the native `title` for. A run that
	 * loses either half fails rather than filing a frame whose caption is wrong.
	 *
	 * `hoverSettleMs` is 1200, three times the 400ms open delay, because this frame
	 * has to outlive the delay AND any settle the suppression causes: a shorter
	 * wait would photograph a state before the surface that must NOT be there has
	 * had its chance to appear.
	 */
	[
		"chat-sidebar-sections--resting-default",
		741,
		760,
		{
			hover: "[data-team-bubble]",
			dir: "sidebar-team-mark-hover",
			hoverSettleMs: 1200,
			expectPresent: '[role="tooltip"][data-side="top"]',
			expectGone: '[role="tooltip"][data-side="right"]',
		},
	],
	/*
	 * THE KEYBOARD HALF, AND WHY IT IS TAKEN OVER THE QUERY STATE rather than the
	 * resting panel: the rig's Tab walk is bounded at 24 presses (it has to fail
	 * loudly on a selector that matches nothing instead of walking every focusable
	 * in Storybook's chrome), and the resting panel's tab order - four header
	 * controls, two entity sections with ten rows and their own controls - puts the
	 * FIRST chat row's mark past that bound. Measured: `tabTo: "[data-team-bubble]"`
	 * on `resting-default` throws "never took focus in 40 Tab presses". The query
	 * state is the same surface with the same mark on a real row and a tab order
	 * short enough to walk, which makes the claim - focus reaches the mark and names
	 * the team - one the rig can actually make. The resting panel's keyboard order
	 * is NOT claimed by any frame here.
	 */
	[
		"chat-sidebar-sections--query-while-collapsed",
		741,
		460,
		{
			tabTo: "[data-team-bubble]",
			dir: "sidebar-team-mark-focus",
			/**
			 * A TOOLTIP ON SCREEN, AND THE ROW'S CARD NOT - deliberately not "the tooltip at
			 * `data-side=top`", which is what this entry asserted in round 1 and what it failed
			 * on in the remediation round: same code, same walk, and the strict selector found
			 * nothing while this one finds the panel (measured back to back:
			 * `[role="tooltip"][data-side="top"]` missing, then `[role="tooltip"]` present on
			 * the very next run). Which side a panel resolves to is Radix's collision answer
			 * about where there is room, not a claim this change makes, and asserting it turned
			 * a working frame into a refused one.
			 */
			expectPresent: '[role="tooltip"]',
			expectGone: '[role="tooltip"][data-side="right"]',
		},
	],
	/*
	 * THE MARK ITSELF, in every shape its rule has plus the three image states
	 * (operator ask, 2026-10-01): 16px in a 320px panel is not a frame a reviewer can
	 * read letters off, and the image-ready half of the contract - a URL renders, an
	 * absent URL and a FAILED one both fall back - has no fixture on the row surface
	 * to show, since no team carries an icon field yet. `team-avatar-bubble.stories.tsx`
	 * states what this frame can and cannot claim.
	 */
	["chat-team-avatar-bubble--marks", 900, 760],

	/* ------------------------------------------------------------------ *
	 * D28: the view popover, the page ladder, the section caps, an expanded
	 * group and the off-route voice - the surfaces design round 3 found with
	 * no rendered frame at all, each named in that finding.
	 *
	 * The POPOVER frames are DRIVEN: the story's play presses the band's
	 * `View options` button with a real pointer event - and, for the hidden
	 * and reordered states, presses the control inside the panel the state is
	 * about - so the frame is the panel the app draws after a gesture rather
	 * than a prop summary. The LADDER and CAP frames are story states with the
	 * region scrolled by this rig (`scrollToEnd`), because a scroller's
	 * position is browser state no story can set; the readout beside each
	 * panel prints the stored `loads`, the drawn row count and the foot's own
	 * copy, read back from the DOM, so a frame cannot claim a rung the panel
	 * is not on. The band's three tooltips are real pointer state - one entry
	 * per control, hovering it - and `hoverSettleMs` is the tooltip's own open
	 * delay, as the composer-band entries state for theirs.
	 * ------------------------------------------------------------------ */
	["chat-sidebar-view-menu--popover-open", 741, 760],
	["chat-sidebar-view-menu--popover-hidden-section", 741, 760],
	["chat-sidebar-view-menu--popover-reordered-pair", 741, 760],
	/*
	 * THE TIME BASIS PAIR (2026-09-28): one roster, both clocks, so the frames
	 * differ only in the pressed row and what the sections below read - and the
	 * rail's own state, where the pair this fix removes would have stood.
	 */
	["chat-sidebar-view-menu--popover-basis-last-active", 741, 760],
	["chat-sidebar-view-menu--popover-basis-created", 741, 760],
	[
		/*
		 * THE MIXED CATALOGUE (2026-10-08): the one frame the order change is
		 * read off - a Running section whose three clocks disagree and a This-week
		 * section of idle, stopped, scheduled and remote rows whose labels only
		 * read in order once the arrangement sorts by the basis clock. The before
		 * half lives beside it as `time-order-mixed-before/`, captured from
		 * unmodified `origin/main` (`15a7a4ed522`) in a detached worktree with this
		 * story file staged in - the same recipe the set's other before pairs
		 * document.
		 */
		"chat-sidebar-view-menu--time-order-mixed",
		741,
		1060,
	],
	["chat-sidebar-view-menu--reorder-edges", 741, 760],
	/* The design direction's D2 capture: the same panel in the window floor. */
	["chat-sidebar-view-menu--popover-open-short", 800, 600],
	/*
	 * The same state in the shape the APP can reach with a short window (round
	 * 1's Q-2): the popover does not exist below ~1024px because the rail
	 * collapses, so a docked width and a short height is the honest worst case
	 * the reader can drive.
	 */
	["chat-sidebar-view-menu--popover-open-narrow", 1100, 600],
	[
		/*
		 * The first rung needs no scroll: the rig proved it by refusing - at ten
		 * drawn rows the chats region does not overflow, so the foot this frame
		 * is read for already stands in the resting view and `scrollToEnd`
		 * failed the run by landing nothing (the guard's own message, which is
		 * how the region's size at this rung was measured rather than guessed).
		 */
		"chat-sidebar-view-menu--page-ladder-ten",
		741,
		820,
	],
	[
		"chat-sidebar-view-menu--page-ladder-twenty-five",
		741,
		820,
		{ scrollToEnd: '[data-sidebar-region="scroller"]' },
	],
	[
		"chat-sidebar-view-menu--page-ladder-fifty",
		741,
		820,
		{ scrollToEnd: '[data-sidebar-region="scroller"]' },
	],
	[
		/*
		 * No scroll, same as the first ladder rung and for the same measured
		 * reason: the entities region does not overflow at this size (the rig's
		 * `scrollToEnd` guard refused the run by landing nothing), so the foot
		 * this frame is read for is already in the resting view. The frame is
		 * the region's own end by construction rather than by scroll position.
		 */
		"chat-sidebar-view-menu--section-cap-agents",
		741,
		820,
	],
	["chat-sidebar-view-menu--section-cap-teams", 741, 820],
	[
		/*
		 * Taller than the group needs by itself so the entity region's own fold
		 * lands clear of the Teams section: at 640 the split cut a team row in
		 * half under the boundary (the region is a fraction of the column, so
		 * the fix is the frame's height, not a scroll - see the ladder notes).
		 */
		"chat-sidebar-view-menu--expanded-agent-group",
		741,
		760,
	],
	/* A 41-conversation team expanded: TEN rows and the foot naming the next rung and the position. */
	[
		"chat-sidebar-view-menu--group-bound-ten",
		741,
		900,
		{ dir: "group-bound/ten" },
	],
	/* The same team after ONE real press on the foot: twenty-five rows drawn. */
	[
		"chat-sidebar-view-menu--group-bound-after-one",
		741,
		900,
		{ dir: "group-bound/after-one" },
	],
	/* After TWO presses: the third rung exceeds what the team holds, so the group is fully drawn and the foot is gone. */
	[
		"chat-sidebar-view-menu--group-bound-after-two",
		741,
		900,
		{ dir: "group-bound/after-two" },
	],
	/* The viewed conversation sits below the bound, so it is lifted to the head of the group rather than admitted in place. */
	[
		"chat-sidebar-view-menu--group-bound-current-lifted",
		741,
		900,
		{ dir: "group-bound/current-lifted" },
	],
	/* The lift gone again: after two real presses the ladder has drawn past the viewed row, which settles in its catalogue place. */
	[
		"chat-sidebar-view-menu--group-bound-current-settled",
		741,
		900,
		{ dir: "group-bound/current-settled" },
	],
	/* A busy row below the bound is drawn anyway (it costs no quota), and the foot counts it. */
	[
		"chat-sidebar-view-menu--group-bound-running-exempt",
		741,
		900,
		{ dir: "group-bound/running-exempt" },
	],
	/* The foot under a real pointer: the idle -> hover ink step, with `:hover` asserted before the shutter. */
	[
		"chat-sidebar-view-menu--group-bound-ten",
		741,
		900,
		{
			hover: '[data-entity-more="team:minervadev"]',
			hoverSettleMs: 900,
			dir: "group-bound/foot-hover",
		},
	],
	/*
	 * WITHDRAWN — `group-bound/search-finds-unloaded` HAS NO FRAME, deliberately.
	 *
	 * The claim it would carry (a query reaches a row the bound has not loaded) is
	 * the one the operator named, and it is asserted in
	 * `scripts/chat-sidebar-view.test.mjs` ("a query is never bounded: the bound
	 * cannot hide a hit"). Its FRAME could not be made reproducible: capturing the
	 * same story on one clean tree six times produced two distinct end states, the
	 * diff spanning the whole panel rather than one label, and a settle-wait plus
	 * an assertion on the story's own facts did not remove it. A frame that
	 * photographs one of two states under a caption that claims one is worse than
	 * no frame, so the story stays in Storybook for a human to look at and is NOT
	 * captured here. Re-add this row only with a story whose state is pinned.
	 */
	/* BEFORE the spacing fix: Agents collapsed above Teams expanded, at this branch's head. */
	[
		"chat-sidebar-view-menu--agents-collapsed-teams-expanded",
		741,
		620,
		{ dir: "section-gap-before/agents-collapsed-teams-expanded" },
	],
	/* BEFORE the spacing fix: both sections collapsed. */
	[
		"chat-sidebar-view-menu--both-sections-collapsed",
		741,
		620,
		{ dir: "section-gap-before/both-collapsed" },
	],
	/* BEFORE the spacing fix: both sections expanded, the case a shortened constant would tighten unasked. */
	[
		"chat-sidebar-view-menu--both-sections-expanded",
		741,
		620,
		{ dir: "section-gap-before/both-expanded" },
	],
	[
		"chat-sidebar-view-menu--band-resting",
		741,
		360,
		{
			hover: "[data-sidebar-search]",
			hoverSettleMs: 900,
			dir: "band-search-hover",
		},
	],
	/* AFTER the spacing fix: Agents collapsed above Teams expanded, the operator's own case. */
	[
		"chat-sidebar-view-menu--agents-collapsed-teams-expanded",
		741,
		620,
		{ dir: "section-gap/agents-collapsed-teams-expanded" },
	],
	/* AFTER the spacing fix: both sections collapsed - the last-section-on-screen case. */
	[
		"chat-sidebar-view-menu--both-sections-collapsed",
		741,
		620,
		{ dir: "section-gap/both-collapsed" },
	],
	/* AFTER the spacing fix: both expanded, which must be pixel-identical to the before frame. */
	[
		"chat-sidebar-view-menu--both-sections-expanded",
		741,
		620,
		{ dir: "section-gap/both-expanded" },
	],
	[
		"chat-sidebar-view-menu--band-resting",
		741,
		360,
		{
			hover: "[data-sidebar-view-options]",
			hoverSettleMs: 900,
			dir: "band-view-hover",
		},
	],
	[
		"chat-sidebar-view-menu--band-resting",
		741,
		360,
		{
			hover: "[data-sidebar-create]",
			hoverSettleMs: 900,
			dir: "band-create-hover",
		},
	],
	/*
	 * THE FOURTH BAND CONTROL (issue #663), hovered the way the three above are:
	 * `Open agent…` opens the command palette seeded to its agents scope, so a
	 * roster of any length is two keystrokes from the column. The tooltip is the
	 * control's own open delay, as the siblings' entries state for theirs.
	 */
	[
		"chat-sidebar-view-menu--band-resting",
		741,
		360,
		{
			hover: "[data-sidebar-open-agent]",
			hoverSettleMs: 900,
			dir: "band-open-agent-hover",
		},
	],
	["chat-sidebar-view-menu--off-route-voice", 741, 760],

	/* ------------------------------------------------------------------ *
	 * THE VIEW-SETTINGS AUDIT (operator, 2026-09-27): one frame per control the
	 * panel promises, driven by that control's own press, with the caption
	 * printing both sides of the claim - what the panel's switches say and what
	 * the two regions actually draw.
	 *
	 * `audit-entity-hidden` is the reported bug and the pair's other half is
	 * `audit-entity-restored`: the same switch pressed off, then back on. Both
	 * are captured from `origin/main` as well, in the supplementary set
	 * `docs/evidence/view-settings-audit-baseline/`, because the claim is a
	 * DELTA - on the base commit the caption's last line reads `DISAGREE` with
	 * the `Agents` row still drawn, which is the operator's own screenshot.
	 *
	 * The ORDER pair is one control over two frames on purpose: `Most recent`
	 * and `Active first` must produce different lists, not merely different
	 * ticks, so the two captions' row orders are read against each other (the
	 * live turn carries no key clock in the fixture and so draws past the
	 * ten-row page under one order - in place, as the window rule draws every
	 * live row - and in the running band under the other; round 2's U3/D1).
	 * ------------------------------------------------------------------ */
	/*
	 * EACH ENTRY CLAIMS ITS OUTCOME, and the rig checks it against the live DOM
	 * immediately before the shutter (`expectAttribute`/`expectGone`/
	 * `expectPresent`): a frame that says "the section is hidden" while the
	 * region still draws it fails the CAPTURE rather than being filed. That is
	 * the operator's report, so it is asserted in the direction it was reported.
	 *
	 * `audit-group-flat` asserts the two pinned rows BY NAME for the second
	 * defect this pass fixed: a grouping dropped them when it took the page
	 * alone, so those two ids are the difference between `In one list` arranging
	 * the column and filtering it.
	 */
	[
		"chat-sidebar-view-menu--audit-entity-hidden",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-section="agents"]',
				name: "aria-checked",
				equals: "false",
			},

			expectGone:
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
			expectPresent:
				'[data-sidebar-region="entities"] [data-chat-section="teams"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-entity-restored",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-section="agents"]',
				name: "aria-checked",
				equals: "true",
			},
			expectPresent:
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-chat-section-hidden",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-section="week"]',
				name: "aria-checked",
				equals: "false",
			},
			expectGone: '[data-sidebar-region="chats"] [data-chat-section="week"]',
			expectPresent:
				'[data-sidebar-region="chats"] [data-chat-section="older"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-pinned-hidden",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-section="pinned"]',
				name: "aria-checked",
				equals: "false",
			},
			expectGone: [
				'[data-sidebar-region="chats"] [data-chat-section="pinned"]',
				'[data-session-row="audit-pinned-new"]',
			],
			expectPresent:
				'[data-sidebar-region="chats"] [data-chat-section="running"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-teams-hidden",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-section="teams"]',
				name: "aria-checked",
				equals: "false",
			},
			expectGone:
				'[data-sidebar-region="entities"] [data-chat-section="teams"]',
			expectPresent:
				'[data-sidebar-region="entities"] [data-chat-section="agents"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-group-agent",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-choice="agent"]',
				name: "aria-checked",
				equals: "true",
			},
			expectGone: [
				'[data-sidebar-region="chats"] [data-chat-section="running"]',
				'[data-sidebar-region="chats"] [data-chat-section="older"]',
			],
			expectPresent: [
				'[data-sidebar-region="chats"] [data-chat-section="coder"]',
				'[data-sidebar-region="chats"] [data-chat-section="ungrouped"]',
			],
		},
	],
	[
		"chat-sidebar-view-menu--audit-group-flat",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-choice="flat"]',
				name: "aria-checked",
				equals: "true",
			},
			expectGone: [
				'[data-sidebar-region="chats"] [data-chat-section="running"]',
				'[data-sidebar-region="chats"] [data-chat-section="coder"]',
			],
			expectPresent: [
				'[data-sidebar-region="chats"] [data-chat-section="all"]',
				'[data-session-row="audit-pinned-new"]',
				'[data-session-row="audit-pinned-old"]',
			],
		},
	],
	[
		"chat-sidebar-view-menu--audit-order-most-recent",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-choice="recent"]',
				name: "aria-checked",
				equals: "true",
			},
			/*
			 * PRESENT, NOT ABSENT (round 2, U3/D1): the window rule draws the live row
			 * under BOTH orderings - under `recent` it is drawn in place, last - so the
			 * old `expectGone` described a behaviour this head removed. The position
			 * claim lives in the story's settle (the row is the LAST drawn row); this
			 * one-shot reading pins what the shutter must see.
			 */
			expectPresent: '[data-session-row="audit-busy-old"]',
		},
	],
	[
		"chat-sidebar-view-menu--audit-order-active-first",
		741,
		760,
		{
			expectAttribute: {
				selector: '[data-sidebar-view-choice="active-first"]',
				name: "aria-checked",
				equals: "true",
			},
			expectPresent: '[data-session-row="audit-busy-old"]',
		},
	],

	/*
	 * The publish dialog, in every state its rewrite introduced (agent-hub
	 * contract §6.2/§6.3): the consent copy that now says what is published, the
	 * blocked-field list that disables submit, and each refusal with its own
	 * headline, action and register. Six of the ten are reached by PRESSING the
	 * consent box and Publish — a treatment rendered from a prop would not be
	 * evidence that the flow reaches it.
	 *
	 * 980x860: the dialog at its own `sm` step (max-w-xl) plus the page it is
	 * centred in. Declared rather than measured for the reason every entry here
	 * is — a frame whose height depends on which refusal is showing is a frame a
	 * reviewer cannot diff against the next round's.
	 */
	["agents-publish-dialog--default", 980, 860],
	["agents-publish-dialog--pre-validation-blocked", 980, 860],
	["agents-publish-dialog--name-taken", 980, 860],
	["agents-publish-dialog--name-taken-by-you", 980, 860],
	["agents-publish-dialog--name-claim-in-flight", 980, 860],
	["agents-publish-dialog--reserved-builtin", 980, 860],
	["agents-publish-dialog--reserved-builtin-refusal", 980, 860],
	["agents-publish-dialog--moderation-rejected", 980, 860],
	["agents-publish-dialog--moderation-unavailable", 980, 860],
	["agents-publish-dialog--published", 980, 860],
	["agents-publish-dialog--update-listing", 980, 860],
	/*
	 * The publication target (design §8.4), photographed with the picker OPEN: a
	 * Radix `SelectContent` renders only while the select is open, so a closed
	 * picker would show the trigger and nothing about the organizations behind it —
	 * and the disabled, plan-blocked option is the half a reader is most likely to
	 * get wrong.
	 */
	["agents-publish-dialog--target-org-available", 980, 860],
	["agents-publish-dialog--target-org-blocked-only", 980, 860],
	/*
	 * The pull's four outcomes, each one real toast from the real hook against a
	 * stubbed transport, held open with `toastDuration: Infinity` because an
	 * auto-closed toast is a frame that cannot be reproduced. Sized tight to the
	 * caption plus the toast: a taller viewport is mostly ground, which
	 * `check-evidence` rejects as a story that painted nothing.
	 */
	["agents-pull-outcomes--downloaded", 980, 420],
	["agents-pull-outcomes--adjusted-name", 980, 420],
	["agents-pull-outcomes--already-held", 980, 420],
	["agents-pull-outcomes--refused", 980, 420],
	["agents-pull-outcomes--refused-prose", 980, 420],
	/*
	 * The Schedules page, re-shot whole when the page was harmonized onto the
	 * wake primitive: its rows are conversations-with-wakes now, so every
	 * frame the surface had was a picture of a page that no longer exists. The
	 * four that were already here are kept - `list` is still the populated list,
	 * `picker-open` is still the date-time field, and the two row-action frames
	 * still hold an icon-only control's accessible name - and the states the
	 * design round names are added beside them, because a frame set that covers
	 * one state of a page with five is how a state ships unrendered.
	 */
	["schedules-page--list", 1280, 900],
	["schedules-page--list-narrow", 1280, 900],
	["schedules-page--empty", 1280, 900],
	["schedules-page--loading", 1280, 900],
	["schedules-page--load-error", 1280, 900],
	/*
	 * The pair to `load-error`, and the reason it needs its own story: the
	 * marker that says the rows on screen are the last list that LOADED cannot
	 * appear where there are no rows, so a set that stops at the total failure
	 * cannot photograph the state a user meets when the daemon goes away under an
	 * open page.
	 */
	["schedules-page--stale-rows", 1280, 900],
	["schedules-page--one-wake", 1280, 900],
	["schedules-page--three-wakes", 1280, 900],
	["schedules-page--parked", 1280, 900],
	["schedules-page--spent", 1280, 900],
	["schedules-page--read-error", 1280, 900],
	["schedules-page--supervisor-down", 1280, 900],
	["schedules-page--legacy-only", 1280, 900],
	["schedules-page--cancel-confirm", 1280, 900],
	["schedules-page--create-dialog", 1280, 900],
	["schedules-page--create-dialog-existing", 1280, 900],
	["schedules-page--create-dialog-no-conversations", 1280, 900],
	["schedules-page--create-dialog-every", 1280, 900],
	/* The repeat floor, refused inline: the one refusal the dialog owns rather
	   than letting the transport answer for it with its generic sentence. */
	["schedules-page--create-dialog-repeat-floor", 1280, 900],
	["schedules-page--create-dialog-ceiling", 1280, 900],
	["schedules-page--edit-wake", 1280, 900],
	/* The editor after a REPEAT-only change: the path the old re-anchor sentence
	   was false on, and the dirty `Save` the old dialog enabled with nothing to
	   save. */
	["schedules-page--edit-wake-repeat-only", 1280, 900],
	["schedules-page--picker-open", 1280, 900],
	["schedules-page--row-actions-revealed", 1280, 900],
	["schedules-page--row-action-label", 1280, 900],
	/*
	 * The Projects tab: the design's foundation slice — the list, the detail
	 * (progress, milestones in all three derived states, linked sessions), CRUD
	 * dialogs and the milestone toggle — on the page's PRODUCTION components with
	 * the desktop bridge stubbed at its boundary (the agent-hub stories' shape),
	 * so a frame is evidence about the page rather than about a fixture.
	 *
	 * The states are the ones the design names: empty / loading / error /
	 * populated, plus the twelve-row list where the scrollbar appears, the detail
	 * with a progress snippet, the three dialogs (create, edit, delete with the
	 * name typed), and the milestone toggle AFTER the press — whose value is that
	 * the settled frame is a re-read of a real mutation rather than two adjacent
	 * states.
	 *
	 * SLICE S6d re-takes `detail` itself (the fixtures now carry the history
	 * log, the attributions and the display title) and adds five states: the
	 * empty detail, the refused detail read, the quick-send strip holding a
	 * typed message, its AFTER frame — the press that admits through the
	 * chat's own path, whose value is the cleared composer — and the
	 * start-session picker with its registry list open.
	 */
	["projects-tab--empty", 1280, 900],
	["projects-tab--loading", 1280, 900],
	["projects-tab--load-error", 1280, 900],
	["projects-tab--populated", 1280, 900],
	/* The window floor's OWN container width (design round 1, D6): the app's
	 * 800x600 minimum leaves ~33rem of list container with the rail open, and
	 * this story renders the page alone (no rail), so the frame is taken at the
	 * width that leaves the same container — the shed the floor produces,
	 * photographed, rather than the unshed full-width page. */
	["projects-tab--narrow-columns", 560, 600],
	["projects-tab--many", 1280, 900],
	/* THE TEAM HEADER UNDER THE POINTER, and the row beside it (issue #703).
	 * The claim is that a header is a label and does not react - so the frame
	 * that proves it is the header WITH the pointer on it, filed against the
	 * same pointer on a project row, which does step to `elevated`. A resting
	 * frame cannot show that the absence is intended. Real
	 * `Input.dispatchMouseEvent`, the rig's own `hover` option, not a scripted
	 * class. */
	[
		"projects-tab--populated",
		1280,
		900,
		{ hover: '[data-project-team="platform"]', dir: "team-header-hover" },
	],
	[
		"projects-tab--populated",
		1280,
		900,
		{
			hover: '[data-project-name="payments-migration"]',
			dir: "project-row-hover",
		},
	],
	/* The sticky team headers, mid-scroll (slice 3): the one state a resting
	 * frame cannot hold, because at rest every header is in its flow
	 * position. The play brings the second header flush to the scroller's
	 * top and asserts the pin, so the frame is a measurement. Sized shorter
	 * than the default so the twenty-four-row list actually overflows its
	 * scroller — at 900 tall the first two sections fit whole and the pin is
	 * unreachable. */
	["projects-tab--list-teams-sticky", 1280, 620],
	["projects-tab--detail", 1280, 900],
	["projects-tab--stale-progress", 1280, 900],
	["projects-tab--create-dialog", 1280, 900],
	/*
	 * The inline editors (the operator's 2026-09-30 change): the modal edit is
	 * gone, so `edit-dialog`'s row retired with it and the states that replaced
	 * it are swept instead — the affordance at rest and focused, the editor
	 * open, a typed draft, the write in flight, the landed acknowledgement, a
	 * refused key, and a field held against an out-of-band change. Each play
	 * asserts its state before the shutter, so the frames photograph a state
	 * the play proved.
	 */
	["projects-tab--inline-edit-reveal", 1280, 900],
	["projects-tab--inline-edit-open", 1280, 900],
	["projects-tab--inline-edit-typed", 1280, 900],
	["projects-tab--inline-edit-saving", 1280, 900],
	["projects-tab--inline-edit-saved", 1280, 900],
	["projects-tab--inline-edit-refused", 1280, 900],
	["projects-tab--inline-edit-conflict", 1280, 900],
	/* The sheet's own interactions (S6d-ii part 2): the description editor's
	 * preview arm, the clipboard-markdown paste (a `paste` event carrying
	 * `text/html`), and the two-phase create driven to submit — each asserts
	 * its state before the shutter, so the frames photograph a state the play
	 * proved, not a coincidence. */
	["projects-tab--create-sheet-preview", 1280, 900],
	["projects-tab--create-sheet-paste", 1280, 900],
	["projects-tab--create-sheet-submit", 1280, 900],
	/* Round-1 additions: the over-limit counter (D1) and the follow-up
	 * refusal (R1-5) — the two states review caught without a frame. */
	["projects-tab--create-sheet-over-limit", 1280, 900],
	["projects-tab--create-sheet-follow-up-refusal", 1280, 900],
	["projects-tab--delete-confirm", 1280, 900],
	["projects-tab--milestone-toggle", 1280, 900],
	["projects-tab--detail-empty", 1280, 900],
	["projects-tab--detail-feed", 1280, 900],
	["projects-tab--detail-load-error", 1280, 900],
	["projects-tab--detail-quick-send", 1280, 900],
	["projects-tab--detail-quick-send-sent", 1280, 900],
	["projects-tab--start-session-dialog", 1280, 900],
	/*
	 * The board and the timeline (slice 6bc): the switcher's three views on the
	 * same page. The board's states are the columns — archived joining only
	 * when it holds rows, an out-of-vocabulary status kept in its own column
	 * rather than dropped, and the many-cards scroll. The timeline's are the
	 * axis with bars and all three milestone-mark states plus the today
	 * marker, the honest no-dates empty axis, and a passed target with an
	 * overdue milestone going to the trailing "no dates" section for the one
	 * undated project. The timeline stories stub one `projects.get` per project
	 * — the fan-out the view itself performs — from the same desktop-bridge
	 * boundary every other frame in this set uses.
	 *
	 * `board-many` is a shade taller than its siblings (948, not 900): at 900 the
	 * Active column's last card clips mid-card, and a card cut by the frame edge
	 * reads as a rendering fault rather than as a scroll (README refresh round 1,
	 * D2).
	 */
	["projects-tab--board", 1280, 900],
	["projects-tab--board-many", 1280, 948],
	/*
	 * WIDER, AND FOR A MEASURED REASON (design round 1, D4a): the side states
	 * (`paused`, `archived`) and the unknown-word column sit AFTER the five
	 * pipeline phases, so at 1280 the frame stopped at `Done` and the columns
	 * this state exists to photograph were only asserted in code. Eight
	 * `w-64` columns with their gaps need 2156px inside the board's box, and
	 * the shell's sidebar and the page's padding take the rest; 2048 is the
	 * first comfortable width that draws all eight (measured: the last column
	 * ends at 1913px at that width, so the frame carries the state without
	 * padding the row with dead canvas).
	 */
	["projects-tab--board-statuses", 2048, 900],
	/* The three board states design round 1, D8 named as the sweep's own gaps:
	 * a column with no rows (the "No projects here." line), the sessions
	 * popover open (the card's door, listing links), and the card menu open
	 * (the no-drag rule's only status door). All three are play-driven: the
	 * first renders settled, the other two press their own control. */
	["projects-tab--board-empty-columns", 1280, 900],
	/* The board's sticky mechanics (design round 1, D2): the play asserts the
	 * 44px header row above the viewport, the straps' `top-0` offset and the push-out before the
	 * shutter — the state the round-1 finding (Q1/U1) was measured against. */
	["projects-tab--board-sticky", 1280, 900],
	["projects-tab--board-sessions-popover", 1280, 900],
	["projects-tab--board-card-menu", 1280, 900],
	/*
	 * The check-in states (PR-B, `feat/projects-request-update`): the card
	 * menu's item and the detail button are ONE flow, so the frames raise the
	 * same `projects.request_update` fixture in the route's own vocabulary.
	 * `-sending` is the hung-request state (button `Requesting…` + the
	 * >400 ms loading card); `-cooldown` waits the success card out, leaving
	 * the button's `Requested` label as the durable half. Every play asserts its
	 * own sentence before the shutter, so a copy change fails the capture
	 * rather than filing a frame of the wrong state. The keyboard entry is
	 * the U5 pin: focus must return to the card's trigger when the menu
	 * closes, before the request settles.
	 */
	["projects-tab--detail-request-update-sending", 1280, 900],
	["projects-tab--detail-request-update-cooldown", 1280, 900],
	["projects-tab--request-update-success", 1280, 900],
	["projects-tab--request-update-partial", 1280, 900],
	["projects-tab--request-update-all-failed", 1280, 900],
	["projects-tab--request-update-never-started", 1280, 900],
	["projects-tab--request-update-empty", 1280, 900],
	["projects-tab--request-update-cooldown", 1280, 900],
	["projects-tab--board-request-update-keyboard", 1280, 900],
	/* Design round 2's D1: the two zero-delivery warning ends the suite had no
	 * still for - all-unconfirmed, and the mixed refusal+uncertain sentence
	 * (the longest titles the fixture can produce) - plus the narrow-window
	 * persistent card (partial, four lines, `duration: Infinity`) at the
	 * 560 px width the round-1 header geometry was checked at. */
	["projects-tab--request-update-all-unconfirmed", 1280, 900],
	["projects-tab--request-update-mixed-zero-delivery", 1280, 900],
	[
		"projects-tab--request-update-partial",
		560,
		900,
		{ dir: "request-update-partial-narrow" },
	],
	/*
	 * The board's time window (feat/board-time-window): one frame per rung plus
	 * the states around it. Each play asserts the visible card set - and the R5
	 * frame's 12d-old progress line under a 24h window - so a capture whose
	 * filter regressed FAILS rather than photographing the wrong board.
	 * `-narrow` is the 800px window floor; `-menu-open` photographs the open
	 * panel with its check on the current rung.
	 */
	["projects-tab--board-window-populated", 1280, 900],
	["projects-tab--board-window-24-h", 1280, 900],
	["projects-tab--board-window-30-d", 1280, 900],
	["projects-tab--board-window-90-d", 1280, 900],
	["projects-tab--board-window-all", 1280, 900],
	["projects-tab--board-window-empty", 1280, 900],
	["projects-tab--board-window-widened", 1280, 900],
	["projects-tab--board-window-menu-open", 1280, 900],
	["projects-tab--board-window-narrow", 800, 900],
	/* The empty window at two more rungs (design round 1, D5): the heading has to
	 * read the RUNG's phrase, and one frame of the default rung could not show
	 * that. The hint frame is the control's own dimension said in words (D1),
	 * opened on focus - the keyboard path - by its play. */
	["projects-tab--board-window-empty-24-h", 1280, 900],
	["projects-tab--board-window-empty-90-d", 1280, 900],
	["projects-tab--board-window-hint", 1280, 900],
	["projects-tab--board-window-no-projects", 1280, 900],
	/*
	 * The operator's title items (2026-09-30): the clipped card title's reveal
	 * (the play opens it on hover and leaves it open on FOCUS - the keyboard
	 * path is the state the shutter lands on), and the long-title detail at
	 * the wide viewport and the 800px floor, whose wrap and edge-riding
	 * scrollbar are the frame's whole claim.
	 */
	["projects-tab--board-title-tooltip", 1280, 900],
	/*
	 * The long-title detail, wide and at the 800px floor. `expectSentence`
	 * scoped to the `h1` is the machine-checked half of the claim: the header
	 * leads with the TITLE (not the key). The other half - that the title is not
	 * clipped - is the frame's own subject, read off these pixels by the design
	 * round (`expect` cannot carry it: that phase runs BEFORE the story-ready
	 * probe, and a probe that reads a header the story has not mounted yet fails
	 * for the wrong reason - measured here as `"No Preview"`).
	 */
	[
		"projects-tab--detail-long-title",
		1280,
		900,
		{
			expectSentence: {
				/*
				 * SCOPED BY A HANDLE, NOT BY `h1` (review round 1, R1-1). Three
				 * headings are in this document - storybook's hidden
				 * `sb-nopreview_heading` placeholder, the shell's own "Projects"
				 * header, and this screen's - so a bare or first-match `h1` reads
				 * the wrong element, which is what silently failed this claim when
				 * the selector was first written. The header carries
				 * `data-project-title` (the board card's family, the same fact), so
				 * the claim names the element it is about.
				 *
				 * THE CLAIM IS A FRAGMENT, and that is a constraint rather than
				 * slack: `innerText` inserts a line break at every RENDERED wrap,
				 * and this heading wraps at both widths, so a whole-sentence match
				 * cannot hold here. The exact title and the non-clipping are the
				 * story's own play (`textContent` equality and `scrollWidth` inside
				 * the box); this entry's job is to refuse a frame whose header does
				 * not carry the title at all.
				 */
				selector: '[data-project-title="payments-migration-v2"]',
				includes: "Payments migration onto",
			},
		},
	],
	[
		"projects-tab--detail-long-title-narrow",
		800,
		900,
		{
			expectSentence: {
				/*
				 * SCOPED BY A HANDLE, NOT BY `h1` (review round 1, R1-1). Three
				 * headings are in this document - storybook's hidden
				 * `sb-nopreview_heading` placeholder, the shell's own "Projects"
				 * header, and this screen's - so a bare or first-match `h1` reads
				 * the wrong element, which is what silently failed this claim when
				 * the selector was first written. The header carries
				 * `data-project-title` (the board card's family, the same fact), so
				 * the claim names the element it is about.
				 *
				 * THE CLAIM IS A FRAGMENT, and that is a constraint rather than
				 * slack: `innerText` inserts a line break at every RENDERED wrap,
				 * and this heading wraps at both widths, so a whole-sentence match
				 * cannot hold here. The exact title and the non-clipping are the
				 * story's own play (`textContent` equality and `scrollWidth` inside
				 * the box); this entry's job is to refuse a frame whose header does
				 * not carry the title at all.
				 */
				selector: '[data-project-title="payments-migration-v2"]',
				includes: "Payments migration onto",
			},
		},
	],
	/*
	 * The column reorder: the layer the drag writes. `board-column-order-stored`
	 * is the reload half (a stored order applied at mount),
	 * `board-column-keyboard-move` is the accessible half (a focused grip's
	 * arrow key, with the write and the retained focus asserted inside the
	 * play), and `board-column-drag` is the transient — the rig presses the
	 * `active` header and HOLDS it over `done`, and the frame's claim is the
	 * live region's "Moving Active column", which is in the document exactly
	 * while the gesture is armed. The gesture is the rig's own `drag` option
	 * rather than the story's play for the mesh canvas's reason: a synthetic
	 * sequence from a play resolves to the settled board before the shutter.
	 *
	 * The drag row settles before the shutter because the HELD pointer keeps
	 * moving the state: `done`'s center sits inside the strip's right
	 * auto-scroll zone at this width, so the strip scrolls toward its end while
	 * the button stays down (UX round 1, U1 - the behaviour itself). 900ms is
	 * past the clamp, so the frame is the state's own resting point: scrolled
	 * to the end, the line pinned at the gap the region names, and that reading
	 * is reproducible on the next capture.
	 */
	["projects-tab--board-column-order-stored", 1280, 900],
	["projects-tab--board-column-keyboard-move", 1280, 900],
	["projects-tab--board-column-drop-commits", 1280, 900],
	[
		"projects-tab--board-column-drag",
		1280,
		900,
		{
			drag: {
				from: '[data-board-column-handle="active"]',
				to: '[data-board-column="done"]',
				settleMs: 900,
			},
			expectSentence: "Moving Active column",
		},
	],
	/*
	 * The scroll chain (operator refinement): the wheel delivered at ONE
	 * trusted point over a column that cannot scroll (the quiet `planning`
	 * cell) must reach the board, and over a column that CAN scroll (the
	 * `active` queue) must first exhaust that cell and then reach the board —
	 * each entry asserts its own reading before the shutter.
	 */
	[
		"projects-tab--board-scroll-chain",
		1280,
		900,
		{
			wheel: {
				at: '[data-board-strip] section [data-board-cell="planning"]',
				deltaY: 240,
				times: 5,
			},
			expect: {
				expression:
					'document.querySelector("[data-board-strip]").scrollTop > 200',
				message:
					"the wheel over a non-scrollable column did not advance the board (the wheel is trapped in the column)",
			},
		},
	],
	[
		"projects-tab--board-scroll-edge",
		1280,
		900,
		{
			wheel: {
				at: '[data-board-strip] section [data-board-cell="active"]',
				deltaY: 240,
				times: 5,
			},
			expect: {
				expression:
					'(() => { const strip = document.querySelector("[data-board-strip]"); const cell = document.querySelector(\'[data-board-strip] section [data-board-cell="active"]\'); return strip.scrollTop > 200 && cell.scrollTop >= cell.scrollHeight - cell.clientHeight - 1; })()',
				message:
					"the wheel over the active column did not exhaust the cell and then advance the board",
			},
		},
	],
	["projects-tab--timeline", 1280, 900],
	["projects-tab--timeline-no-dates", 1280, 900],
	["projects-tab--timeline-overdue", 1280, 900],
	/*
	 * The search, filters and sorting round (PR-A). The pair `search-idle` /
	 * `search-active` is the no-new-row claim in two frames: the first puts the
	 * field, the Filters button and no count on the switcher row with nothing
	 * typed, the second types a query and the result line appears INSIDE that
	 * row while the rows narrow under it — no new row mounts on the first
	 * keystroke (U1). `filters-open` is the complete popover; `filter-chips`
	 * the chips row (U1's state 2) with the count still up top. The pair
	 * `column-menu-open` / `sorted-nulls-last` asserts before the shutter:
	 * taking Target's sort radio lands `aria-sort=descending` (a date column's
	 * first direction) with the menu still open, and the Estimate sort's
	 * rendered order puts the three estimates first, descending (unit, value),
	 * with the two nulls after them. `no-match` is the state U5/M3 fixed the
	 * copy for; `board-search-active` is U5's windowed count on the board
	 * (`10 of 12` at the default week); `default-board` is the default-view
	 * flip's own frame — nothing stored, so the page derives the board.
	 */
	["projects-tab--search-idle", 1280, 900],
	["projects-tab--search-active", 1280, 900],
	["projects-tab--filters-open", 1280, 900],
	["projects-tab--filter-chips", 1280, 900],
	["projects-tab--column-menu-open", 1280, 900],
	["projects-tab--sorted-status", 1280, 900],
	["projects-tab--sorted-nulls-last", 1280, 900],
	["projects-tab--no-match", 1280, 900],
	/*
	 * D10's frame: the FILTER-only no-match variant, which `NoMatch`'s own walk
	 * passes through and restores away. The story's play holds the filter
	 * door's output (no query typed) and asserts the variant's heading, its
	 * recovery sentence and the one Clear all before the shutter.
	 */
	["projects-tab--no-match-filter", 1280, 900],
	/*
	 * THE SEARCH INDEX (the architecture's PR-B2): five frames over two rows, and
	 * the pair `served` / `pending` is the whole slice in two pictures. `served`
	 * types `invoice` and the page paints the INDEX's answer — including
	 * `billing-cutover`, a row the local matcher cannot admit because its match
	 * lives in update text — in the answer's own rank order (both claims read off
	 * the rendered rows). `pending` hangs that request and shows the FALLBACK's
	 * row still drawn, which is the no-blank-list promise; those two stories are
	 * the two engines this change wires. `searching` is the one state where the
	 * index is owed an answer AND the fallback found nothing — the quiet in-flight
	 * line, in place of a "nothing matches" the index may be about to contradict.
	 * `no-match` is the copy this slice reconciled: the index reads update text,
	 * so the block carries the index's own sentence and the play FAILS on the
	 * string this slice replaced. `failed` is the fallback arm: the index is
	 * broken, the local matcher serves, and the sentence is the client's again.
	 *
	 * `search-index-searching-timeline` is D5's frame (design round 2): the same
	 * in-flight state in the THIRD view, which no frame covered and whose gate
	 * lacked the term the List's fix added — the Timeline's `shrink-0` strip is the
	 * List's column header one view over. The story's play fails if the Timeline
	 * panel is present beside the line, so the frame cannot be a picture of the
	 * defect it exists to disprove.
	 */
	["projects-tab--search-index-served", 1280, 900],
	["projects-tab--search-index-pending", 1280, 900],
	["projects-tab--search-index-searching", 1280, 900],
	["projects-tab--search-index-searching-timeline", 1280, 900],
	["projects-tab--search-index-no-match", 1280, 900],
	["projects-tab--search-index-failed", 1280, 900],
	["projects-tab--board-search-active", 1280, 900],
	["projects-tab--default-board", 1280, 900],
	/* The no-dates callout, expanded over a dated chart: the collapsed line the
	 * other timeline frames hold, opened to its names. */
	["projects-tab--timeline-callout-expanded", 1280, 900],
	/*
	 * The round-1 remediation's own states. `board-search-off-window` is R1's
	 * case photographed: the Board under a search whose matches ALL fall
	 * outside the window — the no-match block keeps U5's precedence and gains
	 * the window's own recovery (`Show all time`) beneath Clear all; its play
	 * asserts the block, both actions and the count's `in window` words (U10).
	 * `filter-and-sort-chips` is D2a's composition (facet chip first, sort
	 * chip last, the order read off the rendered row); `sorted-shed-column` is
	 * D2b's, at 560 where the sorted column itself is gone and the chip is the
	 * only door; `narrow-search-active` is U7's, at 560, where the play takes
	 * the switcher row's height and the list's top either side of the first
	 * keystroke and fails if either moves (the count sheds instead).
	 */
	["projects-tab--board-search-off-window", 1280, 900],
	["projects-tab--filter-and-sort-chips", 1280, 900],
	["projects-tab--sorted-shed-column", 560, 600],
	["projects-tab--narrow-search-active", 560, 600],
	/* D7's pin: the frame is the state AFTER Clear all - no chips, the strip at
	 * rest - which is the fact the state exists to show. */
	["projects-tab--clear-all-clears-sort", 1280, 900],
	["common-confirmationmodal--dangerous", 1280, 900],
	/* The operator's own alert, over the screen they were working on: their
	   update-service.log holds this exact transport code at 09:03:12 on
	   2026-09-16, reported from a silent background check on a machine with
	   continuous internet. The story renders the shipped alert and holds it open
	   (the app gives it six seconds, which a still cannot catch); the wiring is
	   scripts/update-affirmation.test.mjs. */
	["common-updatenotification--error-state", 1280, 900],
	/*
	 * The same alert for the WRAPPED feed failure, which is the shape the copy's
	 * prefix rule is about (design round 1, D1 asked for exactly this frame): the
	 * sentence must stand alone, with the machine's words subordinate rather than
	 * welded to the front of it.
	 */
	["common-updatenotification--error-state-wrapped", 1280, 900],
	/*
	 * The retry IN FLIGHT, which no frame showed: the card used to unmount the moment
	 * it was pressed, so "a check is running" and "the problem is fixed" looked the
	 * same for the app's 1 s + 3 s ladder (design round 2, D13; UX U7). The pressed
	 * control is what says which one it is.
	 */
	["common-updatenotification--error-state-retrying", 1280, 900],
	/*
	 * A DOWNLOAD-stage failure: the copy names the surface that owns the retry rather
	 * than the box it is not in, and no control is offered for a stage a check cannot
	 * answer (design round 2, D9; UX U9).
	 */
	["common-updatenotification--error-state-download", 1280, 900],
	/*
	 * The two U1 still-working lines, on the surface that owns each: the checking
	 * card while its check is held open, and the offer panel while its download is
	 * held open. Both stories render the shipped component and press its real
	 * control; the delay is narrowed so the line is on screen in the frame, and
	 * the download story mounts behind the same ready gate its siblings use, so its
	 * subscription lands on the decorator's bridge (design D2, remediation round 2).
	 */
	["common-updatenotification--checking", 1280, 900],
	["common-updatenotification--downloading", 1280, 900],
	["common-updatenotification--update-available", 1280, 900],
	// The state before an install commits: the bundle is downloaded and the footer
	// that the install fix changed is on screen. It renders the component's own
	// markup now, so the frame cannot drift from it (review U16).
	["common-updatenotification--downloaded", 1280, 900],
	// The install outcomes the 0.17.0 update never showed: a refusal with its
	// remedy, and the next start admitting the install did not take.
	["common-updatenotification--install-blocked", 1280, 900],
	// The same refusal from the start-up pass, which is the other producer of it:
	// the running bundle was already broken and no update was in play, so the copy
	// has to describe that instead of an update that never happened (review R2).
	["common-updatenotification--install-blocked-at-startup", 1280, 900],
	/*
	 * The OTHER refusal, and the one the 0.29.6 incident produced: the artifact the
	 * updater downloaded is signed, notarized, `codesign --verify`-clean and
	 * `spctl`-accepted, and macOS refuses to spawn it because it claims the
	 * restricted `keychain-access-groups` entitlement with no provisioning profile
	 * to authorize it (amfid -413, SIGKILL at exec). The panel is the seal
	 * refusal's shape on purpose - same subject (an update that will not be
	 * installed), same remedy - so what a reader compares across the two frames is
	 * the heading, not the layout, and the mechanism stays in the details block.
	 *
	 * The remedy is a retry with no download page (design round 1, D1), which is why
	 * this state's frame differs from its sibling's below the message: the sibling
	 * sends the reader to a fresh copy, and this one must not.
	 */
	["common-updatenotification--install-blocked-cannot-launch", 1280, 900],
	/*
	 * The other arm of the same code, which had no fixture and therefore no frame
	 * until design round 1 (D3): the staged archive's signature could not be read and
	 * no profile is embedded, so the app refuses without being able to say macOS
	 * refused anything. The heading differs from its sibling's above because the
	 * heading map is keyed by code - that is the whole finding, so it has to be
	 * photographed rather than argued.
	 */
	["common-updatenotification--install-blocked-cannot-check", 1280, 900],
	["common-updatenotification--install-failed", 1280, 900],
	// The 2026-09-13 outcomes: an install that is STILL RUNNING when the app comes
	// back (not a failure, and the one state whose action decides whether the
	// install lives), and the failure afterwards that names the relaunch as what
	// cancelled it. Both are states the operator saw the hard way.
	["common-updatenotification--install-in-flight", 1280, 900],
	[
		"common-updatenotification--install-failed-cancelled-by-relaunch",
		1280,
		900,
	],
	// A server the app does not own, with the command that fits how it was
	// installed (the pip line the operator was shown is gone) - from both
	// producers of that state: one the app installed itself, and one it merely
	// attached to after the user started it in a terminal.
	["common-updatenotification--backend-manual-required", 1280, 900],
	[
		"common-updatenotification--backend-manual-required-existing-server",
		1280,
		900,
	],
	["common-updatenotification--backend-update-non-managed", 1280, 900],
	/*
	 * WHAT CHANGED, on the card that asks the reader to move. The offer panel named
	 * two versions and a benefit sentence and nothing about the change itself, while
	 * the app's own update card had carried its notes since it was written; this is
	 * the reported state (0.62.33 serving, 0.62.34 published) with the note the
	 * lookup read. Its own entry rather than notes added to the fixtures above,
	 * because those are machines that could NOT read the release - GitHub
	 * unreachable, or a tag with no release - which is a state that still exists and
	 * still renders without the paragraph.
	 */
	["common-updatenotification--backend-update-with-release-notes", 1280, 900],
	/*
	 * THE CUT ITSELF, ON THE CARD AT ITS SMALLEST WINDOW. The frame above carries
	 * the one-sentence lead the operator's report produced, so neither the
	 * producer's 400-character truncation nor the height it costs was photographed
	 * anywhere - and the height is only a question at the 572px floor the app
	 * permits, where the card's own cap is 540px. Design review round 1 measured
	 * the paragraph at up to 180px against ~40px of slack on the taller arms and
	 * asked for this frame; the summary is the producer's own output for the
	 * published v0.62.33 body, cut at the budget, so the "…" on the card is the
	 * real one.
	 *
	 * THE HEIGHT IS 556, NOT 572, AND THAT IS THE FLOOR. This story file's own
	 * content asks for sixteen pixels more than it is declared at - the rig paints
	 * `max(documentElement.scrollHeight, body.scrollHeight, declared)`, and both
	 * of this file's stories come out declared+16 at every size - so a row that
	 * declares 572 paints a 588px viewport and a card capped at 556, i.e. a frame
	 * one mono line more generous than the state it claims to show. Declaring 556
	 * lands the painted viewport on the app's own 572 and exercises the real cap.
	 * Design review round 2 measured that from the bytes; the
	 * `settings-app-updates-section` rows at the same declared 572 come out at
	 * exactly 572, which is what makes the +16 this file's own content rather than
	 * the rig's convention.
	 */
	[
		"common-updatenotification--backend-update-with-long-release-notes",
		900,
		556,
	],
	/*
	 * The two states the operator's own report produced (2026-09-15), and neither
	 * had a frame anywhere in this set: the panel he was STUCK ON ("Updating
	 * server", which no story could reach without pressing the shipped control,
	 * because the state exists only while the invoked update is running), and the
	 * FAILURE that replaced it, which the branch announced with a toast in the
	 * opposite corner and a retry that was off the screen (design round 1, D1/D2).
	 * The failure frames are the ones the design round re-judges; the in-flight pair
	 * is their before-half.
	 */
	["common-updatenotification--backend-update-in-flight", 1280, 900],
	/*
	 * THE TWO PHASE PANELS, which the frame above is NOT (UX U6). `-in-flight` opens
	 * on a press whose phase has not arrived, so it renders the phase-null fallback;
	 * these two carry `installing` and `restarting`, which is what a reader watches
	 * for the ~85 s of a publish and the seconds of the restart. They are declared so
	 * a SWEEP produces them too: an undeclared story would leave its frames as an
	 * unexplained directory on disk, which is the failure the sweep's own count
	 * exists to prevent.
	 */
	["common-updatenotification--backend-update-installing", 1280, 900],
	[
		"common-updatenotification--backend-update-restarting",
		1280,
		900,
		/*
		 * AND THE NEW CLAUSE IS THE SUBJECT (2026-09-29): the restarting sentence used
		 * to say the app waited for the turns to finish first; the operator's directive
		 * removed that wait, so the sentence now states the fact the directive rests
		 * on - the turns kept running - and this claim is what refuses a stale frame of
		 * the old wording.
		 */
		{
			expectSentence: [
				"The new build has landed",
				"your sessions kept running",
			],
		},
	],
	/*
	 * THE WAIT BEFORE ANYTHING MOVES, and the one in-flight state this branch adds
	 * (design round 1, D3). It was undeclared until now, so the repo's own rig could
	 * not photograph it - a `--only=common-updatenotification--` run matched nothing
	 * for it and threw - which is why the design round had to drive Storybook with a
	 * rig of its own. Declared here, so the state the PR adds is in the committed set
	 * and the next design round re-captures it the ordinary way.
	 */
	[
		"common-updatenotification--backend-update-draining",
		1280,
		900,
		{
			expectSentence: [
				"Waiting for the turns running on this machine to finish",
				/*
				 * AND THE READING UNDER IT (design round 2, D8). The entry guarded only the
				 * sentence, so a frame with NO elapsed line - which the shipped producer cannot
				 * produce and the story's own mock used to, because it sent the phase without
				 * `waitedMs` - was admitted as evidence for the state D3 added. The mock now
				 * carries the fixture number and this claim is what refuses the shutter if it
				 * stops reaching the screen.
				 */
				"Waiting 12 seconds so far",
			],
		},
	],
	["common-updatenotification--backend-update-failed", 1280, 900],
	/*
	 * THE INCIDENT'S OWN FRAME (2026-10-24): the update stopped because PyPI still
	 * served 0.88.4 while the target was 0.89.0, and the panel used to show the
	 * stream head - two startup advisories - with no cause. The claims are the
	 * clauses this change adds, so a frame that loses the structured cause cannot
	 * be admitted as evidence for it.
	 */
	[
		"common-updatenotification--backend-update-failed-publication",
		1280,
		900,
		{
			expectSentence: [
				"Publish step",
				"Version 0.89.0 is not on PyPI yet.",
				"The release is still publishing; try again in a few minutes.",
			],
		},
	],
	[
		/*
		 * THE EXPANDED RECORD (QA round 2 decision): the disclosure is opened and
		 * its pre is parked at the end, so the frame shows the updater's exact
		 * sentence the reader is asking for. A distinct `dir` keeps the collapsed
		 * frame under its own name.
		 */
		"common-updatenotification--backend-update-failed-publication",
		1280,
		900,
		{
			dir: "backend-update-failed-publication-expanded",
			press: 'button[aria-expanded="false"]',
			scrollToEnd: "pre",
			expectSentence: [
				"fresh PyPI latest is 0.88.4, not 0.89.0; retry lop update",
				"Version 0.89.0 is not on PyPI yet.",
			],
		},
	],
	[
		"common-updatenotification--backend-update-failed-publication-es",
		1280,
		900,
		{
			expectSentence: [
				"Paso de publicación",
				"La versión 0.89.0 aún no está en PyPI.",
				"La versión aún se está publicando; vuelve a intentarlo en unos minutos.",
			],
		},
	],
	[
		"common-updatenotification--backend-update-failed-publication-es",
		1280,
		900,
		{
			dir: "backend-update-failed-publication-es-expanded",
			press: 'button[aria-expanded="false"]',
			scrollToEnd: "pre",
			expectSentence: [
				"fresh PyPI latest is 0.88.4, not 0.89.0; retry lop update",
				"La versión 0.89.0 aún no está en PyPI.",
			],
		},
	],
	[
		"common-updatenotification--backend-update-failed-publication-narrow",
		320,
		568,
		{
			expectSentence: [
				"Publish step",
				"Version 0.89.0 is not on PyPI yet.",
				"The release is still publishing; try again in a few minutes.",
			],
		},
	],
	[
		"common-updatenotification--backend-update-failed-serve",
		1280,
		900,
		{
			expectSentence: [
				"The server is still on the old version",
				"Services step",
				"The install finished, but the server is still running 0.88.4.",
				"The app started this server, so it can restart it now.",
			],
		},
	],
	[
		"common-updatenotification--backend-update-failed-unknown",
		1280,
		900,
		{
			expectSentence: [
				"Install step",
				"The updater did not name a cause.",
				"Copy the details below and try again",
			],
		},
	],
	/*
	 * THE REFUSAL, which is not the failure above it (design round 1, D1/D5). The
	 * fleet did not drain, so the app waited its bounded time and left the server
	 * alone - a deliberate, bounded decision that used to be painted in the failure
	 * panel's clothes, with `Try again` as the emphasized control on a frame whose
	 * own sentence said the app would offer the update again. Both arms are declared
	 * because they say different things about what happened: a measured busy fleet,
	 * and a fleet nothing could read.
	 *
	 * AND THE COMMAND IS CLAIMED TOO (review round 1, U1): the only reachable
	 * refusal is the rebuild install leg, whose remedy is the plan's own
	 * `lop-update` - the fixture carries it and both claims pin it, so a frame
	 * cannot show a terminal command the producer cannot emit.
	 */
	[
		"common-updatenotification--backend-update-refused-busy-fleet",
		1280,
		900,
		{
			expectSentence: [
				"The app waited 10 minutes for them to finish",
				"lop-update",
			],
		},
	],
	[
		"common-updatenotification--backend-update-refused-unreadable-fleet",
		1280,
		900,
		{
			expectSentence: [
				"The server refused this app's credentials",
				"lop-update",
			],
		},
	],
	/*
	 * AND THE THIRD ARM IS GONE (2026-09-29): a refusal CANNOT happen after a
	 * landed install any more, because the drains that ran after the build was on
	 * disk were the restart legs' and the operator's directive removed them. The
	 * story and its claim went with the arm rather than staying as copy nothing can
	 * produce; the two arms above are the ones the rebuild install leg still
	 * reaches.
	 */
	/*
	 * THE COMPLETION'S FLEET LINE, in the four readings the producer can send
	 * (2026-09-29; design §2/§4a). The operator's instruction - "we can just
	 * communicate in the popup that N sessions are still running old versions but
	 * will get the updates when they next stop or idle" - rendered where the
	 * completion already lands: N = 0 draws the plain success, N = 1 and N >= 2 add
	 * the counted second line, and an unmeasured count draws the numberless one.
	 * ONE CAPTURE NOTE FOR THE SHOOTER: the toast self-closes (6 s, or 8 s once it
	 * carries the second line), so a shutter that waits on the wrong cue lands on a
	 * frame with no toast in it - these four want their shots inside that window.
	 */
	[
		"common-updatenotification--backend-update-completed",
		1280,
		900,
		{ expectSentence: "Server update completed successfully" },
	],
	[
		"common-updatenotification--backend-update-completed-one-session",
		1280,
		900,
		{
			expectSentence: [
				"Server update completed successfully",
				"1 session is still running the old build",
			],
		},
	],
	[
		"common-updatenotification--backend-update-completed-sessions-behind",
		1280,
		900,
		{
			expectSentence: [
				"Server update completed successfully",
				"3 sessions are still running the old build",
				"will move onto the new build when they next stop or go idle",
			],
		},
	],
	[
		"common-updatenotification--backend-update-completed-count-unreadable",
		1280,
		900,
		{
			expectSentence: "Sessions that are still running the old build",
		},
	],
	/*
	 * THE APP-OWNED ARM OF THE SKEW, and the pair this change is about: the install
	 * is the published release, the daemon SERVING this app is the previous build,
	 * and the app may restart it because it started it itself. `restartable` is the
	 * reading that decides the panel's ending, so the story carries both numbers and
	 * the flag - a frame whose subject is the control has to be the state that has
	 * the control.
	 *
	 * Captured twice on purpose, and this entry is the second half: the same story on
	 * the tree BEFORE the change states the fact and offers only "Understood", and
	 * `docs/evidence/server-behind-app-owned-before/README.md` carries that arm's frame
	 * and how it was taken. The difference between the two frames is renderer copy
	 * and one control, so unlike a payload-only pair there is a real pre-change tree
	 * to photograph - which is what makes this pair evidence rather than an
	 * illustration.
	 */
	[
		"common-updatenotification--server-behind-app-owned",
		1280,
		900,
		/*
		 * THE COST SENTENCE IS THE SUBJECT OF THE RE-SHOOT (2026-09-29): S6 was recomposed
		 * without the drain bound, so this panel's frame must show the outage AND the
		 * promise that nothing in flight is cut off - the same pair `update-affirmation`
		 * asserts, and the pair a frame of the old wording cannot carry. THE CLAIM BELOW
		 * CARRIES THE SENTENCE'S OWN CAPITALISATION (review round 1, D1): the gate
		 * compares case-sensitively (`painted.includes`, below), so the lowercase
		 * spelling this claim first shipped could never match and the re-shoot died at
		 * the shutter.
		 */
		{
			expectSentence: [
				"offline while it comes back",
				"Running sessions aren't interrupted",
			],
		},
	],
	/*
	 * THE FAILED RESTART, in both of its outcomes (design D1, UX U1). Neither had a
	 * frame on any branch, and neither is reachable from a trigger flag: both exist
	 * only as a COMPLETION the producer sends after a restart that did not take, so
	 * the stories drive that payload. They are the two states this round's blocker
	 * findings are about - the panel that contradicted itself, and the toast that
	 * called a stopped server a success - and a finding about what a reader SEES
	 * cannot be closed without the frame it is seen in.
	 */
	[
		"common-updatenotification--server-behind-app-owned-restart-failed",
		1280,
		900,
	],
	["common-updatenotification--server-behind-app-owned-server-down", 1280, 900],
	/*
	 * THE UPDATE PANEL'S OWN STATES, each carrying the sentence it is evidence for. The flags
	 * and payloads behind them are this branch's; the harness they render through is this
	 * file's.
	 */
	[
		"common-updatenotification--backend-update-offer-source-build",
		1280,
		900,
		{ expectSentence: "Rebuilds this checkout with `lop-update`" },
	],
	[
		"common-updatenotification--backend-update-offer-source-build-adopted",
		1280,
		900,
		{ expectSentence: "The app updates this install itself" },
	],
	/*
	 * AND THE OFFER THE OPERATOR'S OWN PRESS READS (review round 1, U2,
	 * 2026-09-29): the app-owned managed arm, whose paragraph is the plan's own
	 * managed sentence - it names the publish-and-move, the promise that nothing
	 * in flight is cut off, and the idle switch. It is the one offer whose press
	 * publishes a generation and restarts the daemon the app started, and it had
	 * no frame and no declaration anywhere; declared here so the design round can
	 * photograph it the ordinary way.
	 */
	[
		"common-updatenotification--backend-update-offer-app-owned",
		1280,
		900,
		{
			expectSentence:
				"The app publishes the new build beside the one the server is using",
		},
	],
	[
		"common-updatenotification--backend-update-failed-orphan",
		1280,
		900,
		{
			/*
			 * The claim moved from the raw output to the sentence: the output is a
			 * collapsed disclosure now (design D2), so the frame's subject is the
			 * stopped-updater sentence, not a transcript line behind a click.
			 */
			expectSentence: "The updater was stopped",
		},
	],
	[
		"common-updatenotification--backend-manual-required-app-owned",
		1280,
		900,
		{ expectSentence: "cannot update this server" },
	],

	["command-palette-commandpalette--default", 1280, 800],
	/*
	 * Two more than the set had, and both for a reason: `--filtered` is the only
	 * frame that shows what a QUERY does to the list (the heading that changes
	 * group, the dimmed hint, the key legend replacing the scope legend), and
	 * `--settings-scope` is the only one that shows a prefix doing its job —
	 * `,theme` finds a row the settings rail calls Appearance.
	 */
	["command-palette-commandpalette--filtered", 1280, 800],
	["command-palette-commandpalette--settings-scope", 1280, 800],
	["command-palette-commandpalette--commands-scope", 1280, 800],
	/*
	 * The language door (i18n slice B2): the palette's answer to "language"
	 * (the action beside the settings row), then the dialog the action opens,
	 * its saved state, and the external-change announcement. The dialog and
	 * toast states live at `settings-language-door--*`; their play functions
	 * (dialog-saved) run in this rig's real Chromium.
	 */
	["command-palette-commandpalette--language-action", 1280, 800],
	["settings-language-door--dialog-open", 1280, 800],
	["settings-language-door--dialog-saved", 1280, 800],
	["settings-language-door--external-toast", 1280, 800],
	["settings-language-door--dialog-loading", 1280, 800],
	["settings-language-door--dialog-cold-failure", 1280, 800],
	/*
	 * The stale-banner sentence (design round 2, D6/D7): a banner click that can no
	 * longer route answers with one neutral line naming neither the account nor the
	 * conversation. The story holds `capturePending` until sonner has drawn a real
	 * toast - its container exists only once a toast does - so this row needs no
	 * selector of its own.
	 */
	["team-bridge-notification-unavailable-toast--stale-click", 1280, 800],
	/*
	 * The owner audit ("{chief of staff}'s messages"), the one surface that shows
	 * the AGENT's screening verdict to a human and states who can read the
	 * conversation. Four states, because three of them are things a reader must be
	 * able to tell apart by looking: a refusal (which is also the answer for a
	 * caller who does not own the agent), a list that is genuinely empty, a read in
	 * flight, and the populated window with a collapsed rejection, a row whose body
	 * the hub did not send, and the agent's own message. 1280x800 is the desktop
	 * width the section is designed at; the rail is 300px and the panel takes the
	 * rest, so a narrower frame would not show the message column at all.
	 */
	["team-bridge-owner-audit--populated", 1280, 800],
	["team-bridge-owner-audit--empty", 1280, 800],
	["team-bridge-owner-audit--loading", 1280, 800],
	["team-bridge-owner-audit--read-failed", 1280, 800],
	["command-palette-commandpalette--no-results", 1280, 800],
	/*
	 * The roster rows (issues #844, #849): the `@` scope's agent and team rows, one
	 * frame per row kind plus the two together. These are the frames that show the
	 * kind-carrying hint and the `Teams` heading, which are what keep a same-named
	 * agent and team apart.
	 */
	["command-palette-commandpalette--agent-roster-row", 1280, 800],
	["command-palette-commandpalette--team-roster-row", 1280, 800],
	["command-palette-commandpalette--roster-scope", 1280, 800],

	["onboarding-onboardingmodal--default", 1280, 900],
	/*
	 * `--radient-sign-in` was REMOVED, not renamed: the story went away with the
	 * Tailwind v4 landing (bb57a4080) and this list was not updated with it. The
	 * harness checks every id against the manifest before it captures anything,
	 * so ONE dead id made the whole sweep abort - `unknown story id(s):
	 * onboarding-onboardingmodal--radient-sign-in`. The frames the story used to
	 * produce are declared in `manifest.json` as a historical set rather than
	 * re-derived by a sweep that cannot reach them.
	 */
	["onboarding-onboardingmodal--create-agent", 1280, 900],
	["onboarding-onboardingmodal--congratulations", 1280, 900],

	/*
	 * Onboarding step 1 -- "Connect a provider" -- and the Settings column that
	 * renders the same grid, from `provider-setup.stories.tsx`.
	 *
	 * WHY THESE EXIST BESIDE THE `onboarding-onboardingmodal--default` ROW ABOVE,
	 * which is the same step: that story renders the flow with no backend, so its
	 * grid is the loading branch, and the frames committed under it were taken
	 * before the registry grid existed at all (they paint the "Choose your
	 * setup" two-gate screen that #87 replaced). Neither could be used to judge
	 * the screen this step actually shows, which is a grid of 18 registry rows.
	 *
	 * The widths are the CONTAINERS the grid is handed rather than the window,
	 * because that is what decides its column count: 1000 puts the 896px Settings
	 * column (`max-w-4xl`) at its real measure, 600 is below every width the app
	 * can produce and shows the one-column floor, and the two `in-dialog` rows are
	 * the app's default window and its 800px floor. `--themes=localOperator*` is
	 * how a narrowed run is taken; the sweep covers all twelve.
	 *
	 * The two `dir` entries are the promoted card's hover and focus states, and
	 * they are entries rather than stories because both are BROWSER state the rig
	 * has to produce with real input: `hover` moves a real pointer and `tabTo`
	 * presses real Tabs until the card holds focus, so the frame carries `:hover`
	 * and `:focus-visible` as the product draws them. A story that set either one
	 * in a class would photograph the story.
	 */
	["onboarding-providersetup--settings-column", 1000, 1100],
	["onboarding-providersetup--signed-in", 1000, 1100],
	["onboarding-providersetup--short-registry", 1000, 700],
	["onboarding-providersetup--search-active", 1000, 900],
	["onboarding-providersetup--search-recommended", 1000, 900],
	["onboarding-providersetup--search-no-results", 1000, 760],
	["onboarding-providersetup--narrow-column", 600, 1100],
	/*
	 * Three WINDOWS for one story, because the panel's measure is clamped against
	 * the viewport: 1280 is the app's default, 800x600 is its declared floor
	 * (`WINDOW_MIN_WIDTH` / `WINDOW_MIN_HEIGHT`) where the clamp and the height cap
	 * both bite, and the fourth entry is the same 1280x900 window with the body
	 * parked at the end of the list -- a state no frame covered, and the one where
	 * "the field scrolls away with the content" can be seen rather than argued.
	 */
	["onboarding-providersetup--in-dialog", 1280, 900],
	["onboarding-providersetup--in-dialog", 800, 600],
	/*
	 * The dialog's body parked at the end of its own list -- the state where "the
	 * field scrolls away with the content" is visible rather than argued. IT
	 * BELONGS TO THE EXPANDED DISCLOSURE now, and that is a correction rather than
	 * a move for tidiness: #436 captured this on the COLLAPSED step, whose 18-card
	 * grid overflowed the body, and #494's grouped list fits the collapsed step
	 * without scrolling at all (`in-dialog` measures body `638x380`, overflow 0),
	 * so `scrollToEnd` matched a box that does not scroll and the entry failed the
	 * run with "none of them scrolls". The claim survives where the scroll does:
	 * the expanded panel overflows by ~645px.
	 */
	[
		"onboarding-providersetup--in-dialog-more-open",
		1280,
		900,
		{
			dir: "in-dialog-scrolled",
			scrollToEnd: "[role=dialog] > div:nth-of-type(2)",
		},
	],
	/*
	 * THE EXPANDED DISCLOSURE, which had no frame at all until design round 1
	 * (D1) found that fact to be why this surface shipped a defect: the four
	 * suggested rows were listed a second time inside their own groups, and every
	 * one of the eight stories this set photographed showed the step COLLAPSED, so
	 * the duplication was never in front of a reviewer. The story's own `play`
	 * presses "More providers", so the frame is of the state a reader reaches by
	 * the same press.
	 */
	["onboarding-providersetup--in-dialog-more-open", 1280, 900],
	/*
	 * ...and the same state with a query whose only match is in the shortcut
	 * block, because that panel body is empty for a DIFFERENT reason and the
	 * sentence it carries is the whole distinction (code round 1 P2 / QA-1).
	 */
	["onboarding-providersetup--in-dialog-more-open-query", 1280, 900],
	[
		"onboarding-providersetup--settings-column",
		1000,
		1100,
		{ dir: "card-hovered", hover: '[data-provider-id="radient"]' },
	],
	[
		"onboarding-providersetup--settings-column",
		1000,
		1100,
		/*
		 * A DESCENDANT button, not a child: the hook is on the whole ROW (the
		 * `<li>`), and the control a keyboard user reaches is the action button
		 * inside it. `> button` was right for #436's card grid, whose card WAS the
		 * button; #494's list nests the action one level deeper, so that selector
		 * matched nothing and `tabTo` -- which fails the run when its selector never
		 * takes focus -- made this surface unsweepable (code round 1, P1's evidence
		 * sibling; found while adding the frame above).
		 *
		 * AND IT NAMES THE CONTROL, NOT EVERY BUTTON THE ROW HOLDS (review round 2,
		 * R2-2). The assertion is `document.activeElement.matches(selector)`, so a
		 * selector that resolves to a SET passes on any member of it: the row's `<li>`
		 * is more than the strip above -- `panelFor(provider)` renders inside the same
		 * `<li>`, and the connected row's sign-out confirm adds two more -- so a bare
		 * `button` descendant would accept focus sitting in an open panel as the row's
		 * own focus ring. `> div > button` is the row's action control: the `<li>`'s
		 * strip is a single `<div>` and its only button is the one `aria-expanded`
		 * describes.
		 */
		{
			dir: "card-focused",
			tabTo: '[data-provider-id="radient"] > div > button',
		},
	],

	/* 640x480 is what the story declares and what the app window ships, and the
	   test beside `install-install-progress.test.mjs` reads those two numbers
	   against this tuple so a third copy of the size cannot drift again (design
	   D15 - a story at one size while the window said another is exactly what the
	   1380x800 set was). EIGHT states, because a user can be left in eight and
	   three of them had never been photographed: the mounted entry, the FIRST
	   phase (`python`, which is the whole of a cold run's opening minutes and the
	   state a fill-based progress affordance reads as nothing at all), the long
	   download, the LAST phase (`verify`, whose smoke probe is the longest runway
	   of any step and the one that can still fail after a successful pip), a failure
	   that happened BEFORE the first marker - so the payload names no phase at all,
	   which the validator accepts and `installFailureSentence(null)` is written for,
	   and which the rail used to contradict with a turning "work is happening" mark
	   over four hollow rings - a failure with a recognised cause, a failure WITHOUT
	   one (the composition the code calls the common case, whose only specific line
	   is the machine one below the sentence - design D12), and the settled panel.
	   One frame of DEFAULT was all this surface had, which is why the failure state
	   could have shipped as a dialog nobody had looked at.

	   THE `indeterminate` ROW IS GONE, FOLDED INTO `default`, because the two were
	   byte-identical in all twelve themes (measured across the whole frame, 0
	   differing pixels - review 6): `phase: null` IS the state the entry mounts in,
	   so a second row documented no state of its own while the tuple declared it as
	   one. What the pair proved - that the props path and the mount path agree - is
	   recorded in the stories file, where the measurement belongs.

	   THE TWO reduced-motion ROWS are this surface's animation seen the way a user
	   who asked for less motion sees it (design D5; the repo's convention, as in
	   `chat-composer-band` and `chat-run-panel`). The rig answers
	   `prefers-reduced-motion: reduce` at CAPTURE time, so the panel's own duration
	   cap applies and both working marks rest frozen on their first frame - and the
	   frames are the proof of that: every keyframe in this surface is written so its
	   RESTING state is the visible one, and until these rows existed nothing on this
	   surface showed it. `mid-install` carries the running step's ring and
	   `default` the rail's head mark, which are the two places the panel moves; they
	   get their own directories rather than a ninth state because they are the same
	   payloads under a different preference, not different states.

	   AND THEY ARE BYTE-IDENTICAL TO THEIR COUNTERPARTS - 12 of 12 themes each, by
	   md5 - which is a measurement, not an oversight, and it is the same identity
	   the repo's other reduced-motion set has (`activity-chips-reduced-motion`
	   against `activity-chips`, verified the same way). It is also what the property
	   MEANS here: every still this rig takes is already an animation-declined frame
	   (it injects `animation: none` before the shutter), so "the preference changes
	   nothing in the picture" is exactly the claim that the resting state is the
	   visible one - the one thing a reduced-motion user must not lose. A row whose
	   frames DIFFERED from its counterpart would mean the panel renders something
	   under one preference that it does not render under the other, which is the
	   defect these rows exist to catch.

	   AND THE MOTION PAIR IS THE ONE EXCEPTION TO THAT DECLINED SHUTTER (design
	   round 2, D9): `mid-install-motion-1` and `-2` take the same story through
	   the rig's `{ liveMotion, phaseMs }` option - whose hold pauses the CSS
	   animation the mark carries and sets its `currentTime` - half of the 1.8s
	   `install-turn` cycle apart, so the ring's accent quadrant is recorded at a
	   SECOND position and the turn can be checked from the committed set rather
	   than only from a live probe. They prove the shipped stylesheet turns this
	   ring in the built Storybook; they do not prove anything about a live app
	   or about reduced motion (the two rows above are that claim's frames). The
	   `motionSelector` value is what locates the rail's mark - the composer's
	   default selector would hold nothing here. */
	["installer-installercontent--default", 640, 480],
	[
		"installer-installercontent--default",
		640,
		480,
		{ dir: "unannounced-reduced-motion", reducedMotion: true },
	],
	["installer-installercontent--first-stage", 640, 480],
	["installer-installercontent--mid-install", 640, 480],
	[
		"installer-installercontent--mid-install",
		640,
		480,
		{ dir: "reduced-motion", reducedMotion: true },
	],
	/*
	 * The turn at a second position, one pair for `mid-install` (design round 2,
	 * D9; the set's note above says what the pair proves and what it does not).
	 * `phaseMs` 900 is half of the 1.8s cycle; 0 is the resting frame every
	 * other still of this set already shows, so the two are the same story,
	 * theme and rig, half a turn apart. See the rig's `{ liveMotion }` note for
	 * why the hold exists and why only a tuple whose subject IS the motion may
	 * take it.
	 */
	[
		"installer-installercontent--mid-install",
		640,
		480,
		{
			dir: "mid-install-motion-1",
			liveMotion: true,
			phaseMs: 0,
			motionSelector: '[class~="animate-install-turn"]',
		},
	],
	[
		"installer-installercontent--mid-install",
		640,
		480,
		{
			dir: "mid-install-motion-2",
			liveMotion: true,
			phaseMs: 900,
			motionSelector: '[class~="animate-install-turn"]',
		},
	],
	["installer-installercontent--verifying", 640, 480],
	["installer-installercontent--failure-before-phase", 640, 480],
	["installer-installercontent--failure", 640, 480],
	["installer-installercontent--failure-fallback", 640, 480],
	["installer-installercontent--installed", 640, 480],
	/* The transcript's top slot. Its whole claim is that it does not change
	   height, which is a COMPARISON between states — so the boards stack the
	   states between rules rather than showing one per frame. `app-minimum-width`
	   is captured because the wide board is what let a wrapping failure state
	   ship: the failure copy fits at 512px and wraps at the 252px the content box
	   measures at the app's own 800px minimum window. Sized to the boards. */
	["chat-older-history-slot--every-state", 900, 520],
	["chat-older-history-slot--app-minimum-width", 900, 780],
	["chat-older-history-slot--windowed-sentence", 900, 260],
	/* The transport-down branch: a failure the reader cannot answer is not
	   painted as one. Paired rows at both widths, so the comparison is in the
	   frame rather than across two of them. */
	["chat-older-history-slot--transport-down", 900, 800],
	/* The state this branch's ONE user-visible change produces, rendered in the
	   real transcript: `failed` outranking `windowed`/`idle` (use-scroll-paging's
	   `slotState`), so a reader whose asks are all failing reads "Could not load
	   earlier messages - Try again" instead of a gesture that cannot work. The
	   precedence lives in the HOOK, so no board built from `OlderHistorySlot`
	   alone can show it; this row is the capture target the design round asked
	   for, registered with the story (`older-history-slot.stories.tsx`,
	   `InTranscriptFailed`) and deliberately NOT shot in this pass - the capture
	   window is contended by four other lanes. Sized to the story's own
	   `h-[520px]` frame, whose content it fills. */
	["chat-older-history-slot--in-transcript-failed", 900, 520],
	/* The honest end (remote-load-hydration): the transcript above real rows with
	   `has_more: false` and NO proof the read ever saw the conversation - the
	   state a stored remote session's cold open lands in, where "Start of
	   conversation" would be a claim nobody established. The gate lives in the
	   HOOK (`use-scroll-paging.ts`'s `slotState`, on the transcript's
	   `hydrationProven`), so no board built from `OlderHistorySlot` alone can
	   show it; registered with the story (`older-history-slot.stories.tsx`,
	   `InTranscriptUnproven`). Sized to the story's own `h-[520px]` frame, whose
	   content it fills. */
	["chat-older-history-slot--in-transcript-unproven", 900, 520],

	/* The other half of the transcript's completeness: a reader who returns from
	   another conversation, in the two states the fix is about. The claim is a
	   COMPARISON — the same transcript with the rows written during the absence
	   missing, then present — so the pair is what carries it, and both are built
	   by the production reducer from wire-shaped frames (the way
	   `chat-tool-rows--joined-mid-turn` is). Sized to their own content: the
	   transcript is `overflow-auto` with `column-reverse`, so a viewport shorter
	   than the rows photographs a scrolled corner of it and cuts off the oldest
	   rows — which are exactly the ones in question. */
	["chat-reconnect-gap--gap", 1024, 480],
	["chat-reconnect-gap--restored", 1024, 560],
	/* The state the report is about: the reader returns WHILE the turn runs. The
	   restored rows carry a call that succeeded and one that failed, and the
	   turn's own liveness line and running call sit below them. Captured in the
	   two `localOperator` palettes only: the claim is about the ink/ground
	   relationship of three states the brand pair already spans, and the palette
	   floors belong to `check-themes`, not to a twelve-frame sweep of one state. */
	["chat-reconnect-gap--restored-running", 1024, 620],
	/* The transcript's ENDING when a finished conversation is read with the
	   runtime's own stale `live_events` seed folded in — the operator's report:
	   `wait`/`hub`/`task`/`bash` rows from the previous morning painted UNDER the
	   final assistant message. Both orders are built by the SHIPPED reducer from
	   the real journal of session `f91fbda61750`
	   (`scripts/fixtures/stale-seed-order.json`): `Before` runs the pre-fix fold
	   (`applyEvent` per seed event at the reader's arrival) and `After` runs
	   `applyLiveSeed` with the snapshot's own `streaming: false`. They are one
	   tree's frames rather than a base/head pair, because a pair from two trees
	   cannot be re-captured once the base moves; `README.md` in the set says so
	   where the images live.

	   All four declare 800 as a VIEWPORT FLOOR, not as the delivered size: the
	   story pins the transcript pane to the reader's own 685px and the harness
	   floors its viewport at the document height, so the committed frames are the
	   pane plus the caption (the harness delivers them at whatever that measures).
	   The pin is the point — a transcript story with no fixed height grows its
	   viewport to its content, and the `Arrival` state then paints the answer 48%
	   down a 3058px frame instead of out of the pane, which the frame's own caption
	   would be contradicting. `Arrival` is the unreduced seed; `Seam` narrows it to
	   the newest twelve unlabelled calls so the answer and what sits under it fit
	   one frame together. */
	["chat-stale-seed-order--before-arrival", 1280, 800],
	["chat-stale-seed-order--after-arrival", 1280, 800],
	["chat-stale-seed-order--before-seam", 1280, 800],
	["chat-stale-seed-order--after-seam", 1280, 800],
	/* The END of the pane when a send ages out of the reader's window — the
	   operator's report: the "push it to my private github" exchange (19:00)
	   stuck at the trailing edge of a conversation, under content more than 40
	   minutes newer, on every re-open. Both orders are built by the SHIPPED
	   reducer from the real session's own payloads
	   (`scripts/fixtures/stranded-send-order.json`): `Before` spells out the
	   pre-fix tail block's ranking (the send and its exchange pinned after
	   every placed row, which is literally what `withTimeOrder` did before
	   `releasedEchoes` existed) and `After` is the discharge. ONE TREE's
	   frames, not a base/head pair, and no seal (the seal only drops rows the
	   reader can re-read; it cannot change the rank, and the reducer test
	   covers it with the seal in place so both orders here carry every row).

	   `Tail` is the reader's arrival at the conversation's end; `Slot` narrows
	   the windows to the exchange's own neighbourhood so the rank is visible
	   in one pane — the seam idiom. All four floor the viewport at 800: the
	   story pins the transcript pane to the reader's own 685px and the harness
	   floors its viewport at the document height, so the committed frames are
	   the pane plus the caption. The disorder is born of the send and lives in
	   the in-memory transcript state, so a fresh app open of a copied session
	   cannot show it — the pair over this fixture through the production
	   component IS the faithful capture, and the set's README says so. */
	["chat-stranded-hold-order--before-tail", 1280, 800],
	["chat-stranded-hold-order--after-tail", 1280, 800],
	["chat-stranded-hold-order--before-slot", 1280, 800],
	["chat-stranded-hold-order--after-slot", 1280, 800],
	/* The phantom compose rows: the four rows the operator photographed stuck at
	   the bottom of a conversation waiting on subagents — `hub composing 2.0 KB`
	   and three `wait composing` rows, all of them calls the harness NEVER RAN.
	   Built by the SHIPPED reducer from the real snapshot's frames
	   (`scripts/fixtures/phantom-compose-rows.json`), and the states are the
	   contract's endings rather than a montage: `arrival` is the seed as it
	   arrives, `settled`/`settled-open` the verdict on the row its own
	   announcement left, `settled-empty` a call that composed nothing,
	   `queued`/`queued-seeded` the dictation ending with and without a row on
	   screen to settle, and `durable-twin`/`durable-twin-open` the case where the
	   transcript's own row is loaded.

	   THE `before` HALF IS NOT THIS TABLE'S, and that is the point of it: those
	   frames are the same states rendered by the BASE tree
	   (`phantom-compose-rows-before.stories.tsx`, deliberately not listed here),
	   captured in a worktree at the base commit and moved under
	   `chat-phantom-compose-rows/before/`, which `manifest.json` declares as a
	   supplementary set with its own `source`. A `before` captured from this tree
	   photographs the fix — the first pass of this set did exactly that, and
	   agent review round 1 caught it by folding the committed fixture through the
	   real pre-fix reducer and finding the fields identical and the order not.
	   `README.md` in the set carries the recipe.

	   `settled-narrow` is captured at 420px because the fixed summary is eleven
	   characters longer than the composing one it replaced, so the shed order
	   under width pressure is part of what this change has to show. */
	["chat-phantom-compose-rows--after-arrival", 1280, 800],
	["chat-phantom-compose-rows--after-settled", 1280, 800],
	["chat-phantom-compose-rows--after-settled-open", 1280, 800],
	["chat-phantom-compose-rows--after-settled-empty", 1280, 800],
	["chat-phantom-compose-rows--after-settled-narrow", 420, 800],
	["chat-phantom-compose-rows--after-queued", 1280, 800],
	["chat-phantom-compose-rows--after-queued-seeded", 1280, 800],
	["chat-phantom-compose-rows--after-turn-death", 1280, 800],
	["chat-phantom-compose-rows--after-durable-twin", 1280, 800],
	["chat-phantom-compose-rows--after-durable-twin-open", 1280, 800],
	/*
	 * THE INTERRUPTED-VS-FAILED ROWS. One call is shown in three projections -
	 * a steering skip LIVE (the terminal compose frame's `not_run_kind:
	 * "skipped"`), the SAME call after a reload (the durable synthetic result,
	 * `details.__fault: "skipped"`), and a call the USER stopped from the end
	 * event's own `aborted` marker with no client stop window standing - plus
	 * the control (a genuine `execution` failure, which must not move) and a
	 * closed turn whose fold chip and foot both count the skip. The production
	 * reducer folds `scripts/fixtures/interrupted-rows.json` through
	 * `interrupted-rows.stories.tsx`; the BEFORE half is the declared
	 * supplementary `chat-interrupted-rows-before/`, the same stories against
	 * the base tree's reducer.
	 */
	["chat-interrupted-rows--skip-live", 1280, 800],
	["chat-interrupted-rows--skip-live-expanded", 1280, 800],
	["chat-interrupted-rows--skip-durable", 1280, 800],
	["chat-interrupted-rows--stop-mid-flight", 1280, 800],
	["chat-interrupted-rows--stop-expanded", 1280, 800],
	["chat-interrupted-rows--genuine-failure", 1280, 800],
	["chat-interrupted-rows--turn-counts", 1280, 800],
	["chat-interrupted-rows--skip-durable-narrow", 720, 800],
	["chat-interrupted-rows--skip-durable-narrow-expanded", 720, 800],
	/*
	 * THE GENERATING-IMAGE CARD'S STATES (the image-gen programme's surfaces
	 * lane, round-1 shell). The card is mounted directly from the view-model
	 * adapter (`image-gen-card.stories.tsx`), because the states it must show
	 * are the ones a durable transcript cannot honestly carry: `queued`,
	 * `running` (with and without the frozen-in-later progress fields) and
	 * `cancelling` are LIVE states, and no producer on today's wire generates
	 * them for this tool - the daemon-side half of the pair is the
	 * `imagegen-card` driver scene, whose fixture rows can only be settled
	 * (done/failed/cancelled), so THESE stories are the live states' frames.
	 * `done`, `failed` and `cancelled` are re-shown here through the same view
	 * type so the design round can compare the story's chrome against the real
	 * app's frames, and `affordances` is the actions matrix (cancel only vs
	 * all three slots - restart/steer are deliberately unwired in integration
	 * until the regenerate op is named).
	 *
	 * THE VIEWPORTS ARE THE STORIES' OWN FRAME HEIGHTS, not a fixed canvas:
	 * each mount is content-sized, and a taller capture would photograph the
	 * card adrift in ground - the exact frame the paint floor exists to refuse
	 * (the same reading `tool-row.stories.tsx`'s Frame carries; the trace-fold
	 * cells are captured at their own 130px for this reason). The two
	 * DIRECT-mount stories (the progress fields and the affordance matrix) are
	 * captured at 640 wide so their 560px stack fills the column rather than
	 * floating in a 1280 canvas.
	 *
	 * THE `reduced-motion` CELL is the SAME running story with
	 * `prefers-reduced-motion: reduce` emulated at the viewport (the app's cap
	 * is a media block, which a story cannot set), at the running entry's own
	 * size so the pair reads as one state animating and parked. It exists
	 * because the parking span is the part of this card that ONLY pixels can
	 * settle: the class-presence check could not see that a repeated image
	 * puts the band back on-tile at every `±200%` position (design round 1,
	 * D1), and this cell is the frame that fails if `bg-no-repeat` ever
	 * leaves the span.
	 *
	 * SAY PLAINLY WHAT THE FRAME IS: the rig settles animations before every
	 * shutter, and this card adds no reduced-motion-specific pixels besides the
	 * cap's own parking, so the pair of cells is BYTE-IDENTICAL when the fix
	 * holds (`running` and `reduced-motion`, each palette - same sha256). What
	 * the cell evidences is the media state itself and the resting phase: a
	 * span whose rest is on-tile (the pre-D1 classes) makes THIS frame carry
	 * the sheen, in both spots at once, which is why one cell is enough.
	 */
	["chat-image-generation--queued", 1280, 220],
	["chat-image-generation--running", 1280, 420],
	[
		"chat-image-generation--running",
		1280,
		420,
		{ dir: "reduced-motion", reducedMotion: true },
	],
	["chat-image-generation--progress-fields", 640, 600],
	["chat-image-generation--cancelling", 1280, 420],
	["chat-image-generation--done", 1280, 560],
	["chat-image-generation--failed", 1280, 460],
	/*
	 * 640 wide, alone among the Frame captures: the cancelled story's one
	 * interrupted row is a column of ink a 1280 frame buries - measured
	 * 98.84% ground against the floor's 98.50% - and the card is a 560px
	 * object, so the narrower frame is also the truer one.
	 */
	["chat-image-generation--cancelled", 640, 300],
	["chat-image-generation--affordances", 640, 640],
	/*
	 * The two cells the wiring round added (harness #2089's canonical payload
	 * reaches the card): `mid-walk-failure` is a LIVE failure frame - the
	 * wire's `stage: null` plus the `error`/`error_type` pair on an unsettled
	 * call - and `already-finished` is the cancel conflict's receipt
	 * (`error_type: media_already_completed`). Both are ONE-record Frame
	 * stories, so 640 wide like `cancelled` above them: a 1280 frame buries a
	 * single row's ink. The mid-walk frame is live-only by the wire's own
	 * contract, and the conflict receipt - though the durable row carries its
	 * pair too - has no other default-frame rendering, so the story set is
	 * these states' one picture (agent review round 1, F2 lifted the earlier
	 * "a durable transcript can hold neither", imprecise for the receipt).
	 */
	["chat-image-generation--mid-walk-failure", 640, 360],
	["chat-image-generation--already-finished", 640, 260],
	/*
	 * THE VIDEO VARIANTS (the video phase's desktop card): the six states with
	 * the material noun moved, the completion pair (one row with the artifact
	 * through the player — real bytes over the story's stubbed relay — and one
	 * receipt-only row that must render without it), the player's resolving and
	 * missing states, and the running pair that IS the R4 affirmative: the
	 * image call beside the video call draws Cancel this mount wired, the video
	 * call draws nothing. The `ready` cell releases its own shutter only once
	 * the blob-backed player has decoded a frame.
	 */
	["chat-image-generation--video-queued", 1280, 220],
	["chat-image-generation--video-running", 1280, 540],
	["chat-image-generation--video-cancelling", 1280, 300],
	["chat-image-generation--video-done", 1280, 480],
	["chat-image-generation--video-player-resolving", 640, 300],
	["chat-image-generation--video-player-missing", 640, 300],
	["chat-image-generation--video-failed", 640, 220],
	["chat-image-generation--video-cancelled", 640, 220],
	["chat-image-generation--video-conflict", 640, 220],
	/* THE PRE-MARKER CONTINUATION ROWS. A goal-continuation row written before
	   the `harness_injected` stamp existed carries no marker to read - and one
	   still arrives from an owner on an older build - so hiding only stamped
	   rows painted the harness's words as the person's own (the operator's
	   stored transcript held ten such rows, 2026-09-29). The production reducer
	   folds `scripts/fixtures/harness-chrome-legacy.json` through
	   `harness-chrome-legacy.stories.tsx`; the BEFORE half is the declared
	   supplementary `chat-harness-chrome-legacy-before/`, the same stories
	   against the base tree's reducer (which hides stamped rows only).
	   `typed-near-miss` is the control: the person's own words, opening with the
	   same head, must paint in both halves. `multi-cycle` is the same class at
	   the operator's real length - one ask, three (work turn, continuation)
	   cycles and the answer - because the repetition is the shape a folding fix
	   breaks on, and all three rows must go together. */
	["chat-harness-chrome-legacy--stored-transcript", 1280, 800],
	["chat-harness-chrome-legacy--live-arrival", 1280, 800],
	["chat-harness-chrome-legacy--typed-near-miss", 1280, 800],
	["chat-harness-chrome-legacy--multi-cycle", 1280, 800],
	/* The SAME CLASS while the turn is LIVE, which the pair above deliberately does
	   not cover: its fixture is a finished turn (`streaming: false`), where a
	   clockless frame that would create a row is refused. With a turn in flight
	   the fold this change replaces painted it at the reader's arrival instead, and
	   the operator's report is that state — opening session `c1c7072b735c` mid-turn
	   painted the OPENING turn's eight `bash` calls, an hour earlier, under the
	   running `wait`, each showing its output's first line where the command
	   belongs. The `After` frames are built by the SHIPPED reducer from the real
	   journal and the real snapshot seed of that session (`scripts/fixtures/
	   trace-order.json`, harvested by `scripts/harvest-trace-order-fixture.mjs`);
	   the `Before` frames by a story-local re-implementation of the pre-fix fold,
	   because the state they are evidence about no longer exists in the shipped
	   code and a pair shot from two trees cannot be re-captured once the base
	   moves. `Report` folds the eight calls the report proves — the page at that
	   moment names none of them (`page_names_ghosts: []`) — over the in-flight
	   frame; `Live` folds the unmodified harvest — 100 retained ends, 59 of them
	   naming a call the page cannot label. The pane is pinned here for the same
	   reason as the pair above, and the arrival stamp is derived from the
	   snapshot's own in-flight call so the frames do not move between captures. */
	["chat-trace-order-while-live--before-report", 1280, 800],
	["chat-trace-order-while-live--after-report", 1280, 800],
	["chat-trace-order-while-live--before-live", 1280, 800],
	["chat-trace-order-while-live--after-live", 1280, 800],
	/* `/`-completion: the composer's slash popup, in both of its phases.
	   Captured from `slash-commands.stories.tsx`, which renders the PRODUCTION
	   popup from wire-shaped fixtures — the rows the backend's
	   `command-entities` route sends, shaped by the production `argumentRows`
	   and ranked by the production `matchCommands`, so a frame here is evidence
	   about a shape that really arrives rather than a hand-written list.

	   Sized to the popup plus the composer box it anchors to, at the width the
	   popup actually spans (the composer's, not the window's), because the
	   numbers column's shed order is measured against THAT width: the narrow
	   entry is a 330px composer, which is what the `@container/slash` query
	   answers. A frame taken at 1280 would photograph a layout no composer has
	   and hide the one rule this set exists to show. */
	/*
	 * THE COMPOSER'S `@` MENTION LAYER: the chip drawn behind the sentence, and the
	 * picker over it.
	 *
	 * A narrowed surface of its own rather than entries appended to a neighbouring
	 * set, because the claim is new rather than a re-take of an old one. The band's
	 * own measure is the app's default window (1380x872), so every chip frame is
	 * read at the width the app ships; `wrapped-mention` narrows the COLUMN to
	 * 420px inside that viewport, which is the frame the fill's per-line-fragment
	 * behaviour is read from, and `picker-rows` is captured TWICE because the row
	 * budget is a claim about two frames: 1380x768 for the ceiling and 768x520 for
	 * the floor, where the region must show fewer rows rather than push the shell
	 * off the bottom.
	 *
	 * `quoted-mention` is design round 1's D2 and review round 2's own note: the
	 * quoted form `@"my file.txt"` paints ONE fill over a space, which is the shape a
	 * merged pair used to have, so it is the pair to `adjacent-mentions` and the last
	 * state on this surface that was argued rather than photographed.
	 *
	 * `before-no-mentions` is the pair's other half on purpose: it is the same
	 * sentence with the same file named as prose, which is what `origin/main` paints
	 * for it, so a reader can compare the feature rather than two of its states.
	 */
	["chat-mention-chips--before-no-mentions", 1380, 872],
	["chat-mention-chips--mention-at-rest", 1380, 872],
	["chat-mention-chips--mentions-at-the-edges", 1380, 872],
	["chat-mention-chips--adjacent-mentions", 1380, 872],
	["chat-mention-chips--quoted-mention", 1380, 872],
	["chat-mention-chips--unresolved-stays-prose", 1380, 872],
	["chat-mention-chips--chip-needs-approval", 1380, 872],
	["chat-mention-chips--caret-inside-token", 1380, 872],
	["chat-mention-chips--wrapped-mention", 1380, 872],
	/*
	 * The four surfaces this remediation added, each a state a finding named:
	 * `harness-cannot-expand` is the SKEW state — a backend that does not advertise
	 * the `references` capability, so no list and no chip, which is an install whose
	 * backend predates the key or one whose `LOCAL_OPERATOR_AT_REFERENCES` kill switch
	 * is off — `small-view-520` is the
	 * field's 6px inset that decided the overhang, `scrolled-draft` is the fill
	 * layer travelling with the field's own scroll, and `atomic-delete` is the one
	 * chip promise that is not a drawing.
	 */
	["chat-mention-chips--harness-cannot-expand", 1380, 872],
	["chat-mention-chips--small-view-mention", 1380, 872],
	["chat-mention-chips--scrolled-draft", 1380, 872],
	["chat-mention-chips--atomic-delete", 1380, 872],
	["chat-mention-chips--no-rows-enter", 1380, 768],
	["chat-mention-chips--picker-open", 1380, 768],
	["chat-mention-chips--picker-drilled", 1380, 768],
	["chat-mention-chips--picker-descend", 1380, 768],
	["chat-mention-chips--picker-no-match", 1380, 768],
	["chat-mention-chips--picker-empty-folder", 1380, 768],
	["chat-mention-chips--picker-unreadable", 1380, 768],
	["chat-mention-chips--picker-many-rows", 1380, 768],
	/*
	 * The projects section, and the AFTER half of the `@`-popup pair this
	 * branch's design names. Its BEFORE half is `picker-open` above: that story's
	 * harness carries no `projects` key, which is what a current release of this
	 * app ships against, and the same code renders the file-only popup there —
	 * no headers, the same rows — so the two frames compare the section rather
	 * than two states of it.
	 */
	["chat-mention-chips--picker-with-projects", 1380, 768],
	/* The full first page's own frame (QA round 2's Q-3): twelve projects put ONE
	 * header in the window, and the region's edge lands on a whole row because
	 * the cap is measured from the content the scroller draws, not from every
	 * header the listing holds. */
	["chat-mention-chips--picker-heavy-projects", 1380, 768],
	/*
	 * The design's own narrow case, 800x600, as its open item 3 asks: the picker's
	 * top edge must be inside the column and the row count must have FALLEN rather
	 * than the shell being pushed off the bottom. The same story twice is the
	 * comparison — the budget is a claim about two frames, not about the formula.
	 */
	["chat-mention-chips--picker-many-rows", 800, 600, { dir: "budget-800x600" }],
	/*
	 * And the ceiling, at the band's own window: the budget's other end. The
	 * formula clamps at eight rows whatever the room, so a frame at 1380x872 is
	 * what shows the ceiling rather than the room — three frames of one story, for
	 * the three answers 4, 7 and 8.
	 */
	[
		"chat-mention-chips--picker-many-rows",
		1380,
		872,
		{ dir: "ceiling-1380x872" },
	],
	/*
	 * And the FLOOR the design's open item 3 names, which no frame had shown
	 * (design round 1, D7): at this window the room above the anchor buys exactly the
	 * three rows `atRowBudget` clamps at — a taller window is four or more and a
	 * shorter one overflows the window's own top edge, because the floor holds the
	 * region at three rows whatever the room — so a reader can see the clamp bind,
	 * rather than read it as a branch in a pure function.
	 */
	["chat-mention-chips--picker-many-rows", 768, 520, { dir: "floor-768x520" }],
	["chat-slash-completion--command-phase", 768, 460],
	/* Two rows: `/tea` matches the primary and its alias, in registry order. */
	["chat-slash-completion--command-phase-narrowed", 768, 220],
	/* One row, found by SUBSEQUENCE — `/lgt` finds `logout` where the old
	   prefix filter found nothing. */
	["chat-slash-completion--command-phase-fuzzy", 768, 200],
	/* Six teams, one marked current: the roster the word-completion opens. */
	["chat-slash-completion--argument-phase-teams", 768, 340],
	/* And the same list narrowed by the ARGUMENT, not by the command word. */
	["chat-slash-completion--argument-phase-narrowed", 768, 200],
	/* The price/window column: `free`, `usage-based`, a three-significant-
	   figure pair, and a row nobody quoted (blank, never `free`). */
	["chat-slash-completion--argument-phase-models", 908, 320],
	/* `/model default` holds the direct machine-default action row. */
	["chat-slash-completion--argument-phase-model-default-action", 768, 220],
	/* The cold-owner empty list — "not reported yet", which is a different
	   fact from "this model has none". */
	["chat-slash-completion--argument-phase-empty", 768, 300],
	/* The shed order under pressure: numbers dropped, name kept. */
	["chat-slash-completion--argument-phase-narrow-composer", 378, 300],
	/* A pick that CONNECTS: the `/model` list's needs-sign-in row and the connect
	   footer on both lines (U4, the inline counterpart of the dialog's D2
	   frame), with the longer completing sentence at the narrowest supported
	   width as the second case. */
	["chat-slash-completion--argument-phase-needs-sign-in", 980, 620],
	/* A command typed into a sentence, the list above the prose. */
	/* The mid-draft state round-1 D1 judged AND the state the fix puts in its
	   place, as the two cases of one board — the after-picture is absence, and a
	   lone composer story counts five elements against this rig's floor of nine,
	   so a board is the only shape that can carry it (round 2, D5). Then the
	   `/compact` row a reader meets when they type `/comp`. */
	["chat-slash-completion--inline-mid-draft-pair", 768, 640],
	["chat-slash-completion--compact-row", 768, 340],
	/* The state a name pick produces: list closed, caret after the space. */
	["chat-slash-completion--name-list-completed", 768, 260],
	/* A long list: the popup keeps its own scroll at its row cap. */
	["chat-slash-completion--command-phase-scrolled", 768, 460],
	/* The SIXTH inline source and the only renderer-local one: `/theme` lists the
	   `@shared/themes` table its dialog reads. Added with the round-1 disclosure
	   (R4) so the inline set has evidence for every source it claims. */
	["chat-slash-completion--argument-phase-themes", 768, 340],
	/* A query that matches nothing while the list HAS rows — its own sentence,
	   not "not reported yet". */
	["chat-slash-completion--argument-phase-no-match", 768, 200],
	/* Loading and failure, the two transient states that had no frame (D5). */
	["chat-slash-completion--argument-phase-loading-and-error", 768, 300],
	/* The truncation HALF of the shed order at ~520px: numbers shown, name
	   giving. The 330px frame shows numbers dropped and the 908px frame shows
	   nothing squeezed, so this is the width where the question lives (D5). */
	["chat-slash-completion--argument-phase-truncating-name", 768, 680],
	/*
	 * The five read-only diagnostic panels (`/analytics`, `/session`, `/info`,
	 * `/context`, `/failovers`).
	 *
	 * One viewport family, because the panel shell is one geometry: `max-w-5xl`
	 * (1024px) plus the scrim, so 1140 is the narrowest viewport in which the
	 * dialog is its own shipped width rather than a responsive fallback. The
	 * heights are sized PER STATE, and that is the same call `/usage`'s states
	 * make: at a fixed 1100 tall, `empty`, `loading` and `gated` are mostly scrim
	 * and cross `check-evidence`'s uniformity ceiling, which is that guard
	 * working rather than a frame to argue with. `dense` is the one frame that
	 * has to overhang: it exists to show the fold rule and the 20px fade over a
	 * body that really does continue.
	 *
	 * `narrow` is 720 for the reason `/usage`'s is: the picker host is
	 * portal-rendered and viewport-fixed, so the VIEWPORT is the only thing that
	 * can produce the narrow layout. Every other entry is the dialog's own size.
	 */
	["panels-analytics--populated", 1140, 980],
	/* The session-free panel: `/analytics` with no conversation in front of the
	   user, so the `This session only` check is absent and the scope still reads
	   `all sessions`. Paired with `populated`, which carries the check.

	   `dir` is named on BOTH session-free entries because this story is now swept
	   at two widths: the capturer derives a leaf from the story name, and with two
	   widths it would silently move the committed `session-free` frames to
	   `session-free@1140`. */
	["panels-analytics--session-free", 1140, 980, { dir: "session-free" }],
	/* The same state at 720px, which is the width § 11's narrow row asks for and
	   the one no committed frame carried in this state (design round 1, D4):
	   `panels-analytics--narrow` is the SESSION-ful story, so "the removed scope
	   cluster does not shift the surviving controls" had no frame for the state
	   this change adds. The toolbar's groups keep their boxes at 720 too, which is
	   what the frame is for. */
	["panels-analytics--session-free", 720, 980, { dir: "session-free-narrow" }],
	/*
	 * The same payload with the pointer ON THE BAR, which is what this change is
	 * about: recharts' own cursor for a `BarChart` is a full-height rectangle over
	 * the category band, so before this branch the frame under the pointer showed
	 * the whole COLUMN highlighted and the bar the question was about unchanged.
	 * The story adds nothing (`panels-analytics--populated-hover`), because
	 * `:hover` cannot be a story state; the rig's own CDP input is what puts the
	 * pointer there. `hoverSettleMs` is the tooltip's 400 ms open delay — without
	 * it the frame is the resting state under a name that claims a hover.
	 */
	[
		"panels-analytics--populated-hover",
		1140,
		980,
		{
			hover: ".recharts-bar-rectangle .recharts-rectangle",
			hoverSettleMs: 900,
		},
	],
	/*
	 * The same hover on a bar of a few pixels: review round 1 (D7) found every
	 * hover frame pointing at the shortest NON-zero bar, which is still 834k of a
	 * 1.9M peak, so "is the step findable on a thin bar" had no frame. The story
	 * puts a 60k day first and the same selector lands on it.
	 */
	[
		"panels-analytics--populated-hover-shallow",
		1140,
		980,
		{
			hover: ".recharts-bar-rectangle .recharts-rectangle",
			hoverSettleMs: 900,
		},
	],
	["panels-analytics--refreshing", 1140, 980],
	["panels-analytics--thirty-days", 1140, 1020],
	["panels-analytics--this-session-only", 1140, 980],
	["panels-analytics--unpriced", 1140, 980],
	["panels-analytics--partial-cost", 1140, 980],
	["panels-analytics--no-daily-rows", 1140, 980],
	["panels-analytics--unnamed-sessions", 1140, 980],
	/*
	 * The tokens-per-second states. `pre-metric-ledger` is the one that matters
	 * most on the day this ships: it is the operator's OWN history — every decode
	 * cell `—` while the wall column carries real numbers — and the whole point of
	 * the pair is that those are different measurements rather than one rendered
	 * twice. `model-rows-*` are the slow read's own three states.
	 *
	 * TWO ENTRIES PER STORY, because the body cap makes one frame impossible:
	 * the panel body is `min(76vh, 760px)` (`picker-host.tsx`) and the By-model
	 * table is the SECOND-TO-LAST section, below the stat grid, the chart and the
	 * two aggregate tables, so a taller viewport adds margin rather than content
	 * — the same property the by-session note below records. The at-rest entry is
	 * where the pane's top, the new rate column and the coverage line are; the
	 * `-model` entry parks the body on the section itself through `MODEL_SECTION`,
	 * which is the only frame that holds a model row.
	 *
	 * Design round 2 (D9) is what the second half is for: without it,
	 * `partial-rate-coverage` and the three `model-rows-*` states captured
	 * BYTE-IDENTICAL frames in all twelve themes, because everything that tells
	 * them apart lives inside the section and the section was out of frame. Four
	 * story names rested on one image, and the pane's new surface was
	 * unfalsifiable in its own evidence.
	 */
	["panels-analytics--pre-metric-ledger", 1140, 1240],
	[
		"panels-analytics--pre-metric-ledger",
		1140,
		560,
		{ dir: "pre-metric-ledger-model", scrollTo: MODEL_SECTION },
	],
	["panels-analytics--partial-rate-coverage", 1140, 1240],
	[
		"panels-analytics--partial-rate-coverage",
		1140,
		560,
		{ dir: "partial-rate-coverage-model", scrollTo: MODEL_SECTION },
	],
	["panels-analytics--model-rows-loading", 1140, 1240],
	[
		"panels-analytics--model-rows-loading",
		1140,
		560,
		{ dir: "model-rows-loading-model", scrollTo: MODEL_SECTION },
	],
	["panels-analytics--model-rows-empty", 1140, 1240],
	[
		"panels-analytics--model-rows-empty",
		1140,
		560,
		{ dir: "model-rows-empty-model", scrollTo: MODEL_SECTION },
	],
	["panels-analytics--model-rows-unavailable", 1140, 1240],
	[
		"panels-analytics--model-rows-unavailable",
		1140,
		560,
		{ dir: "model-rows-unavailable-model", scrollTo: MODEL_SECTION },
	],
	/*
	 * The same state with the panel body parked at its END, which is the only way
	 * the By-session table's rows are in the picture at all: review round 1 (D6)
	 * found this story's frame byte-identical to `populated` in ten of twelve
	 * themes, because the distinguishing rows (the hex ids) sit below a body fold
	 * that is capped at `min(76vh, 760px)` — so a taller VIEWPORT does not reach
	 * them, it only adds margin. The scroll position is browser state no story can
	 * set, which is what `scrollToEnd` is for; the at-rest frame stays in its own
	 * directory, as did `chat-tool-rows--expanded-overflow-narrow-end`.
	 */
	[
		"panels-analytics--unnamed-sessions",
		1140,
		980,
		{
			dir: "unnamed-sessions-end",
			scrollToEnd: "[data-panel-body]",
		},
	],
	["panels-analytics--empty", 1140, 460],
	["panels-analytics--loading", 1140, 460],
	["panels-analytics--unavailable", 1140, 400],
	["panels-analytics--dense", 1140, 1100],
	["panels-analytics--narrow", 720, 980],
	/*
	 * THE BY-CHANNEL SECTION (the cost-channels project). `channels` is
	 * `populated` plus the golden fixture's five-row table (~one table taller
	 * than the 980 frames above); `channels-untracked` is the same with a
	 * one-row table and the mandatory sentence; `channels-gated` is the same
	 * object on a backend that does not advertise the capability, and its
	 * height is `populated`'s because the section must not exist at all.
	 */
	["panels-analytics--channels", 1140, 1240],
	/*
	 * The section itself sits BELOW the fold, and the at-rest frame cannot
	 * reach it: the panel body is capped at `min(76vh, 760px)`, so a taller
	 * viewport only adds margin (the measurement is `unnamed-sessions`'). The
	 * scrolled frame is the evidence for the section; the at-rest one is the
	 * evidence that everything above it is unchanged.
	 */
	[
		"panels-analytics--channels",
		1140,
		1240,
		{ dir: "channels-end", scrollToEnd: "[data-panel-body]" },
	],
	["panels-analytics--channels-untracked", 1140, 1140],
	[
		"panels-analytics--channels-untracked",
		1140,
		1140,
		{ dir: "channels-untracked-end", scrollToEnd: "[data-panel-body]" },
	],
	["panels-analytics--channels-gated", 1140, 980],
	/*
	 * The two states the first evidence round could not photograph (D8): a
	 * record with no stated amount beside an unpriceable total, and the table's
	 * own empty state. Same shape as `channels-untracked` — below the fold, so
	 * the scrolled variant is the evidence and the at-rest one shows nothing
	 * above moved.
	 */
	["panels-analytics--channels-unknown-amounts", 1140, 1140],
	[
		"panels-analytics--channels-unknown-amounts",
		1140,
		1140,
		{ dir: "channels-unknown-amounts-end", scrollToEnd: "[data-panel-body]" },
	],
	["panels-analytics--channels-no-rows", 1140, 1140],
	[
		"panels-analytics--channels-no-rows",
		1140,
		1140,
		{ dir: "channels-no-rows-end", scrollToEnd: "[data-panel-body]" },
	],
	/*
	 * The narrow By-channel frame the design round asked for (D8): the 720
	 * viewport the panel's own `narrow` story uses, scrolled to the section.
	 */
	[
		"panels-analytics--channels",
		720,
		1240,
		{ dir: "channels-narrow", scrollToEnd: "[data-panel-body]" },
	],
	/*
	 * The round-3 evidence states (design D3-1), scrolled to the section like
	 * every By-channel frame: the children parenthetical + floored `+`
	 * remainder clause on one object, and the dropped-row empty state's own
	 * sentence. A dark+light narrowed run (`--themes=localOperatorDark,
	 * localOperatorLight`) rather than the sweep's twelve — these states
	 * photograph one clause each, not a palette sweep.
	 */
	[
		"panels-analytics--channels-children-floored",
		1140,
		1240,
		{ dir: "channels-children-floored-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--channels-dropped-row",
		1140,
		1140,
		{ dir: "channels-dropped-row-end", scrollToEnd: "[data-panel-body]" },
	],

	/*
	 * THE BY-SESSION TABLE'S OWN STATES: paging, sorting, search, the filter.
	 *
	 * Two viewports are used for one reason, and it is a property of the host
	 * rather than of any of these stories: the panel body is capped at
	 * `min(76vh, 760px)` (`picker-host.tsx`), the section sits below the stat grid
	 * and the chart, and the section is taller than that cap — so NO single frame
	 * holds the strip, the twenty rows, the legend and the pager at once.
	 *
	 * Both halves of the section are therefore photographed, and the parking is
	 * the rig's rather than a story's:
	 *
	 * - the AT-REST entry parks the body on the section's TOP through
	 *   `scrollTo`, which is where the strip, the match line and the header row's
	 *   chevrons are;
	 * - the `-end` entry parks it at the body's own end through `scrollToEnd`,
	 *   which is where the legend and the pager are.
	 *
	 * Leaving the at-rest half to a `play` that clicks a control and lets the
	 * browser scroll the focused element into view is what review round 1 caught
	 * (M2/D2/D3): two committed directories were captioned with a subject no pixel
	 * contained, because a side effect is not a guarantee — the same story with a
	 * different `play` would have silently shown the panel's top instead.
	 *
	 * `session-narrow-720` is parked the same way: at 720 the claim is the strip
	 * itself, and the strip is below the fold at rest.
	 *
	 * The claims these frames CANNOT carry are asserted in each story's own
	 * `play` — `aria-sort` on the header cell, the `tbody tr` count, the live
	 * region's text and where focus is after a page turn — and the plays are
	 * scoped to the by-session table's own accessible name, because the panel body
	 * holds two tables. The model's rules are the node suite's
	 * (`scripts/analytics-session-table.test.mjs`).
	 */
	[
		"panels-analytics--populated",
		1140,
		980,
		{ dir: "populated-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--dense",
		1140,
		1100,
		{ dir: "dense-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-paginated",
		1140,
		980,
		{ scrollTo: SESSION_SECTION },
	],
	[
		"panels-analytics--session-paginated",
		1140,
		980,
		{ dir: "session-paginated-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-page-two",
		1140,
		980,
		{ scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-last-page",
		1140,
		980,
		{ scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-sorted-by-cost",
		1140,
		980,
		{ scrollTo: SESSION_SECTION },
	],
	[
		"panels-analytics--session-sorted-by-cost",
		1140,
		980,
		{ dir: "session-sorted-by-cost-end", scrollToEnd: "[data-panel-body]" },
	],
	/* The label column ascending: the order AND the chevron are at the section's
	   top, so this one frame carries both halves of the claim. */
	[
		"panels-analytics--session-sorted-by-session",
		1140,
		980,
		{ scrollTo: SESSION_SECTION },
	],
	/* The query stories are parked on the section because the match line lives in
	   the strip. The empty state is the exception: the strip stays and the table
	   does not, so the whole thing is shorter than the panel's other content and
	   needs no parking. */
	[
		"panels-analytics--session-search-match",
		1140,
		980,
		{ scrollTo: SESSION_SECTION },
	],
	["panels-analytics--session-search-empty", 1140, 980],
	[
		"panels-analytics--session-top-level-only",
		1140,
		980,
		{ scrollTo: SESSION_SECTION },
	],
	[
		"panels-analytics--session-top-level-only",
		1140,
		980,
		{ dir: "session-top-level-only-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-scale-30-d",
		1140,
		1020,
		{ scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-analytics--session-narrow-720",
		720,
		980,
		{ scrollTo: SESSION_SECTION },
	],

	["panels-session--populated", 1140, 1000],
	["panels-session--tree-cost", 1140, 1000],
	["panels-session--tree-cost-unmeasured", 1140, 1000],
	["panels-session--no-tool-calls", 1140, 1000],
	["panels-session--zero-samples", 1140, 1000],
	["panels-session--unpriced", 1140, 1000],
	["panels-session--empty", 1140, 520],
	["panels-session--unavailable", 1140, 400],
	["panels-session--loading", 1140, 460],
	["panels-session--gated", 1140, 400],
	["panels-session--dense", 1140, 1150],
	["panels-session--narrow", 720, 1000],

	/* The settings usage chart's frame over a fixture — the live settings
	   surface needs a signed-in Radient tenant, so this is the honest half. */
	["panels-settings--usage-chart-tokens", 1140, 560],
	["panels-settings--usage-chart-credits", 1140, 560],
	/* The session-free panel: `/info` with no conversation in front of the user,
	   which is the state the panel is now readable in. No "This conversation"
	   section, and its description naming the sessions section instead. Paired
	   with `populated` and `live-half-unmeasured`, which must be untouched.

	   `dir` on both session-free entries for the same reason `/analytics`'s carry
	   it: the story is swept at two widths now, and the derived leaf would move the
	   committed frames to `session-free@1140` otherwise. */
	["panels-info--session-free", 1140, 1040, { dir: "session-free" }],
	["panels-info--populated", 1140, 1040],
	/*
	 * THE TWO FRAMES THAT CARRY THIS CHANGE'S CENTRAL CLAIM (design round 1, D3).
	 *
	 * Every other entry in this family is taken at the TOP of a body that folds at
	 * `min(76vh, 760px)`, and the block this change removes sat at in-body
	 * y 1427..1650 — 750px below the fold in BOTH states. Measured, the
	 * `session-free`/`populated` pair differs inside exactly one band (y 127..139,
	 * the description line) with a stray pixel in four themes, so "no `This
	 * conversation` heading and no empty notice where it stood" rested on the
	 * reader taking the author's word for it. Only a scroll can reach that region —
	 * a taller viewport cannot, it adds margin below a body that is capped — which
	 * is what `scrollToEnd` exists for, in the shape
	 * `panels-analytics--unnamed-sessions` already uses and states the reason for.
	 * Paired, because the claim is about the DIFFERENCE between the two states: the
	 * session-free end shows the block gone and the 32px section rhythm unbroken,
	 * the populated end shows the block present in the same place at the same
	 * rhythm.
	 */
	[
		"panels-info--session-free",
		1140,
		1040,
		{ dir: "session-free-end", scrollToEnd: "[data-panel-body]" },
	],
	[
		"panels-info--populated",
		1140,
		1040,
		{ dir: "populated-end", scrollToEnd: "[data-panel-body]" },
	],
	/* The same state at 720px (design round 1, D4): `/info`'s narrow frame is the
	   session-ful story, so the narrow half of "the removed blocks do not shift the
	   surviving ones" had no frame in the state this change adds. The install card
	   grid's 2+1 reflow and the section rhythm are what this is read for. */
	["panels-info--session-free", 720, 1040, { dir: "session-free-narrow" }],
	/* The live half null and nothing bound: the payload the desktop's own route
	   always sends, with the three unknown spellings it must render. */
	["panels-info--live-half-unmeasured", 1140, 1040],
	["panels-info--behind", 1140, 1040],
	["panels-info--never-checked", 1140, 1040],
	["panels-info--build-skew", 1140, 1040],
	["panels-info--roster-unread", 1140, 1040],
	["panels-info--no-memory", 1140, 1040],
	["panels-info--registry-unavailable", 1140, 1040],
	["panels-info--nothing-read", 1140, 1040],
	["panels-info--remote-host", 1140, 1040],
	["panels-info--mcp-settling", 1140, 1040],
	["panels-info--many-sessions", 1140, 1100],
	["panels-info--dense", 1140, 1100],
	/* The fleet answer's honesty states, which is where this section can lie:
	   the `≥` bound, the `—` refusal, the measured zero with a queue beside it,
	   the earned `none running`, the wedged split, and the registry that could
	   not be scanned at all. */
	["panels-info--fleet-all-reporting", 1140, 1040],
	["panels-info--fleet-one-does-not-report", 1140, 1040],
	["panels-info--fleet-nobody-reports", 1140, 1040],
	["panels-info--fleet-queued-only", 1140, 1040],
	["panels-info--fleet-all-idle", 1140, 1040],
	["panels-info--fleet-wedged", 1140, 1040],
	["panels-info--fleet-unavailable", 1140, 1040],
	/* The section in SITU, with the sessions section above it: the only frame that
	   can answer whether it belongs to this panel. */
	["panels-info--fleet-neighbours", 1140, 1040],
	/* 720px, and the state whose note carries two clauses - the width and the
	   wrap the other frames cannot show. */
	["panels-info--fleet-narrow", 720, 1040],
	/* The one frame whose note WRAPS at the capture width: what D5's non-breaking
	   separator is for, photographed rather than only asserted. */
	["panels-info--fleet-note-wraps", 1140, 1040],
	/* The sixth refusal: a probe that FAILED is an unknown, never a zero - the
	   field-level spelling, and beside it the block-level one. */
	["panels-info--fleet-probes-failed", 1140, 1040],
	["panels-info--fleet-agents-unread", 1140, 1040],
	["panels-info--unavailable", 1140, 760],
	["panels-info--loading", 1140, 460],
	["panels-info--gated", 1140, 400],
	["panels-info--narrow", 720, 1040],

	["panels-context--populated", 1140, 640],
	["panels-context--no-numbers", 1140, 640],
	["panels-context--frontend-unmeasured", 1140, 640],
	["panels-context--estimated", 1140, 640],
	["panels-context--dense", 1140, 700],
	["panels-context--breakdown-unavailable", 1140, 520],
	["panels-context--empty", 1140, 460],
	["panels-context--loading", 1140, 400],
	["panels-context--unavailable", 1140, 400],
	["panels-context--narrow", 720, 640],

	["panels-failovers--populated", 1140, 580],
	["panels-failovers--failover-in-force", 1140, 580],
	["panels-failovers--empty-chain", 1140, 620],
	["panels-failovers--no-chains", 1140, 500],
	["panels-failovers--empty", 1140, 500],
	["panels-failovers--dense", 1140, 700],
	["panels-failovers--loading", 1140, 400],
	["panels-failovers--unavailable", 1140, 400],
	["panels-failovers--narrow", 720, 580],

	/* Settings: the version row, in the five states discovery can put it in.

	   This is the surface the reported bug is ABOUT - the row that said
	   "Unavailable" (or named a different install) while the operator's daemon was
	   serving - and until now the sweep had no settings story at all, so no frame
	   could contradict it. The row's value is a string, so the evidence is the five
	   strings, one per state, and Storybook is the only instrument that can produce
	   them: `detached` needs a daemon to exit, `degraded` needs two probes to fail
	   on a live one, and neither can be asked for on demand without breaking the
	   machine the capture runs on.

	   Captured in the two `localOperator` palettes only, for the reason the
	   reconnect-gap pair above is: the claim is the ink/ground relationship of one
	   row's value, and the palette floors belong to `check-themes`, not to a
	   seventy-frame sweep of five strings.

	   Sized to the section rather than to a window, like the older-history-slot
	   entries above: the section paints ~190px (a title, a description, five info
	   rows and the updates card), and the story's own `min-h-screen` ground fills
	   whatever else the viewport has. A 760-tall frame put 95% of its pixels on one
	   colour - inside `check-evidence`'s ceiling but in the band its two nearest
	   legitimate frames (96.3-97.0%) occupy, and mostly empty page that says nothing
	   about the row. 320 leaves the whole section plus a strip of ground below it. */
	["settings-app-updates-and-info--no-bridge", 980, 320],
	["settings-app-updates-and-info--before-first-probe", 980, 320],
	["settings-app-updates-and-info--attached-to-discovered-daemon", 980, 320],
	["settings-app-updates-and-info--degraded-daemon", 980, 320],
	["settings-app-updates-and-info--detached-daemon", 980, 320],
	/* `replaced`, a live daemon whose record carries no version, and the daemon
	   this app started itself: three states in the shipped union that the first
	   round named as unphotographed, plus the suffix-and-muted-ink reading of
	   `degraded` in the same crop so the two are comparable side by side. */
	["settings-app-updates-and-info--replaced-daemon", 980, 320],
	["settings-app-updates-and-info--attached-without-version", 980, 320],
	["settings-app-updates-and-info--owned-daemon", 980, 320],
	["settings-app-updates-and-info--wedged-daemon", 980, 320],
	/* The value's tooltip, which is where the daemon's own sentence lives. Its own
	   id because `:hover` cannot be a story state: the rig moves a real pointer at
	   `[data-backend-version]` for this frame. `hoverSettleMs` is there because a
	   tooltip opens on the shared `TooltipProvider`'s 400 ms delay rather than with
	   the pointer - without it the frame is the unopened state under a name that
	   claims the tooltip. */
	[
		"settings-app-updates-and-info--value-hover",
		980,
		320,
		{ hover: "[data-backend-version]", hoverSettleMs: 900 },
	],

	/* The same section at a narrow width: the value now carries `version ·
	   address`, `InfoGrid` is `repeat(auto-fit, minmax(160px, 1fr))`, and a narrow
	   window is the only thing that proves the grid reflows rather than clipping,
	   and shows which of the row's strings wraps first. */
	["settings-app-updates-and-info-narrow--attached", 620, 360],
	["settings-app-updates-and-info-narrow--no-version", 620, 360],
	["settings-app-updates-and-info-narrow--degraded", 620, 360],

	/* The connectivity banner, the app-wide surface whose trigger condition this
	   work rewrote and which had NO frame anywhere in the tree: the neighbouring
	   rigs only asserted its absence. Each entry is one state main can publish -
	   and two of them (attached, degraded) are frames OF its absence, which is
	   the claim: a missed probe is not an outage. */
	["common-connectivity-banner--no-bridge", 1024, 300],
	["common-connectivity-banner--attached", 1024, 300],
	["common-connectivity-banner--degraded", 1024, 300],
	["common-connectivity-banner--identity-failed", 1024, 300],
	["common-connectivity-banner--no-spawn", 1024, 300],
	["common-connectivity-banner--unclaimed", 1024, 300],
	["common-connectivity-banner--stopped", 1024, 300],
	["common-connectivity-banner--wedged", 1024, 300],
	["common-connectivity-banner--unattachable", 1024, 300],
	/*
	 * The three states this round ADDED, and each is a finding rather than a state the
	 * tree happened to lack:
	 *  - `both-addresses-held` is the two-holder form, which had no frame anywhere in
	 *    the tree and is the case the class-stated-once sentence exists for (design
	 *    round 1, D2/D6).
	 *  - `serving-on-fallback` is the state the design round measured as INVISIBLE: its
	 *    frame used to be byte-identical to `attached` (design round 1, D1).
	 *  - `returned-to-configured` is the transition back, which nothing rendered at all.
	 */
	["common-connectivity-banner--both-addresses-held", 1024, 300],
	["common-connectivity-banner--serving-on-fallback", 1024, 300],
	["common-connectivity-banner--returned-to-configured", 1024, 300],
	/*
	 * And the fourth state this round adds, for the same reason: `serving-on-fallback`
	 * above is the FALLBACK TAKEN, and this is the same address one launch later, when the
	 * app ADOPTS the daemon that launch left running. No spawn gate runs then, so the
	 * state carried no substitution at all and the app was silently on another address
	 * (agent review round 2, R2-1a).
	 */
	["common-connectivity-banner--attached-elsewhere", 1024, 300],
	/* The machine-offline claim itself, and the one state the internet banner may
	   paint: a negative reading that has held across the grace and been confirmed
	   by a second one. Its companion - the same reading BEFORE the grace, which
	   paints nothing - has no frame on purpose: a still of an absent banner cannot
	   be told from a story that never mounted (the trap `attached` documents), so
	   the rule is pinned by its own cases instead. */
	["common-connectivity-banner--internet-offline-confirmed", 1024, 420],

	/*
	 * The transcript's LINK affordances (`link-targets.stories.tsx`), and the two
	 * pointer states among them are the ones nothing else can photograph.
	 *
	 * The REVEALED toolbar is browser state: a story `play` cannot produce a real
	 * pointer, so these entries pass the rig's own `{ hover }` - CDP
	 * `Input.dispatchMouseEvent` through the input pipeline, the same mechanism the
	 * trigger-hover frames use - and the toolbar is raised by the shipped
	 * `pointerover` handler reacting to it.
	 *
	 * `DetectedTargets` is the resting half and carries the nine admission shapes
	 * in one frame (a `~` path, the operator's own report; a backticked path; a
	 * `file://` URL; a bare https URL that remark-gfm already linked, which must not
	 * be linked twice; a path in a table cell; a directory; a path that is not
	 * there; one long enough to wrap; and the ninth, the operator's own report of
	 * this defect - a slash command in prose and a second one in backticks, neither
	 * a file, beside an extensionless token that is a real directory). There is NO
	 * `main`-side before half for it, and there cannot be: the story file is ADDED
	 * by this branch, so no frame of it exists on `main` at all. What the set does
	 * have is the story's own RESTING state - the same text with no pointer on it
	 * and no highlight in it - and the change it is the "before" of is "the previous
	 * behaviour was no anchor at all", which round 1 (review M5) corrected in this
	 * file and in the design doc.
	 *
	 * `hover-file` is the file case (Copy, Open in canvas, Open in default app, Open
	 * folder), which is the operator's ask in one frame: a canvas-openable file
	 * reaches the app's own viewer from the strip, and the OS's application is the
	 * press BESIDE it rather than the one it replaced. `hover-url` is the URL case,
	 * which is the already-captured-by-markdown case and offers no Open folder;
	 * `hover-directory` is the matrix's one deliberate omission; and `hover-missing`
	 * is the state that replaced a press which silently did nothing, so what it shows
	 * is a SENTENCE rather than a disabled button. `hover-no-viewer` is the other
	 * side of the routing rule - a `.zip` and a `.dmg` keep the single `Open` that
	 * hands them to the OS - and it is its own story because this fixture is what
	 * every frame above photographs.
	 *
	 * The narrow pass is its own entry rather than a second width of the same one:
	 * a long path in a 420px column wraps, and where the toolbar lands for a
	 * wrapped link is exactly what it is for.
	 */
	["chat-canonical-links--detected-targets", 1024, 720],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="file"]',
			hoverSettleMs: 400,
			dir: "hover-file",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="url"]',
			hoverSettleMs: 400,
			dir: "hover-url",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover:
				'[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
			hoverSettleMs: 400,
			dir: "hover-directory",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-target^="/tmp/lo-link-missing/"]',
			hoverSettleMs: 400,
			dir: "hover-missing",
		},
	],
	["chat-canonical-links--detected-targets-narrow", 420, 900],
	/*
	 * The states round 1's design round had to take with its OWN rig, committed here
	 * through this one so they are swept, re-checkable and ASSERTED rather than
	 * described (design D3). Each pairs its frame with the claim that produced it,
	 * because each is a claim a still cannot carry on its own:
	 *
	 *  - `hover-prose` is the pointer on the turn's PROSE, in a paragraph that also
	 *    holds links: nothing is raised at all (the turn's Quote control is raised by
	 *    a highlight and nothing else), and a selector on the paragraph could not
	 *    express that, so the pointer is aimed at a text RUN.
	 *  - `hover-same-turn-second-link` is design D1 itself: two links in ONE turn,
	 *    the second hovered while the strip is already up. `expectAnchored` requires
	 *    the strip to sit 8px from the SECOND link's own box and to name it, which is
	 *    the assertion that fails on the pre-remediation tree (the rect stayed on the
	 *    first link's line while the contents followed the second).
	 *  - `hover-toolbar-button` and `copy-pressed` are the strip's own states: its
	 *    button under the pointer (one colour step, no transform; the button is
	 *    `Open in canvas`, so the tooltip the frame carries is the operator's own
	 *    label) and its `Copy` after a real press (`Copied`). Both need a pointer
	 *    that ARRIVES at a control which does not exist until a link has been
	 *    hovered, which is what the chain is for.
	 *  - `escape-dismisses` is UX U2 in a real browser: a hover-raised strip, focus
	 *    wherever the reader left it, one real Escape - and the strip must be GONE.
	 *  - `selection-link-and-prose` and `selection-two-links` are the two spanning
	 *    highlights, and their gesture is STATEMENT rather than a drag: both have an
	 *    endpoint inside a link, and a headless Chromium drag whose endpoint is inside
	 *    an anchor produces no highlight at all (measured in round 1, UX U4 - and
	 *    still true on this branch with `draggable={false}`). Their stories build a
	 *    real `Selection` through the DOM's own API, which is the same instrument the
	 *    committed `selection-in-link` frames use, and the claim here is about the
	 *    RESULT: the turn's control is the only one raised, and no link toolbar
	 *    mounts. The drag-versus-script limit is stated in the set's README.
	 *  - `hover-narrow` lands the strip for a WRAPPED link in the narrow column.
	 */
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hoverText: "is gone, and",
			hoverSettleMs: 500,
			dir: "hover-prose",
		},
	],
	/*
	 * THE AFTER HALF'S CENTRAL CLAIM, as an assertion rather than a picture
	 * (design D2): a slash command raises NO strip. `hoverText` is the instrument
	 * because the token is prose - no selector can name a text node - and
	 * `expectGone` is what makes the frame falsifiable: a still of an absent
	 * toolbar is otherwise indistinguishable from one of the resting state.
	 *
	 * SELF-ASSERTING ACROSS THE TWO HEADS, which is why it is not filed as a resting
	 * frame under a hover name: on the BEFORE head (`3b625b4a2`, the story-fixture-
	 * only commit whose frames are the `chat-canonical-links-before` set) EVERY
	 * `/new` run in this paragraph is inside an anchor, so the aim throws with
	 * `no text run matching "/new" outside a link or a button` - measured by design
	 * round 1 on that head - and this entry cannot produce a frame there at all.
	 */
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hoverText: "/new",
			hoverSettleMs: 500,
			expectGone: "[data-lo-link-toolbar]",
			dir: "hover-command-prose",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hoverChain: [
				'[data-record-id="a1"] a[data-lo-target^="/tmp/lo-link-missing/"]',
				'[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
			],
			hoverChainSettleMs: 500,
			dir: "hover-same-turn-second-link",
			expectAnchored: {
				on: '[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
			},
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hoverChain: [
				'[data-record-id="a1"] a[data-lo-kind="file"]',
				'[data-lo-link-toolbar] button[aria-label="Open in canvas"]',
			],
			hoverChainSettleMs: 900,
			dir: "hover-toolbar-button",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hoverChain: [
				'[data-record-id="a1"] a[data-lo-kind="file"]',
				'[data-lo-link-toolbar] button[aria-label="Copy path"]',
			],
			hoverChainSettleMs: 500,
			press: '[data-lo-link-toolbar] button[aria-label="Copy path"]',
			pressSettleMs: 400,
			dir: "copy-pressed",
			expectAttribute: {
				selector: '[data-lo-link-toolbar] button[aria-label="Copied"]',
				name: "aria-label",
				equals: "Copied",
			},
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="file"]',
			hoverSettleMs: 500,
			keys: [{ key: "Escape", settleMs: 300 }],
			dir: "escape-dismisses",
			expectGone: "[data-lo-link-toolbar]",
		},
	],
	[
		"chat-canonical-links--selection-spanning",
		1024,
		720,
		{
			dir: "selection-link-and-prose",
			expectPresent: "[data-lo-quote-toolkit]",
			expectGone: "[data-lo-link-toolbar]",
		},
	],
	[
		"chat-canonical-links--selection-across-links",
		1024,
		720,
		{
			dir: "selection-two-links",
			expectPresent: "[data-lo-quote-toolkit]",
			expectGone: "[data-lo-link-toolbar]",
		},
	],
	[
		"chat-canonical-links--detected-targets-narrow",
		420,
		900,
		{
			hover: '[data-record-id="a1"] a[data-lo-target$="with-annotations.xlsx"]',
			hoverSettleMs: 500,
			dir: "hover-narrow",
		},
	],
	/*
	 * The UNCHANGED half of the routing rule, and a story of its own so that adding
	 * it moved no link in the fixture above: `bundle.zip` and `local-operator-0.28.4.dmg`
	 * are local existing files with no viewer, so their toolbar keeps the single
	 * `Open` that hands them to the OS, and the `.xlsx` one paragraph down shows the
	 * five-action strip beside them. Read as a pair, the two frames are the claim:
	 * the new default is about files this app can SHOW, not about every path an
	 * agent writes.
	 */
	["chat-canonical-links--no-viewer-targets", 1024, 360],
	[
		"chat-canonical-links--no-viewer-targets",
		1024,
		360,
		{
			hover: '[data-record-id="a1"] a[data-lo-target$="bundle.zip"]',
			hoverSettleMs: 500,
			dir: "hover-no-viewer",
		},
	],
	/*
	 * THE PATH A MOUSE ACTUALLY MAKES (round 2, design D1 - the BLOCKER).
	 *
	 * Every entry above moves the pointer by TELEPORT: one `mouseMoved` at an
	 * element's centre. A deliberate move delivers a stream of positions, and the
	 * intermediate ones cross the 8px clearance between the link's own box and the
	 * toolbar's - which belongs to the row's WRAPPER, so the old `pointerover`
	 * handler cleared the subject there and the strip unmounted before the pointer
	 * could reach a button. The committed `hover-toolbar-button` and `copy-pressed`
	 * frames were therefore showing a state under a gesture the reader could not
	 * make. These four entries are that gesture, and each one is an ASSERTION rather
	 * than a scene: `hoverPath`'s `expectKept` fails on a tree where the corridor is
	 * missing.
	 *
	 *  - `hover-gap-crossing`: the pointer crosses from the anchor ONTO its first
	 *    button in two samples 16ms apart and BACK onto the anchor - both steps a
	 *    mouse makes, and the one that was lost at step 1 on the pre-remediation
	 *    tree (design D1's own measurement).
	 *  - `hover-gap-long`: the same arrival in four samples, which is the spacing a
	 *    slower hand produces and the case that was lost at step 2.
	 *  - `hover-gap-fine`: a sample every PIXEL at 8ms, from a link placed BELOW its
	 *    toolbar (the mid-paragraph directory link), so both placements are covered:
	 *    this is the path that was lost on the first pixel off the anchor's own box.
	 *  - `hover-gap-leave`: the same arrival, and then the pointer moving on out to
	 *    the prose beside the link - where the strip must go. That is the other half
	 *    of the claim, and without it "keep the subject" could be satisfied by never
	 *    dismissing at all.
	 */
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="file"]',
			hoverSettleMs: 400,
			hoverPath: {
				from: '[data-record-id="a1"] a[data-lo-kind="file"]',
				stepSettleMs: 16,
				legs: [
					{
						to: '[data-lo-link-toolbar] button[aria-label="Copy path"]',
						samples: 2,
						expectKept: {
							on: '[data-record-id="a1"] a[data-lo-kind="file"]',
						},
					},
					{
						to: '[data-record-id="a1"] a[data-lo-kind="file"]',
						samples: 2,
						expectKept: {
							on: '[data-record-id="a1"] a[data-lo-kind="file"]',
						},
					},
				],
			},
			hoverChainSettleMs: 500,
			dir: "hover-gap-crossing",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="file"]',
			hoverSettleMs: 400,
			hoverPath: {
				from: '[data-record-id="a1"] a[data-lo-kind="file"]',
				stepSettleMs: 16,
				legs: [
					{
						to: '[data-lo-link-toolbar] button[aria-label="Open in canvas"]',
						samples: 4,
						expectKept: {
							on: '[data-record-id="a1"] a[data-lo-kind="file"]',
						},
					},
				],
			},
			hoverChainSettleMs: 500,
			dir: "hover-gap-long",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover:
				'[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
			hoverSettleMs: 400,
			hoverPath: {
				from: '[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
				stepSettleMs: 8,
				legs: [
					{
						to: '[data-lo-link-toolbar] button[aria-label="Open"]',
						stepPx: 1,
						expectKept: {
							on: '[data-record-id="a1"] a[data-lo-target$="opoint-renewal-2026-09-17"]',
						},
					},
				],
			},
			hoverChainSettleMs: 500,
			dir: "hover-gap-fine",
		},
	],
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-kind="file"]',
			hoverSettleMs: 400,
			hoverPath: {
				from: '[data-record-id="a1"] a[data-lo-kind="file"]',
				stepSettleMs: 16,
				legs: [
					{
						to: '[data-lo-link-toolbar] button[aria-label="Copy path"]',
						samples: 3,
						expectKept: {
							on: '[data-record-id="a1"] a[data-lo-kind="file"]',
						},
					},
					{
						text: "is gone, and",
						samples: 3,
						expectKept: false,
					},
				],
			},
			hoverChainSettleMs: 500,
			dir: "hover-gap-leave",
		},
	],
	/*
	 * A TABLE-CELL anchor (round 2, design D4): the same-line and wrapped cases are
	 * above, and neither shows what the placement does inside a bounded container.
	 * Measured at this head: the cell link's box is `[255,544,612,561]`, the table
	 * ends at 573, and the strip (`[255,569,353,601]`) therefore hangs 28px out of
	 * the table over the paragraph below. § 5 records that cost beside the rule;
	 * this frame is the picture it is recorded from.
	 */
	[
		"chat-canonical-links--detected-targets",
		1024,
		720,
		{
			hover: '[data-record-id="a1"] a[data-lo-target$="summary.pdf"]',
			hoverSettleMs: 500,
			dir: "hover-cell",
		},
	],
	/*
	 * THE SCRIPTED-HIGHLIGHT STATES, and the gesture behind each one is stated rather
	 * than implied - because it is NOT a gesture a reader can make (round 2, UX U4).
	 *
	 * Round 1 believed `draggable={false}` had made "a highlight wholly inside a
	 * link" reachable with a mouse. It did not: measured in a windowed build with
	 * focus emulated, and re-measured on the story surface at this head, a drag, a
	 * double-click, a triple-click and a click+Shift+click that begin and end inside
	 * one anchor all leave `getSelection()` empty and fire no `selectstart` - while
	 * the same instrument selects in the prose beside it, and selects THROUGH the
	 * link from the prose. What `draggable={false}` removes is the browser's own
	 * LINK DRAG; it does not make the link's own text selectable, and no page-side
	 * code can.
	 *
	 * So these frames are built by the story through the DOM's `Selection` API
	 * (`highlightLink`), which is a legitimate instrument for photographing a state
	 * the COMPONENT must handle - the toolbar's `Quote`-leading layout, and what a
	 * press on it stages - but not evidence that a reader can produce that state.
	 * The set's README says so in the same words, and the design doc's § 5 states
	 * the consequence: `Quote` is offered on the HOVER state too, so the affordance
	 * does not depend on a selection the browser will not make.
	 */
	["chat-canonical-links--selection-in-link", 1024, 720],
	/* The press that follows, with the composer in frame: what the toolbar stages is
	   the link's own text, on the same `conversationId` the chip reads. Also a
	   scripted `Selection`, and also not reachable with a pointer. */
	["chat-canonical-links--selection-in-link-staged", 1024, 820],
	["chat-slash-highlight--command-alone", 900, 240],
	["chat-slash-highlight--start-name-instruction", 900, 240],
	["chat-slash-highlight--seeded-name-instruction", 900, 330],
	["chat-slash-highlight--name-instruction-multiline", 900, 330],
	["chat-slash-highlight--unknown-word", 900, 240],
	["chat-slash-highlight--unknown-word-picking", 900, 390],
	["chat-slash-highlight--prose-leading-command-word", 900, 240],
	["chat-slash-highlight--mid-sentence-token", 900, 240],
	["chat-slash-highlight--disabled-and-placeholder", 900, 460],
	["chat-slash-highlight--clipped-boundary", 900, 240],
	["chat-slash-highlight--geometry", 1000, 2600],
	["chat-slash-highlight--scrolled-parity", 1000, 1000],
	/*
	 * THE MESH TAB (`features.peers`), at the app's own size and at the narrow one.
	 *
	 * WHY THESE EIGHT STATES AND NOT A HAPPY PATH: the tab's whole job is to answer a
	 * question about a mesh the reader cannot see, and the states it is met with are
	 * mostly small ones - one device, no network at all, a peer that stopped
	 * answering, a relay that is down. A set that photographed only a healthy
	 * five-node mesh would leave the two states a first-run user actually meets
	 * (VirginDevice, SingleDevice) unreviewed, and the misconfigured one - which is
	 * what the tab exists to make obvious - unphotographed.
	 *
	 * THE NARROW ROWS ARE THE RESPONSIVE CLAIM, and they are a SEPARATE DIRECTORY for
	 * the reason the row is separate: `--dir` writes `two-devices-narrow/`, so a
	 * reader can tell the 1024x768 frame from the 1380x900 one instead of comparing
	 * two files whose names differ only by theme. 1024x768 is the width the app's own
	 * sidebar clamps for; the app's OWN FLOOR is 800x600 (`WINDOW_MIN_WIDTH` /
	 * `WINDOW_MIN_HEIGHT` in `src/main/window-mode.ts`), which the design round captured
	 * six states at - all hold, and the README names that floor rather than this row.
	 *
	 * The list presentation gets its own frame because it is the OTHER way in: a
	 * canvas cannot sort or search, and a one-device mesh has no edges to draw, so the
	 * tab ships both and each needs a still.
	 */
	["mesh-tab--single-device", 1380, 900],
	["mesh-tab--two-devices", 1380, 900],
	["mesh-tab--overlapping-networks", 1380, 900],
	/*
	 * THE REACH MODEL'S OWN FRAME (feat/mesh-canvas-redesign): five reach states and one
	 * working device on one canvas, including the three the shipped set could not produce -
	 * a budget-exhausted peer, a busy conversation, and a drawn device no read named. The
	 * story carries the relay's own sentences rather than invented ones.
	 */
	["mesh-tab--reach-states", 1380, 900],
	/*
	 * THE LIST'S OWN REACH FRAME (agent review round 1, M1/D1/U1/U2): the same fixture behind
	 * one press on `List`. The list-ink fix has two faces - a not-attempted device must read
	 * `not asked` with NO hue, and a suspect one must carry its reach word plus the shield
	 * and badge - and neither face existed on the list in any committed frame before this
	 * row, because `list-view`'s members can produce neither.
	 */
	["mesh-tab--reach-states-list", 1380, 900],
	/*
	 * THE THREE TRANSPORT FAILURES, SEPARATELY (mesh link resilience). The shipped set
	 * proved only the generic "unreachable" face; these frames are the ones the incident
	 * lacked — a peer whose relay is not listening (TCP refused), an address that timed
	 * out, and a peer that answered and then closed the handshake. Same 1380x900 frame as
	 * the rest of the tab so a reader compares the words, not the crop.
	 */
	["mesh-tab--relay-down", 1380, 900],
	/*
	 * The LIST half of the same evidence: the per-address rows are rendered by a
	 * different component (`mesh-list.tsx`), so the canvas/panel frame cannot prove
	 * them. The play presses the real List toggle.
	 */
	["mesh-tab--relay-down-list", 1380, 900],
	["mesh-tab--address-unreachable", 1380, 900],
	["mesh-tab--handshake-refused", 1380, 900],
	/*
	 * THE SCOPE LAYER'S DRAWN TIERS, on addresses that make the collision real: two peers on
	 * WireGuard's default subnet (dashed, `same prefix`), one on this device's own (solid,
	 * `shared with this device`), and two that group with nothing.
	 *
	 * AND AT BOTH WIDTHS (agent review round 1, D2/U3): the band the layout reserves is the
	 * fix for two measured causes - a label behind the node above at 1380x900, and the
	 * topmost label behind the CANVAS'S own top edge at 1024x768 - so the narrow pass is the
	 * second cause's proof, the same way `two-devices-narrow` is the responsive claim's.
	 */
	["mesh-tab--scopes", 1380, 900],
	["mesh-tab--scopes", 1024, 768, { dir: "scopes-narrow" }],
	/*
	 * THE DECLARED TIER, WHICH NO INSTALL CAN RENDER (design review round 1, D6): the
	 * story sets the membership field the client half reads (`scope`), so the shipped
	 * styling is verifiable; the README states, in the same words, that no backend sends
	 * the field yet.
	 */
	["mesh-tab--scopes-declared", 1380, 900],
	/*
	 * THE SHARED OPENER (agent review round 2, M4): a peer publishing a LAN address and a
	 * tunnel address is topmost in TWO groups at once - the collision the reviewer's
	 * repro measured as two labels on one anchor, with no frame to show it. The state is
	 * the M4 case itself (two levels), at both widths because the narrow pass is where
	 * the fit's floor binds; `scopes-nested` is the ruling's "n = 3 if cheap" - three
	 * INFERRED levels on the same row (a declared tier can never nest: an authored scope
	 * excludes the device from the prefix arithmetic, which is why that draft was
	 * replaced) - so the staircase's full pitch is on disk too.
	 */
	["mesh-tab--scopes-shared-top", 1380, 900],
	[
		"mesh-tab--scopes-shared-top",
		1024,
		768,
		{ dir: "scopes-shared-top-narrow" },
	],
	["mesh-tab--scopes-nested", 1380, 900],
	["mesh-tab--scopes-nested", 1024, 768, { dir: "scopes-nested-narrow" }],
	["mesh-tab--misconfigured", 1380, 900],
	["mesh-tab--virgin-device", 1380, 900],
	["mesh-tab--reads-failed", 1380, 900],
	["mesh-tab--loading", 1380, 900],
	["mesh-tab--list-view", 1380, 900],
	["mesh-tab--two-devices", 1024, 768, { dir: "two-devices-narrow" }],
	/*
	 * THE LONG LIST, AT THE OPERATOR'S SCALE (operator report, 2026-10-04).
	 *
	 * The report's state: the device panel open on a device holding a catalogue
	 * page of conversations, the rows painting through the panel's own Network
	 * addresses and Status sections, the node chips reading as tail fragments
	 * (`…BE-OK`, `…2E pull`), and one row's `⋯` menu open over the list. The three
	 * states below are the fix's AFTER half - the same states on `origin/main`'s
	 * two component files are the declared supplementary set `mesh-tab-before/`,
	 * so a reviewer holds the pair, not a single still. `many-conversations-menu`
	 * is the composition the report was read from; the overlap it shows is the
	 * same with the menu closed, which is why the menu is not the layer at fault.
	 */
	["mesh-tab--many-conversations", 1380, 900],
	["mesh-tab--many-conversations-menu", 1380, 900],
	["mesh-tab--many-conversations-peer", 1380, 900],
	/*
	 * THE STATE THE STACKING CLAIM LIVES IN (design round 1, D3). At the operator's
	 * scale the device-level sections sit ~6,755 px down the panel, so every
	 * top-of-list frame shows rows and nothing else - "Network addresses, Status and
	 * Show in list stack below the catalogue" was the one claim in this pass that
	 * rested on prose. `scrollToEnd` parks the aside at its maximum scroll, where
	 * those sections ARE the viewport; same story and fixtures as
	 * `many-conversations`, the difference being a scroll position, which is browser
	 * state a story cannot set - the reason the option exists. The rig fails the
	 * capture when the selector matches nothing or nothing scrolls, so this row
	 * cannot silently photograph the top twice.
	 */
	[
		"mesh-tab--many-conversations",
		1380,
		900,
		{ dir: "many-conversations-bottom", scrollToEnd: "[data-mesh-panel]" },
	],
	/*
	 * THE NOTICE-BAND FAMILY'S OWN SURFACES (fix/banner-warn-error-consistency-7e4c).
	 *
	 * The twelve-theme sweep is what makes a frame comparable with the rest of the
	 * set, and the change these belong to moves the band grammar, the severity
	 * glyphs and the co-render rule on BOTH surfaces at once - so the states a
	 * reader would check are registered rather than left to a two-palette still:
	 * the refused band at the width where its sentence wraps; the warning pill;
	 * the four composed stacks that show one incident as ONE band where it used to
	 * be two (and the blessed two-band pair, so that ruling stays visible); and
	 * the compatibility banner's own states, which had no story before this change
	 * and therefore no frame at any theme.
	 *
	 * The viewports are tight for the uniformity ceiling's sake - a short band on a
	 * tall page is one colour covering most of the frame, which `check-evidence`
	 * rejects (`docs/evidence/chat-status-bands/README.md` carries the reasoning
	 * and the pair of stills).
	 */
	["chat-chat-status-strip--narrow", 640, 340],
	["chat-chat-status-strip--dismissed-warning", 860, 260],
	["chat-chat-status-strip--composed-refused", 860, 320],
	["chat-chat-status-strip--composed-successor", 860, 320],
	["chat-chat-status-strip--composed-degraded-successor", 860, 320],
	["chat-chat-status-strip--composed-server-gone", 860, 320],
	["chat-backend-compatibility-banner--successor", 860, 240],
	["chat-backend-compatibility-banner--governed-elsewhere", 860, 240],
	["chat-backend-compatibility-banner--pre-handshake", 860, 240],
	["chat-backend-compatibility-banner--credential-refused", 860, 240],
	["chat-backend-compatibility-banner--unpaired", 860, 240],
	["chat-backend-compatibility-banner--unanswered-probe", 860, 240],
	["chat-backend-compatibility-banner--update-failed", 860, 240],
	["chat-backend-compatibility-banner--double-control", 860, 240],
	/*
	 * SLICE 2'S FRAMES, and the two that matter most are the TRANSIENT ones. A drag
	 * photographed at its endpoints proves nothing about the state the user actually
	 * meets: the ghost, the drop indicator and the target's own edge exist only while
	 * the pointer is in the air, and a first frame that differs from the settled one
	 * is a reflow the user reads as motion.
	 */
	["mesh-tab--device-panel", 1380, 900],
	/*
	 * THE CAP ITSELF, in a frame (design review round 2, D8): four conversations on one peer,
	 * named in series so the chip's own truncation is what the frame is about. Nothing in the
	 * story set put three or more rows on one device before this row existed, which is why
	 * round 1's cap shipped having been judged only from the two-row case.
	 */
	["mesh-tab--cap-at-four", 1380, 900],
	/*
	 * THE TWO TRANSIENT FRAMES CARRY A CLAIM, AND THE CLAIM IS CHECKED AT THE SHUTTER.
	 * `expectSentence` is what this rig already has for a state that exists only inside a
	 * gesture: it waits up to 2 s for the sentence in the DOM immediately before the
	 * frame, and throws if it is not there — which is the difference between a frame that
	 * SHOWS the transient and a frame that merely follows one. Without it the shutter can
	 * land after the gesture state has gone (measured on this branch: an unguarded run at
	 * `settleMs` 120 and again at 0 produced the SETTLED canvas, because `play` resolves
	 * on the indicator's first appearance and the state is not held past it), and a
	 * settled still under a transient's name is the failure this row's comment exists to
	 * prevent.
	 */
	[
		"mesh-tab--drag-to-device",
		1380,
		900,
		{
			drag: {
				from: `[data-mesh-session="0123456789ab"]`,
				to: `[data-mesh-device="d_${"b".repeat(32)}"]`,
			},
			expectSentence: 'Move to "cloud-node-1" d_bbbbbbbb…',
		},
	],
	[
		"mesh-tab--drag-refused-over-network",
		1380,
		900,
		{
			drag: {
				from: `[data-mesh-session="0123456789ab"]`,
				to: `[data-mesh-network="n_${"1".repeat(24)}"]`,
			},
			expectSentence: "Drop will be refused",
		},
	],
	/*
	 * THE THREE DIALOG/REFUSAL ROWS CARRY CLAIMS TOO, for the reason the two drag rows do
	 * (design review round 1, D3): these states are reached BY `play`, so without a claim
	 * the shutter can land one click short - and it did. `invite-receipt` photographed the
	 * PRE-MINT dialog in both palettes ("Admission is two-sided", `Cancel` + `Mint the
	 * token`) while the receipt branch renders different content and a `Close` footer, and
	 * `move-refused-busy` photographed the confirm dialog with no refusal anywhere. Both
	 * claims below are the sentences the story's own `play` waits for, which is what makes
	 * the frame's name true rather than aspirational.
	 */
	["mesh-tab--move-confirm", 1380, 900],
	[
		"mesh-tab--move-refused-busy",
		1380,
		900,
		{ expectSentence: "Wait for the turn to finish" },
	],
	[
		"mesh-tab--refusal-notice",
		1380,
		900,
		{ expectSentence: "relay not running" },
	],
	["mesh-tab--move-copy-with-undo", 1380, 900],
	/*
	 * THE REMEDY, EXECUTED, AND ITS CLAIM IS THE OUTCOME (agent review round 2, F2).
	 * This row is the only one that presses `Wait for the turn to finish`: the story's play
	 * re-issues the refused move and asserts the request carried `waitS: 300`, and the
	 * sentence below is the receipt that replaces the notice when that request lands. The
	 * claim is what ties the FRAME to the assertion - a still of the refusal under a name
	 * that says "waited" would be the same class of defect as the two rows above, and the
	 * round-2 review measured that nobody had pressed the button at all.
	 */
	/*
	 * AND THIS FRAME NOW PROVES MORE THAN IT DID (design review round 3, D13; round 4, D18). The play
	 * drives the whole path - it presses the remedy, asserts the re-issue carried `waitS: 300`, waits
	 * for the re-read, and asserts the canvas agrees with the receipt (the panel reads
	 * `Conversations (1)` and this device draws exactly one conversation) - and the story's fixture
	 * ANSWERS that world (`afterTransfer`), so the picture beside the notice is the moved one: the
	 * peer holds `Sweep 001`, this device holds `Resume the roadmap`, and the panel's count is 1.
	 *
	 * ROUND 3 NARROWED THIS ROW'S CLAIM BECAUSE THE FRAME SHOWED THE PRE-MOVE WORLD, and round 4 found
	 * why the narrowing was unnecessary: the hook was wired into `MoveCopyWithUndo` rather than into
	 * this story, so the re-read never changed anything. The claim is the receipt AND the world under
	 * it; the `expectSentence` still guards the shutter.
	 */
	["mesh-tab--move-busy-waited", 1380, 900, { expectSentence: "holds it now" }],
	/*
	 * AND A NOTE FOR A LATER READER (design review round 1, D7): this row shows a 2 px
	 * accent outline outside the dialog frame and `move-confirm` shows none, which is the
	 * HEADLESS MODE's focus behaviour - the repo's own AGENTS.md lists focus-dependent
	 * rendering among the things a `headless` capture differs on - rather than a design
	 * difference between two instances of one component.
	 */
	["mesh-tab--invite-receipt", 1380, 900, { expectSentence: "Invited" }],
	// The narrow case, with the panel open: the column and the canvas have to fit
	// together at the width the app's own sidebar clamps for.
	["mesh-tab--device-panel", 1024, 768, { dir: "device-panel-narrow" }],
	/*
	 * AND THE PANEL'S `never` (design review round 1, D6): a null `Last status frame` on
	 * the single-device fixture, which every other panel story's stamp kept out of the
	 * committed set. The play presses the node's own button and waits for the words.
	 */
	["mesh-tab--single-device-panel", 1380, 900],
	/*
	 * THE APPROVALS PANEL'S OWN STATES (operator round, 2026-10-03; design/UX
	 * round 1's remediation, 2026-10-04). One row per state the set photographs:
	 * one waiting prompt; none waiting (the records toggle alone, collapsed); the
	 * section expanded; the everyday composition of prompt AND records in one
	 * card (`approvals-mixed`, also at the narrow width); the `Details`
	 * disclosure open (the consequence list, without which requirement 3 had no
	 * rendered evidence - design round 1, D1); a stopped runner, whose section
	 * opens itself; the stopped record whose refusal outlives the section it was
	 * about (`approvals-stopped-refused` - the closed-section arm of
	 * `refusalAttached`, D1's second half); the decision write, whose `play`
	 * approves and opens the section the record landed in; the refusal; the
	 * approvals READ failure and its `Ask again` (UX round 1, U4); and the
	 * `local_authority` kind, whose machine-block head no earlier frame carried
	 * (U4). The `play` stories end on the state their name claims rather than
	 * one frame short of it - the approve leaves the live panel and the record
	 * opens in Records - which is what keeps a still honest about the split.
	 *
	 * THE PLAYED ROWS HOLD THE SHUTTER ON THE STORY'S OWN LATCH PLUS A CLAIM.
	 * The first capture of this set is the measurement that says why (agent
	 * review round 1's remediation): with the rows plain, the run filed
	 * `approval-refused` mid-flight - controls disabled, "Waiting for the
	 * signing prompt…" on the screen, the refusal sentence absent - the
	 * one-click-short class the dialog rows above already carry claims for.
	 * Each played story now holds `data-capture-pending` until its end state is
	 * in the DOM (`holdShutter` - design round 1, D9, adopted here), and the
	 * claims below name the same sentence, so a frame the shutter accepts is
	 * one the story's assertions accepted; the resting rows stay claim-less
	 * because no play stands between them and what they photograph. The
	 * stopped-refused row additionally pins the frame's compound predicate with
	 * `expectPresent`/`expectGone`: the refusal on screen AND the closed
	 * section's list gone - exactly what the `refusalAttached` fallback exists
	 * to render.
	 */
	["mesh-tab--approvals-waiting", 1380, 900],
	["mesh-tab--approvals-records", 1380, 900],
	[
		"mesh-tab--approvals-records-open",
		1380,
		900,
		{ expectSentence: "Onboard studio-mini" },
	],
	["mesh-tab--approvals-mixed", 1380, 900],
	["mesh-tab--approvals-mixed", 1024, 768, { dir: "approvals-mixed-narrow" }],
	[
		"mesh-tab--approvals-details-open",
		1380,
		900,
		{ expectSentence: "this machine may connect to it over ssh" },
	],
	["mesh-tab--approvals-stopped", 1380, 900],
	[
		"mesh-tab--approvals-stopped-open",
		1380,
		900,
		{ expectSentence: "Abandon" },
	],
	[
		"mesh-tab--approvals-stopped-refused",
		1380,
		900,
		{
			expectSentence: "already connected",
			expectPresent: '[data-tour-tag="mesh-approval-refusal"]',
			expectGone: '[data-tour-tag="mesh-approvals-records"]',
		},
	],
	[
		"mesh-tab--approvals-decision-writes",
		1380,
		900,
		{ expectSentence: "Approved" },
	],
	[
		"mesh-tab--approval-refused",
		1380,
		900,
		{ expectSentence: "no operator key to sign with" },
	],
	[
		"mesh-tab--approvals-read-failure",
		1380,
		900,
		{ expectSentence: "could not be read" },
	],
	[
		"mesh-tab--approvals-machine-authority",
		1380,
		900,
		{ expectSentence: "Set up operator authority on this machine" },
	],
	/*
	 * THE IN-THREAD SEARCH SET, one row per state. The panel is a fixed 26rem
	 * wide and the frame is the transcript's own ground at the pane's shipped
	 * width, so 900x560 holds every state without a crop: the rank list is
	 * eight rows at most and the tallest state is the list plus its status
	 * line. No entry carries a selector or a play: every state is a resting
	 * prop, which is what `thread-search-overlay.stories.tsx` renders.
	 */
	["chat-in-thread-search--rest", 900, 560],
	["chat-in-thread-search--searching", 900, 560],
	["chat-in-thread-search--results", 900, 560],
	["chat-in-thread-search--empty", 900, 560],
	["chat-in-thread-search--building", 900, 560],
	["chat-in-thread-search--building-partial", 900, 560],
	["chat-in-thread-search--unsupported", 900, 560],
	["chat-in-thread-search--error-state", 900, 560],
	/*
	 * THE ACTION ROW UNDER THE TURN-CLOSING ANSWER (issue #695, design memo (h)).
	 *
	 * `rest` is the discoverability claim itself: the row is present with NO
	 * pointer in the frame, which is the whole difference from the toolbar this
	 * supersedes. The interaction states are entries rather than stories because
	 * every one of them is BROWSER state the rig has to produce with real input -
	 * `hover` moves a real pointer, `tabTo` presses real Tabs until the button
	 * holds focus, `press` is a real press through the input pipeline - and a
	 * story that faked any of them in a class would photograph the story.
	 *
	 * `hover-answer-no-corner-control` is the pointer parked ON THE ANSWER (the
	 * region the superseded pattern raised a corner toolbar from) with both
	 * selectors asserted: the row must be present and no link toolbar may be
	 * raised. It is the honest half of the before/after comparison - this set
	 * carries no frame of the dead component, per the memo's ruling: what the
	 * frame shows is that the live surface raises nothing there.
	 *
	 * `copied` asserts the label the press produced (`expectAttribute`) rather
	 * than trusting the tick to be legible in six themes, and it is the one entry
	 * whose subject is a TIMER: the button's own reset is 2000 ms and the rig
	 * presses ~400 ms before the shutter, so the frame is the pressed state and
	 * not a race the timing decides.
	 *
	 * Six themes, by the memo's logic rather than by taste: the two brand
	 * extremes, the two smallest ground steps in the fleet (where an on-canvas
	 * icon row is hardest to find), the lowest canvas (`obsidian`, L* 12) and the
	 * widest step (`radient`, which must NOT move). A `--themes=` narrowed run.
	 *
	 * THE NINE RESTING STATES ARE CAPTURED IN THE HOVER-LESS ARM - `touch: true`,
	 * which is `Emulation.setTouchEmulationEnabled` in the loop (its comment has
	 * the measurement that chose it) - and the four interaction states after them
	 * are NOT. WHY THE ARM MATTERS HERE: the row's reveal is `opacity-0 …
	 * group-hover:opacity-100 … [@media(hover:none)]:opacity-100`, so in a renderer
	 * that can hover the row is absent from every pointer-less frame, and a resting
	 * state exists to show the row on that line - which is the whole of what these
	 * nine are for. The four interaction states keep a hover-capable renderer
	 * because their subject is the pointer or the keyboard, and both need one to
	 * mean anything (Tailwind's `hover:` variant is itself gated on `hover: hover`).
	 * Design round 2 on #1002 asked for exactly this - the resting entries
	 * re-captured under ONE DECLARED arm - after a refresh left the row out of all
	 * nine; the set README says which states ship under which arm, and WHY the older
	 * generation could not simply be reproduced (its frames predate the reveal
	 * itself: it landed in `3d03a2f3e63`, after those frames were taken).
	 *
	 * AND THE ARM NOW ASSERTS ITSELF, per shot rather than per pass: each of the
	 * nine carries `expectPresent: '[data-lo-answer-actions]'`, so a shutter that
	 * finds no row on that line FAILS the run instead of filing a resting frame
	 * that cannot show what it is for. The transcript-line pass's round-5 re-shoot
	 * shipped exactly that failure class - seven of the nine still carried frames
	 * from the generation before the arm was set, which is how a set can pass a
	 * palette check and a byte-compare while contradicting its own claim (design
	 * round 5, D5) - so the claim is now mechanical rather than re-read from the
	 * frames.
	 */
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		/* The discoverability claim itself: the row ON SCREEN with no pointer. */
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		{
			hover: '[data-record-id="a1"]',
			hoverSettleMs: 300,
			// The action row is what hover must NOT change, and nothing may be raised
			// over the answer: the link toolbar only exists for a link, and this
			// fixture has none - so the assertion is that the surface is unchanged.
			expectPresent: "[data-lo-answer-actions]",
			expectGone: "[data-lo-link-toolbar]",
			dir: "hover-answer-no-corner-control",
		},
	],
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		{
			hover: '[data-lo-answer-actions] button[aria-label="Copy"]',
			hoverSettleMs: 400,
			dir: "hover-copy",
		},
	],
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		{
			tabTo: '[data-lo-answer-actions] button[aria-label="Copy"]',
			dir: "focus-copy",
		},
	],
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		{
			press: '[data-lo-answer-actions] button[aria-label="Copy"]',
			pressSettleMs: 400,
			expectAttribute: {
				selector: "[data-lo-answer-actions] button",
				name: "aria-label",
				equals: "Copied",
			},
			dir: "copied",
		},
	],
	[
		"chat-canonical-message-actions--short-answer",
		1024,
		320,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--refused",
		1024,
		380,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--truncated",
		1024,
		400,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--streaming",
		1024,
		620,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--multi-answer",
		1024,
		640,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--bar-suppressed",
		1024,
		640,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	/*
	 * THE OPERATOR'S FOOT-LINE STATE (2026-10-01 report: "now that the action
	 * buttons only show up on hover, the Worked for and action count looks a bit
	 * weird - rearrange so those are on the leftmost extent and the action
	 * buttons are to the right"). A turn that compacted mid-run partitions into
	 * two segments, keeps its closing line, and paints the caption and the
	 * action row TOGETHER there - the composition the report is about.
	 * `compacted-run-hover` parks a real pointer on the answer, which is the
	 * reveal state the no-shift claim is judged in; the before half (the caption
	 * reading indented after the at-rest-invisible buttons) is
	 * `docs/evidence/chat-canonical-message-actions-foot-before/`.
	 */
	["chat-canonical-message-actions--compacted-run", 1024, 640],
	[
		"chat-canonical-message-actions--compacted-run",
		1024,
		640,
		{
			hover: '[data-record-id="a1"]',
			hoverSettleMs: 300,
			dir: "compacted-run-hover",
		},
	],
	/*
	 * THE TWO STATES THE ARRANGEMENT COULD REACH THAT NO FRAME SHOWED (design
	 * round 1, D2).
	 *
	 * The USER TURN's own row, because the operator's note asked about it
	 * explicitly ("same treatment ... if the same pattern exists there") and the
	 * answer - it is `Copy` alone, with no caption and no stamp to share a line
	 * with, so no rail moves - is a claim about a rail, which a still settles and
	 * a comment does not. `user-row` is that row at rest (opacity-only, so the
	 * frame is the bubble and the row's own empty box) and `user-row-hover` parks
	 * a real pointer on the Copy button, which is the reveal; `user-row-small`
	 * and `user-row-small-hover` are the same pair at 420, where the content rail
	 * is 32 rather than 107.
	 *
	 * `compacted-run-small` is the CAPTION's rail at that width, which the set
	 * could not state before: the only 420 frame (`narrow`) is a caption-less
	 * turn, so `isSmallView` had no caption edge photographed at all.
	 */
	["chat-canonical-message-actions--rest", 1024, 560, { dir: "user-row" }],
	[
		"chat-canonical-message-actions--rest",
		1024,
		560,
		{
			hover: '[data-lo-user-actions] button[aria-label="Copy"]',
			hoverSettleMs: 300,
			dir: "user-row-hover",
		},
	],
	[
		"chat-canonical-message-actions--narrow",
		420,
		620,
		{ dir: "user-row-small" },
	],
	[
		"chat-canonical-message-actions--narrow",
		420,
		620,
		{
			hover: '[data-lo-user-actions] button[aria-label="Copy"]',
			hoverSettleMs: 300,
			dir: "user-row-small-hover",
		},
	],
	[
		"chat-canonical-message-actions--compacted-run-small",
		420,
		640,
		{ dir: "compacted-run-small" },
	],
	/*
	 * The minimum-action state (design round 1, D1): one call, so the frame shows
	 * what the app paints where a caption beside the actions would sit if the rule
	 * allowed it - the bar above carries `1 action`, the line under the answer
	 * carries the actions alone. See the story's own comment for the chain.
	 */
	[
		"chat-canonical-message-actions--one-call-turn",
		1024,
		560,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],
	[
		"chat-canonical-message-actions--narrow",
		420,
		620,
		{ touch: true, expectPresent: "[data-lo-answer-actions]" },
	],

	/*
	 * THE ROW'S CONTEXT MENU (#694), the FINAL set - captured from the shipped
	 * implementation, not from a proposal.
	 *
	 * The stories drive the REAL path: a dispatched `contextmenu` at the row's own
	 * box (the trigger) for the pointer states, a real `ContextMenu` keydown on the
	 * row's button for the keyboard one, the real `openMenuRowId` hold, the pair's
	 * real predicates (s1 pinned, s2 normal, s3 pin-unknown), and per-frame readouts
	 * of the numbers each frame is read for, sampled from the DOM.
	 *
	 * THE HOVER IS PART OF THE MEASUREMENT, not decoration: the row's reveal and its
	 * hover ground are `:hover`/`group-hover` until the menu takes the pointer, and
	 * the hold is what replaces them while it is open. The story opens the menu
	 * 250ms in - before the flyout's own 400ms dwell - so the clean frames carry no
	 * flyout; `flyout-dwelled` waits 1800ms so the flyout has drawn and the frame
	 * can show it suppressed; `flyout-alone` is its control (same hover, same dwell,
	 * no menu), and `menu-closed` is the before/after partner of `pointer-open`
	 * (same scene, same settle, no open).
	 */
	[
		"chat-sidebar-row-context-menu--pointer-open",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 1200 },
	],
	["chat-sidebar-row-context-menu--keyboard-open", 780, 520],
	[
		"chat-sidebar-row-context-menu--pinned-row",
		780,
		520,
		{ hover: '[data-session-row="s1"]', hoverSettleMs: 1200 },
	],
	[
		"chat-sidebar-row-context-menu--pin-state-unknown",
		780,
		520,
		{ hover: '[data-session-row="s3"]', hoverSettleMs: 1200 },
	],
	[
		"chat-sidebar-row-context-menu--archive-withheld",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 1200 },
	],
	/*
	 * `fork-withheld` (#739): the same row (s2) with a never-sent draft holding its
	 * id, which is the one condition that withholds the menu's third item. The
	 * frame is the pair's two rows with NO Fork row - absent, not greyed - and its
	 * readout lists what the product mounted.
	 */
	[
		"chat-sidebar-row-context-menu--fork-withheld",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 1200 },
	],
	/*
	 * `fork-pressed` (#739): Fork is pressed on s2 and the readout prints what the
	 * press asked for - the request in the panel-presentation store names
	 * `session.fork` for s2 (the ROW's conversation; this story has no pane), its
	 * invoker is s2's own button, and the route is `/chat`. The shutter waits for
	 * the request to exist so a frame filed under this name cannot be the state
	 * before the press.
	 */
	[
		"chat-sidebar-row-context-menu--fork-pressed",
		780,
		520,
		{
			hover: '[data-session-row="s2"]',
			hoverSettleMs: 1200,
			expectSentence: {
				selector: "[data-readout-list]",
				includes: "fork request: session.fork for s2",
			},
		},
	],
	/*
	 * `copy-pressed` (#893): the menu's sixth row is pressed on s2, and the frame
	 * carries both halves of what that act produces - the readout's `copied: s2`
	 * (the string the item handed the clipboard: the ROW's own conversation, copied
	 * verbatim) and the app's own success toast, held by the story's `toastDuration`
	 * because a toast that self-closes is a frame that cannot be reproduced.
	 *
	 * `expectSentence` is what makes a frame filed under this name impossible to be
	 * the state BEFORE the press: the `copied:` line reads `copied: none` until the
	 * item is clicked, so the shutter waits (the claim is polled) rather than
	 * photographing the open menu under a name that claims the press landed.
	 * `expectPresent` on the toast holds the other half of the same claim - the
	 * helper's success path, not its refusal toast - at the shutter.
	 */
	[
		"chat-sidebar-row-context-menu--copy-pressed",
		780,
		520,
		{
			hover: '[data-session-row="s2"]',
			hoverSettleMs: 1200,
			expectPresent: "[data-sonner-toast]",
			expectSentence: {
				selector: "[data-readout-list]",
				includes: "copied: s2",
			},
		},
	],
	/*
	 * `rename-pressed` (#920): the menu's Rename conversation item is pressed on
	 * s2, and the sidebar's half of the act is what can be photographed here -
	 * there is no chat pane, so no picker opens (the pane's half is the consume
	 * path in `slash-dispatch.ts` + `destination-pickers.tsx`, pinned in
	 * `scripts/panel-presentation.test.mjs`). The readout prints the request the
	 * press wrote to the panel-presentation store: `session.rename` FOR s2, the
	 * ROW's conversation and not a pane's - and the fact only this item carries,
	 * the name that row draws (`Migrate the deploy script`), sent because the
	 * presenter holds a pane, not the row that was pointed at.
	 *
	 * `expectSentence` is what makes a frame filed under this name impossible to
	 * be the state BEFORE the press: both lines exist only after the item is
	 * clicked (before it the request reads `none`), so the shutter waits - the
	 * claim is polled - rather than photographing the open menu under a name that
	 * claims the press landed.
	 */
	[
		"chat-sidebar-row-context-menu--rename-pressed",
		780,
		520,
		{
			hover: '[data-session-row="s2"]',
			hoverSettleMs: 1200,
			expectSentence: [
				{
					selector: "[data-readout-list]",
					includes: "rename request: session.rename for s2",
				},
				{
					selector: "[data-readout-list]",
					includes: "name carried: Migrate the deploy script",
				},
			],
		},
	],
	[
		"chat-sidebar-row-context-menu--flyout-dwelled",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 3600 },
	],
	[
		"chat-sidebar-row-context-menu--flyout-alone",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 3600 },
	],
	[
		"chat-sidebar-row-context-menu--menu-closed",
		780,
		520,
		{ hover: '[data-session-row="s2"]', hoverSettleMs: 1200 },
	],
	/*
	 * THE REMEDIATION'S TWO STATES (round-1 findings D1/D2), captured BESIDE the
	 * set rather than into it: neither re-takes an existing frame.
	 *
	 * `pointer-hover` is the SAME story as `pointer-open`, driven one move further:
	 * `hoverChain` walks the real pointer onto the row and then onto the panel's
	 * first item, which is the state a pointer user meets the moment they move
	 * into the menu - an item carrying `data-highlighted` on `bg-accent-wash` - and
	 * the one observation the set was missing (the menu's only washed row was
	 * `keyboard-open`'s, where the app's focus ring also draws). The chain waits
	 * for the item to exist, which is why this is a second `dir` of the
	 * pointer-open entry instead of a second story: the scene is identical and
	 * only the gesture differs. `expectPresent` refuses the shutter if the item
	 * never took the highlight, so a frame filed under this name cannot be the
	 * un-hovered state.
	 *
	 * `archived-row` is the set's only widened-search state: the story drives the
	 * field and `Include archived`, then opens the menu at the archived row's own
	 * box - the state whose item reads `Unarchive conversation`, the widest label
	 * the panel draws, so the frame closes the width table's last case. Its two
	 * gates read the claims the frame is for: the row is DRAWN as archived
	 * (`data-session-archived`), and the menu says Unarchive.
	 */
	[
		"chat-sidebar-row-context-menu--pointer-open",
		780,
		520,
		{
			dir: "pointer-hover",
			hoverChain: [
				'[data-session-row="s2"]',
				'[role="menu"] [role="menuitem"]',
			],
			hoverChainSettleMs: 300,
			expectPresent: '[role="menu"] [data-highlighted]',
		},
	],
	[
		"chat-sidebar-row-context-menu--archived-row",
		780,
		520,
		{
			hoverChain: ['[data-session-row="s4"]'],
			hoverChainSettleMs: 300,
			expectAttribute: {
				selector: '[data-session-row="s4"] [data-session-archived]',
				name: "data-session-archived",
				equals: "true",
			},
			expectSentence: {
				selector: '[role="menu"]',
				includes: "Unarchive conversation",
			},
		},
	],
	/*
	 * THE ROLLOVER LANE'S TWO NEW SURFACES (round-1 remediation, design D2).
	 *
	 * The foot icon and the on-demand band are declared so a design round can
	 * re-capture them "the ordinary way" (`--only=common-updatefooticon--` used to
	 * throw "matched no story"), and so a later full sweep produces them rather
	 * than leaving their directories unexplained. Viewports are tight to the
	 * surface: both are small chrome in a canvas, and a window-sized frame would
	 * cross `check-evidence`'s uniformity ceiling photographing ground.
	 *
	 * FIVE foot rows, not the story file's six: `common-updatefooticon--hidden`
	 * is deliberately NOT here. Hidden is zero pixels by design, and the rig's
	 * own `storyDrew` floor refuses a story that draws nothing (`drawn:false`
	 * with ~2 counted elements) - a declared row that no sweep can ever satisfy
	 * would break the next full run. The "hidden returns nothing" claim is
	 * pinned in `scripts/update-indicator-segments.test.mjs` instead, and the
	 * strip variant (D4) is the fifth row here.
	 */
	["common-updatefooticon--server-update", 560, 360],
	["common-updatefooticon--both-surfaces", 560, 360],
	["common-updatefooticon--server-in-flight", 560, 360],
	["common-updatefooticon--downloading", 560, 360],
	["common-updatefooticon--strip-variant", 560, 360],
	/*
	 * The tooltip under a real pointer: the update indicator's first words to a
	 * person, which carry the "running agents are not interrupted" line
	 * (operator request, 2026-11-03). Hover is asserted before the shutter, and
	 * the viewport is tall enough to hold the panel above the strip.
	 */
	[
		"common-updatefooticon--both-surfaces",
		560,
		360,
		{
			hover: "[data-update-foot-icon]",
			hoverSettleMs: 900,
			dir: "both-surfaces/tooltip",
		},
	],
	/*
	 * The band's own states, in the design round's own enumeration (round-2
	 * review, the D2 residual): the LONGEST version string the band can meet - the
	 * wide case the truncation fix is about - both surfaces (the separator's
	 * frame), and the view-direct drawing state that bypasses the gate. This
	 * replaces the round-1 pick of `app-update`, so the declared set and the
	 * design's list agree; the row count is unchanged.
	 */
	["common-updatequietindicator--long-version", 760, 200],
	["common-updatequietindicator--both-surfaces", 760, 200],
	["common-updatequietindicator--drawing-both-controls", 760, 200],
	/*
	 * THE CHAT HEADER'S DEVICE CONTROL (feat/chat-move-control), one surface, in the
	 * states the design's own spec names. WHAT EACH ROW CLAIMS, because a frame's name
	 * has to be true rather than aspirational:
	 *
	 * - `before-new-chat` is the SAME TREE with `deviceSlot` omitted - the design's own
	 *   before half, and the reason the header can be read against it pixel for pixel;
	 * - `draft-against-live` is the PAIR the whole design exists for: `New on this
	 *   device` and `On this device` differ by one word, and a user who reads a draft as
	 *   a live session waits for output that is not coming;
	 * - `new-chat-peer` is the same draft after the destination was set to a peer - the
	 *   destination rides the draft row, which is the field `sessions.create` sends;
	 * - `arrived-cold` and `arrived-live` are the two arrival sentences. The cold one's
	 *   SECOND line is mandatory (`expectSentence` claims it), and the live one is only
	 *   reachable when the wire says the destination engaged - nothing here guesses from
	 *   a peer's build;
	 * - `refused-busy` claims the remedy's own label, the one the Mesh tab already
	 *   ships, on the app's existing notice;
	 * - the four picker rows OPEN THE REAL MENU with a real pointer press and claim the
	 *   panel is present before the shutter, so a frame cannot ship under a picker name
	 *   with the menu never opened. `picker-live-local` additionally claims an ineligible
	 *   row is present (a device that cannot receive a move stays visible and explained,
	 *   never hidden), and `picker-ineligible-hover` is the pointer case for the same row,
	 *   which is how "ineligibility is not a dimmed name" is photographed rather than
	 *   argued: the row keeps `ink-muted` ink and takes no hover wash.
	 */
	["chat-device--before-new-chat", 1000, 168],
	["chat-device--before-live-local", 1000, 168],
	["chat-device--draft-against-live", 1000, 268],
	["chat-device--new-chat-local", 1000, 168],
	["chat-device--new-chat-peer", 1000, 168],
	["chat-device--live-local", 1000, 168],
	["chat-device--live-remote-moved", 1000, 168],
	["chat-device--live-remote-unreachable", 1000, 168],
	["chat-device--moving", 1000, 268, { expectSentence: "Moving to build-box" }],
	[
		"chat-device--arrived-cold",
		1000,
		320,
		{ expectSentence: "Nothing is running on build-box yet." },
	],
	[
		"chat-device--arrived-live",
		1000,
		268,
		{ expectSentence: "running there now" },
	],
	/*
	 * THE RECALL'S ARRIVAL (agent review round 2, R2-3): the state R1-1/QA Q-1/UX U2
	 * are all about - the conversation came HOME, and the copy that was deleted is the
	 * one on the peer - shipped as a story with no frame in the set. The sentence it
	 * claims is the recall's own verb, which is the half a reader has to be able to
	 * check against the chip above it.
	 */
	[
		"chat-device--recalled",
		1000,
		268,
		{
			expectSentence: "Moved back to this device",
			expectPresent: '[data-device-notice="moved"]',
		},
	],
	/*
	 * §2.4'S HOLD IS NOT IN THIS SET, AND THE ROUND-1 DISCLOSURE SAID SO FALSELY (agent
	 * review R2-3). The strip IS implemented (`chat-device-hold.tsx`, composed by the page
	 * through `MessageInput`'s `deviceHold` prop) and it needs a frame - but it cannot come
	 * from here: `MessageInput` reads the preload seam (`window.api` / `ipcRenderer`) and
	 * Storybook has no such bridge, so a story that mounts it renders Storybook's own
	 * error display, which this rig refuses to photograph (measured: `chat-device--held`
	 * failed with `Cannot read properties of undefined (reading 'ipcRenderer')`). The
	 * hold's frame is therefore an APP capture, in the supplementary set the manifest
	 * declares beside this one - the same rule the sidebar's live frames follow.
	 */
	[
		"chat-device--refused-busy",
		1000,
		268,
		{ expectSentence: "Wait for the turn to finish" },
	],
	["chat-device--narrow-band", 1000, 460],
	[
		"chat-device--new-chat-local",
		1000,
		520,
		{
			press: "[data-device-chip]",
			pressSettleMs: 400,
			expectPresent: "[data-device-picker]",
			dir: "picker-new-chat",
		},
	],
	[
		"chat-device--live-local",
		1000,
		520,
		{
			press: "[data-device-chip]",
			pressSettleMs: 400,
			expectPresent: ["[data-device-picker]", '[data-device-row="ineligible"]'],
			dir: "picker-live-local",
		},
	],
	[
		"chat-device--live-remote-moved",
		1000,
		520,
		{
			press: "[data-device-chip]",
			pressSettleMs: 400,
			expectPresent: "[data-device-picker]",
			dir: "picker-live-remote",
		},
	],
	[
		"chat-device--live-local",
		1000,
		520,
		{
			press: "[data-device-chip]",
			keys: [{ key: "ArrowDown", settleMs: 300 }],
			expectPresent: [
				"[data-device-picker]",
				"[data-device-picker] [data-highlighted]",
			],
			dir: "picker-keyboard-highlight",
		},
	],
	[
		"chat-device--live-local",
		1000,
		520,
		{
			press: "[data-device-chip]",
			pressSettleMs: 400,
			hover: '[data-device-row="ineligible"]',
			hoverSettleMs: 400,
			dir: "picker-ineligible-hover",
		},
	],
	/*
	 * THE ASK GATE'S DIVERT STATES on the desktop live trace (`ask-gate-rows.stories.tsx`,
	 * design `docs/design/ask-gate.md` §3 rows 2/6). A diverted ask must leave no trace,
	 * so two of these frames are the ABSENCE of a row: `diverted-live` is the gate
	 * mid-flight under a queued engine (the row is held until settle) and
	 * `diverted-settled` its settle (the `ask_gate.hidden` marker drops it).
	 * `raise-settled` is the receipt half — no marker, so the row is created AT settle
	 * with the queue's receipt and the arguments the suppressed start still learned.
	 * `unreadable-live` / `unreadable-settled` are the mixed-build fallback §5 names: an
	 * unreadable mode mounts as today (the flash residual) and the settle marker still
	 * drops it.
	 *
	 * WHY THE FIXTURES ARE WIRE-SHAPED: the gate is a core-repo feature in flight, so no
	 * released runtime can divert an ask yet and there is no live run to photograph — the
	 * frames fold the core's own frame shapes and marker through the production reducer,
	 * the same contract the `chat-interrupted-rows` block states for its marker.
	 */
	["chat-ask-gate-rows--diverted-live", 1280, 800],
	["chat-ask-gate-rows--diverted-settled", 1280, 800],
	["chat-ask-gate-rows--raise-settled", 1280, 800],
	["chat-ask-gate-rows--raise-settled-expanded", 1280, 800],
	["chat-ask-gate-rows--unreadable-live", 1280, 800],
	["chat-ask-gate-rows--unreadable-settled", 1280, 800],

	/*
	 * THE PRE-EMPTIVE QUOTA NOTICE (the UI half of the sibling core PRs): one
	 * quiet line on the empty chat band, its remedy links, and the resend
	 * action's own states. The story drives the REAL line and hook over a
	 * stubbed desktop transport, so a frame is a state the shipped container
	 * can produce; the fixtures' words are the core builders' own.
	 *
	 * THE FOUR PRESSED ROWS carry `press:` + the phase marker their state
	 * arrives under, because `sending`, `sent`, `rate-limited` and `dismissed`
	 * are states a press produces rather than props: the shutter waits for
	 * `data-quota-notice-resend-phase` (or the line's disappearance), so a frame
	 * filed under a state is one the state was actually in. Each navigation
	 * re-mounts and re-presses, so the 120 s cooldown cannot expire between
	 * themes. The awaiting rows re-assert their marker at shutter time, and the
	 * other four are resting states with no press.
	 */
	["chat-quota-notice--depleted", 900, 260],
	["chat-quota-notice--unverified", 900, 260],
	["chat-quota-notice--limit-reached", 900, 260],
	[
		"chat-quota-notice--sending",
		900,
		260,
		{
			press: "[data-quota-notice-resend-action]",
			expectPresent: "[data-quota-notice-resend-phase='sending']",
		},
	],
	[
		"chat-quota-notice--sent",
		900,
		260,
		{
			press: "[data-quota-notice-resend-action]",
			expectPresent: "[data-quota-notice-resend-phase='sent']",
		},
	],
	[
		"chat-quota-notice--rate-limited",
		900,
		260,
		{
			press: "[data-quota-notice-resend-action]",
			expectPresent: "[data-quota-notice-resend-phase='rate_limited']",
		},
	],
	[
		"chat-quota-notice--dismissed",
		900,
		260,
		{
			press: "[data-quota-notice-dismiss]",
			expectGone: "[data-quota-notice-line]",
		},
	],
	/*
	 * THE NARROW CELL: `narrow-width` pins its own 420px measure in the story,
	 * so the wrap is a property of the surface rather than of the capture
	 * viewport — the story's internal maxWidth is what every theme then frames.
	 */
	["chat-quota-notice--narrow-width", 480, 320],
	/*
	 * ROUND 1'S TWO NEW COPY STATES: a retryable failure, and a re-read that
	 * came back unchanged. Both are presses ('failed' waits on the phase marker,
	 * the cue on the status slot), so a frame filed under one is one the state
	 * was in.
	 */
	[
		"chat-quota-notice--resend-failed",
		900,
		260,
		{
			press: "[data-quota-notice-resend-action]",
			expectPresent: "[data-quota-notice-resend-phase='failed']",
		},
	],
	[
		"chat-quota-notice--refresh-unchanged",
		900,
		260,
		{
			press: "[data-quota-notice-refresh-action]",
			expectPresent: "[data-quota-notice-status]",
		},
	],
	/*
	 * THE REAL COMPOSER, the pair design round 1's D1 asked for: the shipped
	 * `MessageInput` on its fixed-height column with the notice, and the same
	 * story after a real Dismiss — the two frames the measured pair in
	 * `scripts/quota-notice-geometry.mjs` sits beside (its numbers prove the
	 * foot's top does not move; these show what the state looks like).
	 */
	[
		"chat-message-input--quota-notice",
		1024,
		820,
		{ expectPresent: "[data-quota-notice-line]" },
	],
	[
		"chat-message-input--quota-notice",
		1024,
		820,
		{
			press: "[data-quota-notice-dismiss]",
			expectGone: "[data-quota-notice-line]",
			dir: "notice-dismissed",
		},
	],
	/*
	 * THE CODE REVIEW PANE AND ITS TWO DOORS (per-session code requests, PR2;
	 * `code-review-pane.stories.tsx`, `composer-status-row.stories.tsx` and
	 * `panel-rail.stories.tsx`).
	 *
	 * THE PANE IS CAPTURED AT THE SLOT'S OWN DEFAULT WIDTH - an evidence frame of a
	 * pane is the pane (the console set's rule) - because the row's truncation and
	 * the strip's fit are functions of exactly this width; a 1280-wide frame would
	 * photograph a layout nobody gets. Heights are per state and tight to content,
	 * which is also the direction `check-evidence`'s uniformity ceiling pushes.
	 *
	 * THE FOUR STATES THE PR BODY CARRIES are populated, empty, loading and error;
	 * the other frames are the remaining rungs of §6 (link-only, the pane-level
	 * cooling line, staleness, and the mixed partial failure where rows stay and
	 * each carries its own caption, and the pending first read's loading line)
	 * plus the bar's refreshing posture. The rail's three frames are 220 tall
	 * against the others' 184: five items do not fit in 184, and a clipped fifth
	 * door would be a frame of a layout the app does not have.
	 */
	/*
	 * THE TWO HEIGHTS THAT FOLLOW THE ROW'S ANATOMY (the operator's ask).
	 *
	 * The row grew a LINE: the identity line carries the repo NAME and the full
	 * project path sits under it, so every row is one `text-meta` line taller
	 * than it was. `populated` grew by that line across its ten rows and now
	 * leads with the operator's own deep-path row, and `narrow` grew by it
	 * across its five - which is why both are taller than the 960 and 460 they
	 * were, and why the 320px floor is the frame that has to carry the proof:
	 * the name is readable and the path is on the line below, in the frame
	 * where the path used to be cut off mid-segment.
	 */
	["code-review-pane--populated", 640, 1665],
	["code-review-pane--empty", 640, 300],
	["code-review-pane--loading", 640, 300],
	["code-review-pane--scanning", 640, 300],
	["code-review-pane--error-state", 640, 300],
	["code-review-pane--link-only", 640, 360],
	["code-review-pane--rate-limited", 640, 340],
	["code-review-pane--stale", 640, 340],
	["code-review-pane--could-not-refresh", 640, 560],
	/*
	 * The pending first read (design §4's no-flicker pass): `pendingRevealMs={0}`
	 * pins the REVEALED frame, so this still is the loading line the fix adds -
	 * the reveal delay itself is a mechanism no still can show.
	 */
	["code-review-pane--pending", 640, 360],
	["code-review-pane--refresh-failed", 640, 1241],
	["code-review-pane--refreshing", 640, 390],
	["code-review-pane--narrow", 320, 1230],
	["code-review-pane--narrow-refresh-failed", 320, 450],
	/*
	 * The two states round 1's remediation changed, at the same 320px floor
	 * (design round 1, D2): the pending loading line and the re-shot stale
	 * copy, so the §10 floor claim has frames for exactly those states.
	 */
	["code-review-pane--narrow-pending", 320, 360],
	["code-review-pane--narrow-could-not-refresh", 320, 600],
	["code-review-pane--row-hover", 640, 390],
	["code-review-pane--row-focus", 640, 390],
	["navigation-panel-rail--code-item", 132, 256],
	["navigation-panel-rail--code-attention", 132, 256],
	["navigation-panel-rail--code-open", 132, 256],
	["chat-composer-status-row--code-requests-chip", 1000, 760],
	["chat-composer-status-row--code-requests-chip-showing", 1000, 300],
	/*
	 * THE TURN-SUPPLEMENT BLOCK ("Highlights", lane U-b) — the design's own
	 * evidence list: loading, empty, error and populated states, light and dark,
	 * and the narrow column. Every frame here mounts the PRODUCTION transcript
	 * and the production frame: the documents are core's own assembled fixtures
	 * served through a scripted media bridge (`supplement.stories.tsx`), so the
	 * chart in a frame is drawn by the shipped prelude's script under the
	 * sandboxed mount the app uses.
	 *
	 * `supplement-free` is the before/after pair's after half — the same story
	 * exists on the base tree with no supplement record at all, and the pair is
	 * what proves a supplement-free turn renders unchanged. The heights are
	 * tight to each state's content.
	 */
	["chat-turn-supplements--preparing", 900, 237],
	["chat-turn-supplements--preparing-files", 900, 263],
	["chat-turn-supplements--files-summary", 900, 237],
	["chat-turn-supplements--files-more", 900, 323],
	["chat-turn-supplements--files-more-expanded", 900, 366],
	["chat-turn-supplements--components-one", 900, 642],
	["chat-turn-supplements--components-two", 900, 1021],
	["chat-turn-supplements--budget-disclosure", 900, 642],
	["chat-turn-supplements--budget-disclosure-expanded", 900, 1366],
	["chat-turn-supplements--cancelled", 900, 237],
	["chat-turn-supplements--cancelled-cold", 900, 237],
	["chat-turn-supplements--failed", 900, 360],
	["chat-turn-supplements--failed-cause-quota", 900, 360],
	["chat-turn-supplements--done-empty", 900, 220],
	["chat-turn-supplements--superseded", 900, 220],
	["chat-turn-supplements--frame-error", 900, 237],
	["chat-turn-supplements--frame-loading", 900, 437],
	["chat-turn-supplements--narrow", 560, 514],
	["chat-turn-supplements--supplement-free", 900, 314],
	/*
	 * THE CONDENSED FORM'S OWN STATES (design round 1, D1/U3/R2; reworked by
	 * the operator decisions of 2026-10-16 and 2026-10-19): the folded block per
	 * content shape — the SAME files section as its expanded self (actionable
	 * rows, the image grid) — plus the same block at the shell's narrow width.
	 * Graphics are VISIBLE BY DEFAULT since the 2026-10-19 operator request, which
	 * supersedes the 2026-10-16 plain-count-clause ruling: a graphics-bearing
	 * settle photographs its budgeted head (and its `Source:` caption), with the
	 * block's Hide control still present. The frame stays viewport-gated like an
	 * expanded one; each frame's turn really carries a closed bar (the stories
	 * drive the same plan the app does).
	 *
	 * TWO STATES SIT TALLER (agent review round 1's R3, the designer's D1): at
	 * 900x400, `folded-condensed-counts` ended at the fourth featured row with
	 * its `N more files` disclosure below the crop and
	 * `folded-condensed-preparing-files` lost the `Preparing highlights…  Adjust…  Cancel` line the
	 * same way, so both are taken at 900x540 — the height that carries each
	 * state's own line. The count-valued siblings stay at 400: their content
	 * fits, and a re-take would move bytes no finding named.
	 */
	["chat-turn-supplements--folded-condensed-files", 900, 400],
	["chat-turn-supplements--folded-condensed-counts", 900, 540],
	["chat-turn-supplements--folded-condensed-components", 900, 760],
	["chat-turn-supplements--folded-condensed-mixed", 900, 760],
	[
		"chat-turn-supplements--folded-condensed-mixed",
		560,
		760,
		{ dir: "folded-condensed-narrow" },
	],
	/*
	 * THE 2026-10-16 REWORK'S OWN STATES (operator decision): the condensed
	 * form's files are the expanded files section, and image-kind files are the
	 * thumbnail grid behind the scripted file-read bridge — the polls wait for
	 * the tile's DECODED picture (or its glyph receipt) rather than photographing
	 * a reserved box under a painted state's name.
	 */
	["chat-turn-supplements--folded-condensed-one-file", 900, 400],
	[
		"chat-turn-supplements--folded-condensed-images",
		900,
		400,
		{
			expect: {
				pollMs: 15000,
				expression: `(() => {
						const img = document.querySelector("[data-supplement-images] img");
						if (!img) return "the grid has no painted picture yet";
						if (!img.complete || img.naturalWidth === 0) return "the tile's picture has not decoded";
						return true;
					})()`,
				message: "the folded grid's tiles are painted before the shutter",
			},
		},
	],
	["chat-turn-supplements--folded-condensed-preparing-files", 900, 540],
	[
		"chat-turn-supplements--images",
		900,
		300,
		{
			expect: {
				pollMs: 15000,
				expression: `(() => {
						const img = document.querySelector("[data-supplement-images] img");
						if (!img) return "the grid has no painted picture yet";
						if (!img.complete || img.naturalWidth === 0) return "the tile's picture has not decoded";
						return true;
					})()`,
				message: "the grid's tiles are painted before the shutter",
			},
		},
	],
	[
		"chat-turn-supplements--images-mixed",
		900,
		330,
		{
			expect: {
				pollMs: 15000,
				expression: `(() => {
						const img = document.querySelector("[data-supplement-images] img");
						if (!img) return "the grid has no painted picture yet";
						if (!img.complete || img.naturalWidth === 0) return "the tile's picture has not decoded";
						if (!document.querySelector("[data-supplement-files] [data-supplement-file]") && !document.querySelector("[data-supplement-files-summary] [data-supplement-file]")) return "the non-image row is not drawn beside the grid";
						return true;
					})()`,
				message:
					"the mixed set's grid and row are both painted before the shutter",
			},
		},
	],
	[
		"chat-turn-supplements--images-unavailable",
		900,
		300,
		{
			expect: {
				pollMs: 15000,
				expression: `(() => {
						if (!document.querySelector("[data-supplement-image-fallback]")) return "the glyph receipt is not drawn yet";
						return true;
					})()`,
				message: "the failed tile's glyph receipt is drawn before the shutter",
			},
		},
	],
	/*
	 * THE IMAGE VIEWER'S CONTROLS AND CAROUSEL
	 * (`image-viewer-controls.stories.tsx`), the operator's asks of 2026-10-11:
	 * zoomed-state controls on the lightbox, and an in-group left/right walk with
	 * a filmstrip. This set pairs with `image-viewer-controls-before` — the same
	 * states rendered by a base-tree build, where the overlay has no controls and
	 * the carousel does not exist — so every claim here has a reading of the tree
	 * it replaces, and the pair is what the frames mean.
	 *
	 * Every frame is a real gesture through the input pipeline. `fit` presses the
	 * picture; `zoomed` presses the picture and Zoom in; `zoomed-panned` then
	 * DRAGS the zoomed picture to the close button's corner and HOLDS it there —
	 * the pan is clamped at the picture's own edge, a held-and-clamped gesture
	 * rather than a mid-drag accident (the rig's `drag` sends no release; the
	 * README says "press-drag", not "press-drag-release" — agent review round 1,
	 * R1-4); `reset` presses Zoom in and then Reset view; `resting` presses the
	 * picture and then STAYS OFF IT for longer than `SCROLLBAR_HOLD_MS`, so the
	 * shutter photographs the dimmed cluster and the tuple claims it by class
	 * (design round 1, D1-2: the floor was unreachable while focus parked in the
	 * cluster at open; now the layer anchors focus and the frame is that state).
	 *
	 * The carousel frames all open by pressing the strip's MIDDLE tile, so
	 * "opens ON the pressed picture" is readable in the frame itself, and each
	 * walk ends somewhere the other frames cannot reach (R1-5): `carousel-open`
	 * shows picture 2 of 4 and claims that picture's own src signature;
	 * `carousel-next` steps forward ONTO the receipt (which photographs the
	 * receipt slot's current ring, UX round 1's U1-1); `carousel-leftwrap`
	 * presses a real ArrowLeft from the first tile — which WRAPS to the fourth
	 * picture. `wide-open`/`wide-walk` are the ten-tile group: the walk to the
	 * far end must SCROLL the current into view (design round 1, D1-5). The
	 * expect claims are read at shutter time: a zoom frame whose picture carries
	 * no `scale(` in its style, a carousel frame with no strip, or a resting
	 * frame whose cluster is not dimmed, fails the run rather than photographing
	 * a resting state under the name of a pressed one.
	 */
	[
		"image-viewer-controls--viewer",
		1280,
		900,
		{
			dir: "fit",
			press: IMAGE_EXPAND_PICTURE,
			expectGone: `${VIEWER_FRAME} img[style*="scale("]`,
		},
	],
	[
		"image-viewer-controls--viewer",
		1280,
		900,
		{
			dir: "resting",
			press: IMAGE_EXPAND_PICTURE,
			pressSettleMs: 2600,
			expectAttribute: {
				selector: VIEWER_CONTROLS,
				name: "class",
				/* The resting opacity is the shared chrome's measured floor, now
				 * 0.85 (design round 2, D1); the frame is re-captured with it. */
				includes: "opacity-85",
			},
		},
	],
	[
		"image-viewer-controls--viewer",
		1280,
		900,
		{
			dir: "zoomed",
			press: [IMAGE_EXPAND_PICTURE, VIEWER_ZOOM_IN],
			expectPresent: `${VIEWER_FRAME} img[style*="scale(2)"]`,
		},
	],
	[
		"image-viewer-controls--viewer",
		1280,
		900,
		{
			dir: "zoomed-panned",
			press: [IMAGE_EXPAND_PICTURE, VIEWER_ZOOM_IN],
			drag: {
				from: `${VIEWER_FRAME} img`,
				to: VIEWER_CLOSE,
				settleMs: 200,
			},
			expectPresent: `${VIEWER_FRAME} img[style*="scale(2)"]`,
		},
	],
	[
		"image-viewer-controls--viewer",
		1280,
		900,
		{
			dir: "reset",
			press: [IMAGE_EXPAND_PICTURE, VIEWER_ZOOM_IN, VIEWER_RESET],
			expectGone: `${VIEWER_FRAME} img[style*="scale("]`,
		},
	],
	[
		"image-viewer-controls--group",
		1280,
		900,
		{
			dir: "carousel-open",
			press: VIEWER_TILE_TWO,
			expectPresent: VIEWER_FILMSTRIP,
			expectAttribute: {
				selector: `${VIEWER_FRAME} img`,
				name: "src",
				includes: PORTRAIT_SRC_SIGNATURE,
			},
		},
	],
	[
		"image-viewer-controls--group",
		1280,
		900,
		{
			dir: "carousel-next",
			press: [VIEWER_TILE_TWO, VIEWER_NEXT],
			expectPresent: VIEWER_FILMSTRIP,
		},
	],
	[
		"image-viewer-controls--group",
		1280,
		900,
		{
			dir: "carousel-leftwrap",
			press: VIEWER_TILE_ONE,
			keys: [{ key: "ArrowLeft", settleMs: 300 }],
			expectPresent: VIEWER_FILMSTRIP,
		},
	],
	[
		"image-viewer-controls--group-wide",
		1280,
		900,
		{
			dir: "wide-open",
			press: VIEWER_TILE_ONE,
			expectPresent: VIEWER_FILMSTRIP,
		},
	],
	[
		"image-viewer-controls--group-wide",
		1280,
		900,
		{
			dir: "wide-walk",
			press: VIEWER_TILE_ONE,
			keys: [...Array(9)].map(() => ({ key: "ArrowRight", settleMs: 120 })),
			expectPresent: VIEWER_FILMSTRIP,
		},
	],

	/*
	 * THE LIBRARY PREVIEW'S BORDERLESS METADATA AND ITS MEDIA LIGHTBOX (PR
	 * #1259). The stories mount the preview directly in the 440px column the
	 * app docks it in, so every frame is the metadata surface rather than a
	 * catalogue around it.
	 *
	 * WHAT THE CLAIMS ARE, and why they are in the tuple rather than only in a
	 * reader's eye: the operator's requirements are measurable and each has a
	 * failure a still cannot distinguish from the state it claims - a long name
	 * that runs UNDER the pencil looks almost right in one theme, and an empty
	 * tag row that is a bordered box reads as "empty" in a thumbnail the same
	 * way the add affordance does. The `expect` expressions read the geometry
	 * the browser resolved (the truncation point, the gutter's width and its
	 * opacity) and the `expectPresent`/`expectGone` pair reads the gesture's
	 * outcome at the shutter, so a tuple whose story did not reach its state
	 * fails the run rather than filing a resting frame under the state's name.
	 *
	 * THE HOVER ROWS. `:hover` is browser state, so the rig's own pointer move
	 * lands them and the `hover` option asserts the element matched `:hover`
	 * before the shutter. The control's opacity is what the hover changes, and
	 * a computed-style read is not expressible in `expect` (which runs BEFORE
	 * the pointer move); the frame carries it, and the QA report's DOM
	 * measurement records the computed values for both states.
	 */
	["library-tab--preview-inline-populated", 640, 900],
	[
		"library-tab--preview-inline-name-hover",
		640,
		900,
		{
			hover: '[data-inline-edit="name"]',
			expectGone: '[data-inline-edit="name"] [data-inline-edit-input]',
		},
	],
	[
		"library-tab--preview-inline-long-name",
		640,
		900,
		{
			expect: {
				pollMs: 5000,
				expression: `(() => {
					const row = document.querySelector('[data-inline-edit="name"]');
					if (!row) return "the name row is not mounted";
					const text = row.querySelector("span.truncate");
					const control = row.querySelector("[data-inline-edit-control]");
					if (!text || !control) return "the name row is missing its value or its reserved gutter";
					const t = text.getBoundingClientRect();
					const c = control.getBoundingClientRect();
					const style = getComputedStyle(text);
					const problems = [];
					if (style.textOverflow !== "ellipsis") problems.push("text-overflow is " + style.textOverflow);
					if (!(text.scrollWidth > text.clientWidth + 1)) problems.push("the value is not truncated (" + text.scrollWidth + " in " + text.clientWidth + ")");
					if (c.left - t.right < 0) problems.push("the gutter starts " + Math.round(t.right - c.left) + "px before the value ends");
					if (Math.round(c.width) !== 20) problems.push("the gutter is " + Math.round(c.width) + "px wide, not 20");
					if (getComputedStyle(control).opacity !== "0") problems.push("the pencil is painted at rest (opacity " + getComputedStyle(control).opacity + ")");
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"the long name must end in an ellipsis before an empty 20px gutter, with the pencil invisible at rest",
			},
		},
	],
	[
		"library-tab--preview-inline-long-name",
		640,
		900,
		{
			dir: "preview-inline-long-name-hover",
			hover: '[data-inline-edit="name"]',
		},
	],
	/*
	 * The long name WHILE THE EDITOR IS OPEN, which the operator's measurement
	 * claim names explicitly. This row exists because the claim does not hold in
	 * this state and the frame is the evidence for that: an `<input>` cannot
	 * render `text-overflow: ellipsis` (the resolved value is `clip`) and, with
	 * the value selected, Chromium scrolls it to the caret at the end - so the
	 * visible text is the tail of the name, not a head ending in an ellipsis.
	 * The frame is committed rather than suppressed, and the QA report on PR
	 * #1259 records the measurement; the tuple claims only what the state does
	 * hold (the stored value, and a gutter the input never runs under), so the
	 * run cannot be green on a defect it does not photograph.
	 */
	[
		"library-tab--preview-inline-long-name",
		640,
		900,
		{
			dir: "preview-inline-long-name-editing",
			press: '[data-inline-edit="name"] [data-inline-edit-control]',
			expectPresent: '[data-inline-edit="name"] [data-inline-edit-input]',
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const row = document.querySelector('[data-inline-edit="name"]');
					const input = row?.querySelector("[data-inline-edit-input]");
					const control = row?.querySelector("[data-inline-edit-control]");
					if (!input || !control) return "the long-name editor is not open";
					const i = input.getBoundingClientRect();
					const c = control.getBoundingClientRect();
					const problems = [];
					if (input.value !== "March invoice reconciliation notes for the fourth quarter close") problems.push("the editor opened with " + JSON.stringify(input.value));
					if (i.right > c.left + 0.5) problems.push("the input runs " + Math.round(i.right - c.left) + "px under the gutter");
					if (getComputedStyle(control).opacity === "0") problems.push("the cancel control is invisible while editing");
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"the long-name editor must open with the stored value and stop before its gutter",
			},
		},
	],
	[
		"library-tab--preview-inline-name-editing",
		640,
		900,
		{
			expectPresent: '[data-inline-edit="name"] [data-inline-edit-input]',
			expectAttribute: {
				selector: '[data-inline-edit="name"] [data-inline-edit-control]',
				name: "aria-label",
				includes: "Cancel editing",
			},
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const row = document.querySelector('[data-inline-edit="name"]');
					const input = row?.querySelector("[data-inline-edit-input]");
					const control = row?.querySelector("[data-inline-edit-control]");
					if (!input || !control) return "the name editor is not open";
					const i = input.getBoundingClientRect();
					const c = control.getBoundingClientRect();
					const problems = [];
					if (input.value !== "March invoices") problems.push("the editor opened with " + JSON.stringify(input.value));
					if (i.right > c.left + 0.5) problems.push("the input runs " + Math.round(i.right - c.left) + "px under the gutter");
					if (getComputedStyle(control).opacity === "0") problems.push("the cancel control is invisible while editing");
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"the open name editor must show the stored value, stop before the gutter and paint its X",
			},
		},
	],
	[
		"library-tab--preview-inline-name-escape",
		640,
		900,
		{
			expectGone: '[data-inline-edit="name"] [data-inline-edit-input]',
			expectAttribute: {
				selector: '[data-inline-edit="name"] [data-inline-edit-control]',
				name: "aria-label",
				includes: "Edit Name",
			},
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const row = document.querySelector('[data-inline-edit="name"]');
					if (!row) return "the name row is not mounted";
					const text = (row.textContent || "").replace(/\\s+/g, " ").trim();
					return text.includes("March invoices") && !text.includes("changed")
						? true
						: "the row reads " + JSON.stringify(text);
				})()`,
				message:
					"Escape must close the editor and put the stored name back, not the typed value",
			},
		},
	],
	[
		"library-tab--preview-inline-description-editing",
		640,
		900,
		{
			expectPresent:
				'[data-inline-edit="description"] [data-inline-edit-input]',
			expectAttribute: {
				selector: '[data-inline-edit="description"] [data-inline-edit-control]',
				name: "aria-label",
				includes: "Cancel editing",
			},
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const field = document.querySelector('[data-inline-edit="description"]');
					const input = field?.querySelector("[data-inline-edit-input]");
					if (!input) return "the description editor is not open";
					const problems = [];
					if (input.value !== "Reconciliation notes for the March invoice run.") problems.push("the editor opened with " + JSON.stringify(input.value));
					if (getComputedStyle(input).borderTopWidth !== "0px") problems.push("the editor is boxed (border " + getComputedStyle(input).borderTopWidth + ")");
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"the description editor must open with the stored text and no border",
			},
		},
	],
	[
		"library-tab--preview-inline-empty-tags",
		640,
		900,
		{
			expectPresent: "[data-inline-tags]",
			expectGone: "[data-inline-tags] input",
			expectSentence: { selector: "[data-inline-tags]", includes: "Add a tag" },
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const row = document.querySelector("[data-inline-tags]");
					if (!row) return "the tag row is not mounted";
					const add = [...row.querySelectorAll("button")].find((node) => (node.textContent || "").includes("Add a tag"));
					if (!add) return "there is no Add a tag control";
					const box = getComputedStyle(row);
					const problems = [];
					if (box.borderTopWidth !== "0px" || box.borderBottomWidth !== "0px") problems.push("the empty tag row is a box (border " + box.borderTopWidth + ")");
					if (row.querySelector("input")) problems.push("the empty state renders an input");
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"the empty tag state must be the Add a tag control, not a bordered or empty box",
			},
		},
	],
	[
		"library-tab--media-lightbox",
		1280,
		900,
		{
			expectPresent: [
				"[data-library-lightbox]",
				"[data-library-lightbox-strip]",
			],
			expect: {
				pollMs: 5000,
				expression: `(() => {
					const current = document.querySelector('[data-library-lightbox-strip] [aria-current="true"]');
					if (!current) return "the strip marks no current slide";
					if (current.getAttribute("data-library-lightbox-tile") !== "la_0000000000000053") return "the strip marks " + current.getAttribute("data-library-lightbox-tile");
					return true;
				})()`,
				message:
					"the lightbox must be on the third slide its play walked to (ArrowRight, then the third strip tile)",
			},
			expectAttribute: {
				selector: '[data-library-lightbox-strip] [aria-current="true"]',
				name: "data-library-lightbox-tile",
				equals: "la_0000000000000053",
			},
		},
	],
	[
		"library-tab--media-lightbox-dismiss",
		1280,
		900,
		{
			expectGone: "[data-library-lightbox]",
			expectPresent: '[data-library-media-trigger="image"]',
			expect: {
				pollMs: 3000,
				expression: `(() => {
					const trigger = document.querySelector('[data-library-media-trigger="image"]');
					if (!trigger) return "the preview's picture is not mounted";
					const problems = [];
					if (document.activeElement !== trigger) problems.push("focus is on " + (document.activeElement?.tagName ?? "nothing") + ", not the control that opened the viewer");
					const selected = document.querySelector("[data-library-preview]")?.getAttribute("data-library-preview");
					if (selected !== "la_0000000000000051") problems.push("the preview's selected asset moved to " + selected);
					return problems.length ? problems.join("; ") : true;
				})()`,
				message:
					"Escape must close the viewer, return focus to its trigger and leave the preview's selected asset alone",
			},
		},
	],
	[
		"library-tab--media-lightbox-video",
		1280,
		900,
		{
			expectPresent: [
				"[data-library-lightbox]",
				"[data-library-lightbox] [data-lightbox-video]",
			],
			expect: {
				pollMs: 8000,
				expression: `(() => {
					const video = document.querySelector("[data-library-lightbox] [data-lightbox-video]");
					if (!video) return "the lightbox has no video element";
					if (video.readyState < 3) return "the clip is at readyState " + video.readyState;
					/*
					 * NO DECODED-FRAME CLAIM. Headless Chromium with --disable-gpu
					 * paints the player's loading ring even at readyState 4 and
					 * leaves autoplay paused (measured: paused true, currentTime 0,
					 * readyState 4), and seeking currentTime does not change the
					 * painted surface. The frame therefore evidences the lightbox
					 * mounted over a real, buffered video and its controls - not a
					 * decoded picture; the README states the gap.
					 */
					return true;
				})()`,
				message:
					"the clip's own click target must have opened the lightbox over a decoded video",
			},
		},
	],
	[
		"library-tab--media-lightbox-solo",
		1280,
		900,
		{
			expectPresent: "[data-library-lightbox]",
			expectGone: [
				"[data-library-lightbox-strip]",
				"[data-image-viewer-prev]",
				"[data-image-viewer-next]",
			],
			expect: {
				pollMs: 5000,
				expression: `Boolean(document.querySelector("[data-library-lightbox]")) && !document.querySelector("[data-library-lightbox-strip]") && !document.querySelector("[data-image-viewer-prev]") && !document.querySelector("[data-image-viewer-next]")`,
				message: "a group of one must open without carousel chrome",
			},
		},
	],
];

/**
 * Clear the sweep's own output WITHOUT taking the supplementary sets with it,
 * and hand back their declarations for the manifest this run will write.
 *
 * Why this is not a plain `rmSync(OUT)`: not every frame in the tree comes
 * from this script. A surface whose claim is a click that changes STORE state,
 * or a flow against a live backend, cannot be photographed from Storybook, and
 * several of them - the sidebar's own live frames (`new-chat-row/`,
 * `sidebar-new-chat/`, `session-status-live/`) among them - are captures of the
 * RUNNING app rather than of a story, so a blanket wipe destroys frames this
 * script cannot re-derive. (A pointer HOVER used to belong on that list and no
 * longer does: the tuple's `hover` option
 * moves a real pointer through the input pipeline, so the trigger's hover
 * grounds are swept frames now rather than a bolted-on set.) It used to destroy
 * their manifest entry in the same pass, which was the dangerous part: the
 * frames and the count that accounted for them vanished together, the
 * arithmetic still balanced, and `check-evidence` stayed green over evidence
 * that no longer existed.
 *
 * Returning the declarations rather than re-reading them at the write site
 * keeps one definition of what "preserved" means, so the directories kept on
 * disk and the entries written into the manifest cannot drift apart.
 *
 * Two rules below are load-bearing, and both were found by attacking this
 * function rather than reading it:
 *
 * `manifest.json` is never swept. It is the only thing on disk that declares
 * which directories are irreplaceable, and the sweep does not rewrite it until
 * the whole capture finishes ~14 minutes later. Deleting it here opened a
 * window in which the preserved frames existed but nothing accounted for them,
 * so any interruption inside that window - Ctrl-C, the SIGINT/SIGTERM handler
 * at the foot of this file, an ENOSPC - left them undeclared, and the NEXT
 * sweep read no manifest, computed an empty preserve set, and destroyed them.
 * The gate then passed over the loss because the count vanished with the
 * frames. Keeping the old manifest until the new one replaces it closes that
 * window: a crashed run leaves a stale-but-honest declaration, which is a
 * state the gate can see, rather than no declaration at all.
 *
 * Preservation matches on the FIRST path segment because `readdirSync` yields
 * top-level names only, while the gate accepts a `path` of any depth. A
 * declaration of `chat-trace/hover` compared whole against `chat-trace` never
 * matched, so the sweep deleted the frames and then carried their declaration
 * into the new manifest - a gate failure whose obvious fix (drop the
 * declaration) completes the loss. Keeping the whole top-level parent is the
 * safe direction of the trade: a swept sibling under a preserved parent
 * survives a sweep that no longer captures it, and the gate reports it as an
 * unaccounted frame instead of silently losing an irreplaceable one.
 *
 * What is swept is the `.webp` FRAMES, not the directories holding them. The
 * distinction is the same one the paragraphs above are about, one level down:
 * an undeclared directory does not only hold frames this script can retake. It
 * holds the README that says how its frames were captured, hand-taken PNG
 * pairs from before this script existed, and - measured on this tree - 123
 * committed non-`.webp` files across seven surfaces, including
 * `tui-parity/OPERATOR-TUI-REFERENCE.md`, the reference the tool rows were
 * ported from. Deleting whole directories took all of that on the next sweep,
 * and the gate cannot see any of it: it counts frames. A sweep still cannot
 * leave a stale frame behind (every `.webp` outside a declared set goes), and
 * a directory emptied of its frames is removed; a file the sweep did not write
 * is not the sweep's to delete.
 */
export const clearSweptFrames = (out, manifestDir = MANIFEST_DIR) => {
	/*
	 * The manifest lives in the TRACKED tree, not in `out`: the sweep wipes
	 * `out`, and the declaration of what it must not wipe cannot be one of the
	 * files it wipes. `manifestDir` is a parameter so the preservation rule
	 * stays exercisable on a throwaway tree (see `capture-evidence.test.mjs`);
	 * the rig always uses the default it declares above.
	 */
	const manifestPath = join(manifestDir, "manifest.json");
	const supplementary = existsSync(manifestPath)
		? (JSON.parse(readFileSync(manifestPath, "utf8")).supplementary ?? [])
		: [];
	const preserved = new Set(
		supplementary.map((set) => set.path?.split("/")[0]).filter(Boolean),
	);
	if (existsSync(out)) {
		for (const entry of readdirSync(out)) {
			if (entry === "manifest.json" || preserved.has(entry)) continue;
			sweepFramesFrom(join(out, entry));
		}
	}
	mkdirSync(out, { recursive: true });
	return supplementary;
};

/**
 * Remove the frames under `path`, and `path` itself once it holds none.
 *
 * A FILE is swept only when it is a frame; anything else was written by a hand
 * or by another tool, and `clearSweptFrames` documents why that is not the
 * sweep's to delete. A directory is swept recursively and then removed only if
 * that leaves it empty, so a surface that still carries its README keeps it
 * while its stale frames go.
 */
const sweepFramesFrom = (path) => {
	const stats = statSync(path, { throwIfNoEntry: false });
	if (!stats) return;
	if (!stats.isDirectory()) {
		if (path.endsWith(".webp")) rmSync(path, { force: true });
		return;
	}
	for (const entry of readdirSync(path)) sweepFramesFrom(join(path, entry));
	if (readdirSync(path).length === 0)
		rmSync(path, { recursive: true, force: true });
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A minimal CDP client over the built-in WebSocket. The protocol is
 * JSON-RPC-ish: send {id, method, params}, receive {id, result|error} plus
 * unsolicited events. Only the three domains this script needs are used.
 */
/**
 * Whether a document that finished preparing is a story that DREW.
 *
 * Two numbers, both measured, and the reason this is a predicate rather than an
 * inline comparison: the inline version read `n - 2 >= 8`, and 8 sat above the
 * smallest thing this set legitimately paints. `chat-slash-completion--
 * argument-phase-no-match` renders a three-line popup over the composer
 * stand-in - 7 elements of its own inside a 9-element story root, once the
 * decorator's 2 (theme wrapper + toast container, counted in the page code
 * below) are subtracted. A story that draws NOTHING measures 0 after the same
 * subtraction, and that is the failure this floor exists to reject; how much a
 * drawn story paints is the paint guard's question (`assertFramePaints`), not
 * this one. At 8 the poll reported a fully rendered story as "never finished
 * preparing" for its full sixty seconds, so the frame could not be captured at
 * all - a defect that reads as a Storybook hang and sends its reader to the
 * story's source instead of to this line.
 *
 * Exported, and injected into the page verbatim through its own source text, so
 * the predicate the browser runs and the one `capture-evidence.test.mjs` pins
 * are the same function rather than two copies of one threshold. Its body must
 * therefore stay self-contained - no identifier that only exists in this
 * module - because the page evaluates it where none of them are defined; the
 * test that evaluates the source text in a bare scope is what holds that.
 */
export const storyDrew = (counted) => counted - 2 >= 7;

/**
 * A console line that means the story's PHASE threw, whatever it threw.
 *
 * EVERY `XxxError:` IS PART OF THE PATTERN, and the names are deliberately not a
 * list. QA round 4's Q-12 added `^Error:`; that was still a list, and the next
 * hole was measured on this machine rather than reasoned about: the model
 * picker's own evidence pass shipped a frame whose play had thrown ``TypeError:
 * Received `callback` arg must be a function`` (a `waitFor` called without a
 * callback), the pattern did not match it, the sweep exited 0 and printed
 * `Captured 4 frames` - and the frame was presented as evidence for a state the
 * play never reached. A guard that enumerates the error types a story may throw
 * is a guard that is one mistake behind; what a console entry starting
 * `<Something>Error:` means is that the story's phase threw, whatever the
 * subclass is.
 *
 * The over-match is deliberate and cheap: a page console that carries a thrown
 * error during a story's phase is a run to look at, not a frame to keep.
 * `Unable to perform pointer interaction` stays named because it is
 * `user-event`'s own refusal rather than an Error.
 *
 * Exported so the cases that decided it are a TEST rather than the reviewer's
 * manual probe: `capture-evidence.test.mjs` drives the measured `TypeError`, a
 * plain `Error`, the `user-event` refusal and a benign DevTools line through
 * this constant, and pins that the sweep is reading the constant rather than a
 * copy of it.
 *
 * `Uncaught ` is optional because a thrown Error the page reports itself arrives
 * with that prefix, and the pattern is anchored at the line's start (review
 * round 2, NIT 2). TWO RESIDUES, named so neither is re-found as a new defect
 * (round 3's NIT):
 *
 *   - a phase that throws a NON-Error - `throw "boom"`, a thrown object, and
 *     equally the `Uncaught (in promise) TypeError: ...` spelling - which the
 *     console renders without a line beginning `<Something>Error:` at all. That
 *     is inherent to reading console TEXT rather than to this pattern, and the
 *     under-match is bounded rather than open: an unhandled rejection is
 *     reported through `Runtime.exceptionThrown`, and this sweep reads
 *     `Runtime.consoleAPICalled` only, so those forms do not reach the guard;
 *   - a page that logs an error-shaped line while its story is fine. The
 *     over-match is deliberate and cheap: a run to look at, not a frame to keep.
 */
export const PLAY_FAILURE =
	/^(?:Uncaught )?\w*Error:|Unable to perform pointer interaction/;

class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.next = 0;
		this.pending = new Map();
		/*
		 * Unsolicited events are KEPT rather than dropped, and this is load
		 * bearing: the play guard reads `Runtime.consoleAPICalled` (see the
		 * pre-shutter check), and an event dropped here is a story whose play
		 * threw, photographed anyway - which is the defect the guard exists to
		 * remove. Bounded, because a sweep runs for forty minutes.
		 */
		this.events = [];
		ws.addEventListener("message", (ev) => {
			const msg = JSON.parse(ev.data);
			if (msg.id !== undefined && this.pending.has(msg.id)) {
				const { resolve, reject } = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
			} else if (msg.method) {
				this.events.push(msg);
				if (this.events.length > 400) this.events.splice(0, 200);
			}
		});
	}
	send(method, params = {}) {
		const id = ++this.next;
		this.ws.send(JSON.stringify({ id, method, params }));
		return new Promise((resolve, reject) =>
			this.pending.set(id, { resolve, reject }),
		);
	}
}

/*
 * Teardown has to survive a throw.
 *
 * Chrome used to be killed only on the success path, so any failure exited
 * with the browser still running and its profile still on disk. That was
 * survivable while the script had almost no failure modes; adding the loud
 * gates - unknown story id, theme mismatch, story did not render - made the
 * leak reachable, and one aborted run left eighteen processes and a profile
 * behind on a machine already under memory pressure. Making a script fail
 * loudly obliges you to make it fail cleanly.
 */
let chrome = null;
let dataDir = null;

const teardown = () => {
	if (chrome) {
		chrome.kill("SIGKILL");
		chrome = null;
	}
	if (dataDir) {
		/*
		 * Retried, because `SIGKILL` above is asynchronous: Chrome's own children
		 * can still hold the profile open for a moment after it, and a bare
		 * `rmSync` then throws `ENOTEMPTY` out of the `finally` - which turns a
		 * capture that wrote every frame and its manifest into a non-zero exit
		 * with a Node stack trace, i.e. a complete run that reads as a failed one.
		 * `maxRetries` only retries the races it is documented to retry
		 * (`ENOTEMPTY`/`EBUSY`/`EPERM`); a profile that will not go is still loud,
		 * and `sweepStaleProfiles` reaps it on the next run.
		 */
		rmSync(dataDir, {
			recursive: true,
			force: true,
			maxRetries: 20,
			retryDelay: 50,
		});
		dataDir = null;
	}
};

/*
 * The largest pid `process.kill` accepts. No real `process.pid` exceeds it, so
 * a suffix above it is not a profile this script could have created.
 */
const MAX_PID = 2_147_483_647;

/*
 * The whole shape of the name this script gives its Chrome profile in the shared
 * temp directory. Hoisted out of `profileOwnerPid` for the same reason
 * `DEBUG_PORT_LINE` is hoisted out of its handler, and so the rule the sweep
 * matches on has one place to be read from.
 */
const PROFILE_DIR_NAME = /^lo-evidence-(\d+)$/;

/**
 * The pid a Chrome profile directory name belongs to, or `null` if `name` is
 * not one of our profiles.
 *
 * A profile is only ever named by this script's own creation site -
 * `join(tmpdir(), `lo-evidence-${process.pid}`)`, in `main` below - so the
 * whole of the shape is that literal, a decimal pid and nothing else. Every
 * other name in the shared temp directory belongs to somebody else, and the
 * point of returning `null` rather than a pid is that "not ours" then has to
 * be stated by the name itself: there is no way to sweep a directory by
 * forgetting a check.
 *
 * The range check is NOT redundant with the `\d+` above, and this is the half of
 * the rule that is easiest to drop as belt-and-braces. A suffix long enough to
 * overflow a double is still all digits, so `\d+` alone admits it, and
 * `process.kill` answers a pid that is not an integer in range with a throw
 * instead of a signal - measured on node 26.5.0:
 *
 *     process.kill(NaN, 0)           -> TypeError ERR_INVALID_ARG_TYPE
 *     process.kill(1e20, 0)          -> TypeError ERR_INVALID_ARG_TYPE
 *     process.kill(2147483648, 0)    -> TypeError ERR_INVALID_ARG_TYPE
 *     process.kill(2_147_483_647, 0) -> Error ESRCH
 *     process.kill(0, 0)             -> no throw, and it tests no process
 *
 * Every one of the first three was reaching the bare `catch` in the sweep below
 * and being read as "no such process", which is the deletion this rule exists to
 * stop. `MAX_PID` is exactly where node stops accepting a pid, so
 * `lo-evidence-2147483648` - all digits, and above any pid a kernel hands out -
 * is refused before the `kill` rather than answering a `TypeError` that reads as
 * a death certificate.
 *
 * `pid > 0` is load-bearing for the same reason, and its job is smaller than it
 * looks: `kill(0, 0)` does not throw, because to POSIX pid 0 means "the whole
 * process group" rather than "no such process", so a `lo-evidence-0` directory
 * would otherwise be read as a profile that is still in use. It is kept either
 * way - the sweep would `continue` on it - and what the guard buys is the honest
 * answer ("not ours") instead of a false one ("in use"), which is the whole
 * claim this predicate makes.
 */
export const profileOwnerPid = (name) => {
	const match = PROFILE_DIR_NAME.exec(name);
	if (match === null) return null;
	const pid = Number(match[1]);
	return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID ? pid : null;
};

/**
 * Remove Chrome profiles left by runs that never reached `teardown`.
 *
 * `teardown` covers a clean exit and the signals we trap, but not SIGKILL -
 * and this script is routinely run under `timeout`, which sends exactly that.
 * Each abandoned profile is about 180MB in the system temp directory, nothing
 * ever collects them, and a capture is slow enough that the runs mount up:
 * four of them had quietly taken 542MB by the time a machine ran out of disk
 * mid-capture and killed the process, leaving a fifth.
 *
 * Own directories are skipped by pid, so concurrent runs do not delete each
 * other's profile out from under them.
 *
 * The candidate test is `profileOwnerPid`, and that is a correction rather
 * than a flourish: this loop used to take any name starting with
 * `lo-evidence-`. That prefix is not specific enough to be a profile.
 * `evidence-manifest.test.mjs` USED TO build its synthetic evidence tree in the
 * same shared temp directory as `mkdtempSync(join(tmpdir(), "lo-evidence-manifest-"))`
 * - named deliberately, so that a leaked one is identifiable - which starts
 * with exactly that prefix.
 * `Number("manifest-XXXXXX")` is `NaN`, `process.kill(NaN, 0)` throws a
 * `TypeError`, and the bare `catch` below read a throw that was never about a
 * process as "no such process, so the profile is abandoned" and deleted a LIVE
 * tree out from under a test that was walking it. It presented as flakiness
 * rather than as a deletion - that file's six `countsMean` cells share one
 * module-scope scratch root, and the five of them that walk it fail together
 * with an `ENOENT` on it while the sixth returns early without touching the
 * tree (review round 1, F1) - which is the worst shape a bug in here can take
 * on a machine running several lanes at once.
 *
 * THE OTHER HALF OF THAT REPAIR IS ON THE FIXTURE'S SIDE, and it is why this
 * rule is no longer the only thing standing between that sweep and a live tree.
 * The fixture now lives under `lop-evidence-manifest-`, outside this prefix
 * entirely, and each of its cells builds and removes its own rather than
 * sharing one module-scope root. The reason it had to move rather than rely on
 * the rule below: a name rule protects a tree only from a deleter that CARRIES
 * it, and a machine running several checkouts has lanes whose `scripts/`
 * predates it - which is the shape the flake was measured in.
 *
 * What this does NOT close, in the same breath (review round 1): the `catch`
 * below still reads ANY throw from `kill` as "abandoned", so this narrows the
 * class of names that can reach it rather than making the throw unambiguous.
 * For a name that is now well-formed, only two throws are left: `ESRCH`, which
 * is the intended "gone, reap it", and `EPERM`, the decoded pid being alive and
 * owned by somebody else - and `EPERM` still converges on the deletion. That
 * second one is out of reach here for a structural reason rather than a lucky
 * one: `os.tmpdir()` is per-user, this loop walks only its own temp directory,
 * and a name in it was written by a process of this user, so the profile being
 * deleted cannot be a live one this user does not own. On a host with a SHARED
 * `/tmp` and a second user running this script it could be, and
 * `lo-evidence-1` is the measured demonstration that `EPERM` is an answer this
 * code path currently reads as a death certificate.
 *
 * The follow-up that would close it - reap only on `e.code === "ESRCH"`, and
 * warn or rethrow on anything else - is deliberately not bundled here: it
 * changes what a capture does with a live-but-unreadable profile, which is a
 * different decision from this fix and would want its own review rather than a
 * ride on this one.
 *
 * Exported for the same reason `clearSweptFrames` is: the name-to-pid rule and
 * the reap have to be exercisable against a synthetic temp root, without a
 * capture and without Chrome.
 */
export const sweepStaleProfiles = () => {
	const mine = `lo-evidence-${process.pid}`;
	for (const name of readdirSync(tmpdir())) {
		/*
		 * Only a name that decodes to the pid this script names its own profile
		 * after is a candidate for reaping. A name that does not decode is not a
		 * profile, so it is not this sweep's to delete.
		 */
		const pid = name === mine ? null : profileOwnerPid(name);
		if (pid === null) continue;
		try {
			// Signal 0 tests for the process without touching it.
			process.kill(pid, 0);
			continue; // still running, so the profile is in use
		} catch {
			// no such process, so the profile is abandoned
		}
		rmSync(join(tmpdir(), name), { recursive: true, force: true });
	}
};

/**
 * Refuse to capture while a Local Operator backend is listening.
 *
 * Several surfaces call the backend on load and photograph whatever comes
 * back. With nothing on the port they render the offline state, which is what
 * every committed frame shows and what a reader of this evidence set is
 * entitled to assume they are looking at. With a real server up they render
 * that server's replies instead, and the difference is silent: the capture
 * succeeds, the manifest is honest about the commit, and sixty frames quietly
 * become pictures of one machine's backend. That happened once, on the
 * `shell-app-shell/agents` surface across all twelve themes and three
 * viewports, and the only reason it was caught is that someone measured the
 * diff instead of assuming encoder noise.
 *
 * A capture is supposed to be a function of the tree. Fail loudly here rather
 * than let the environment leak into the record.
 */
const assertBackendDown = async () => {
	const url = `${BACKEND_ORIGIN}/health`;
	try {
		await fetch(url, { signal: AbortSignal.timeout(1500) });
	} catch (error) {
		/*
		 * Refused is the state we need, and it is unambiguous: nothing is
		 * listening, so the connection fails immediately.
		 *
		 * A timeout is not the same answer. It means either a server too busy
		 * to reply inside the window or a dropped packet, and this cannot tell
		 * which - so treating it as "absent" would let the one case the guard
		 * exists to catch walk straight through it. Refuse instead, and let
		 * whoever hit it say which it was.
		 */
		if (error?.name === "TimeoutError" || error?.name === "AbortError") {
			throw new Error(
				`Timed out checking for a backend on ${BACKEND_ORIGIN}. A slow server and an absent one look the same from here, and a capture taken against a live one silently rewrites frames. Confirm the port is free and re-run.`,
			);
		}
		return;
	}
	throw new Error(
		`A Local Operator backend is answering on ${BACKEND_ORIGIN}. Captured frames would show its replies instead of the offline state every committed frame depicts. Stop it and re-run.`,
	);
};

/**
 * The frame count a PARTIAL run declares.
 *
 * Exported so `scripts/evidence-manifest.test.mjs` can bind the shipped
 * expression instead of reimplementing it. Round 2 found the test reproducing
 * this arithmetic locally, which meant reverting this file to the absorbing
 * tree-derived version left all five tests green - coverage of a copy rather
 * than of the code (R7). `check-evidence.mjs` already exports `frames` for the
 * same reason.
 *
 * The count is a DECLARATION, never a measurement of the tree: the previous
 * total plus the frames this run wrote into directories that did not exist
 * before it. Deriving it from the tree - with the same walker and exclusion
 * list `check-evidence.mjs` compares it against - makes the comparison
 * unfalsifiable and absorbs stray undeclared directories (round 1, R2).
 *
 * The previous total is COERCED, and that is not defensive dressing: folds have
 * hand-resolved this field as a JSON string, and `"9718" + 4` is `"97184"` -
 * measured on the trace-label pass (2026-09-27), where the string form also
 * flipped `check-evidence.mjs`'s `typeof === "number"` gate to skipped, so the
 * drift was silent in both directions for as long as it existed. The same
 * coercion guards the `refreshedFrames` accumulation below, for the same
 * reason.
 */
export function partialFrameCount(previous, added) {
	return Number(previous.frames ?? 0) + added.length;
}

/**
 * The `added*` half of `partialCapture`, which describes the last pass that ADDED
 * frames rather than the one currently running.
 *
 * The distinction is not cosmetic. `addedAt`/`addedAtHead` answer "which commit
 * do I fetch to see the frames this story was added by", so a pass that added
 * none must leave them alone - and the writer used to stamp its OWN head there
 * unconditionally, which is how they rotted: the citation then named a commit
 * that had added nothing, and the next force-push orphaned that sha while
 * `check-evidence.mjs` reported the manifest clean because it did not read the
 * field at all (round 4, R4-1). The field is now checked for reachability, so
 * the remaining job is to stop lying about WHICH pass it names.
 *
 * Exported for the same reason as `partialFrameCount`: so
 * `scripts/evidence-manifest.test.mjs` binds this decision instead of
 * reimplementing it. Returning an empty object on a zero-add pass is what makes
 * the caller's `...previous.partialCapture` spread carry the earlier values
 * forward untouched.
 */
export function partialAddedFields(
	addedFrameCount,
	addedSurfaces,
	head,
	at = new Date().toISOString(),
) {
	return addedFrameCount > 0
		? {
				addedFrames: addedFrameCount,
				addedSurfaces,
				addedAt: at,
				addedAtHead: head,
			}
		: {};
}

/**
 * Every head the previous record names, as candidates for "is this run
 * continuing that pass?".
 *
 * A manifest names three of them and they are not interchangeable: `head` is
 * the commit its frames were captured at, `refreshedAtHead` the last run of the
 * pass it records, and `refreshedFromHead` where that pass started. A FOLD
 * re-spells them (see `partialPassContinues`), which is why the question below
 * has to be asked of all three rather than of the one the totals live beside.
 *
 * `head` is read from the record's top level rather than from `partialCapture`,
 * because that is where the writer puts it - and because a manifest that has
 * one but no `partialCapture` at all (a swept set) is still a record this
 * history may continue.
 */
export const partialPassHeads = (previous) =>
	[
		previous?.partialCapture?.refreshedAtHead,
		previous?.partialCapture?.refreshedFromHead,
		previous?.head,
	].filter((sha) => typeof sha === "string" && sha.length > 0);

/**
 * Whether a sha is `head` or an ancestor of it - the reachability test the pass
 * record is gated on.
 *
 * `git merge-base --is-ancestor` answers equality and ancestry in one call
 * (every commit is its own ancestor), and every failure mode - a non-zero exit,
 * an unresolvable sha, no repository to ask - is "not reachable", which is the
 * safe direction: a record this run cannot place in its own history is not one
 * it may continue.
 */
const reachableFrom = (sha, head) => {
	try {
		execFileSync("git", ["merge-base", "--is-ancestor", sha, head], {
			cwd: ROOT,
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
};

/**
 * Whether this run CONTINUES the pass the previous record describes, or starts
 * a new one - the decision every `partialCapture` total is spent behind.
 *
 * It used to be one question about one field: is the recorded
 * `refreshedAtHead` this head, or an ancestor of it? A FOLD breaks that
 * question, and a fold is every lane's daily cadence. Measured on the installer
 * lane (PR #555, whose manifest is the reproducer): the pass accumulated
 * honestly across its own commits - 8891 frames over 835 directories, then 8987
 * over 837 as the installer set was re-shot - and then `d9e9cd8f44` folded
 * `origin/main` in. The fold's manifest resolution took main's copy of the
 * block, so `refreshedAtHead` came to name `6173e6bcb6`, the tip of a `fix(chat)`
 * branch that is not on origin/main and NOT an ancestor of the fold. The pass's
 * next subset run read "not an ancestor", started fresh, and wrote 144 frames
 * over 17 directories where the pass's own record had 8987 over 837. Nothing
 * failed, and both `check-evidence.mjs` terms derive their denominators from the
 * fields the reset had just re-anchored: term 1 counts the committed frames
 * standing in the directories the NEW list names, which is 120 against the 144
 * claimed - it passes with 24 frames of margin - and term 2 measures the pass
 * against `refreshedFromHead`, which the same reset had moved to the run's own
 * head, so it compares 144 with 144 and sits exactly on its boundary. Both are
 * re-derived, live, from the manifest the fold already corrupted. A gate that
 * measures a record against itself cannot see the record replaced.
 *
 * `refreshedFromHead` is what survives that fold, and by construction: it is the
 * pass's START, carried across commits for the multi-commit case by the same
 * branch of this decision, and a fold does not rewrite it when it belongs to the
 * merged-in side. So the record is this lineage's when ANY head it names is
 * reachable from `head` - the manifest's own capture head included, since a
 * manifest whose frames were taken in this history is one this run may
 * continue. Only a record with NO reachable head is another branch's, and only
 * that one starts fresh.
 *
 * The trade, stated because it is real: a record from an unrelated branch now
 * inherits the earlier totals instead of discarding them, which makes the claim
 * LARGER than this run. That is the direction the gate is one-sided in on
 * purpose ("the claim may legitimately EXCEED it", `check-evidence.mjs`), and it
 * is bounded - the citation check still refuses a `head`/`refreshedAtHead` that
 * is not an ancestor of HEAD - whereas the loss it replaces is unbounded and
 * silent. A rewrite that leaves NOTHING reachable (a rebase of the whole pass)
 * still resets, and that remains the honest answer: no sha in the record is one
 * this tree carries.
 *
 * Exported like `partialFrameCount` and `partialAddedFields`, for the same
 * reason: the decision lives in a test-bound function rather than inline in
 * `main()`, which no CI workflow runs.
 */
export function partialPassContinues(
	previous,
	head,
	reachable = reachableFrom,
) {
	return partialPassHeads(previous).some(
		(sha) => sha === head || reachable(sha, head),
	);
}

/**
 * The `partialCapture` half of the manifest: the record already on disk, merged
 * with this run.
 *
 * The counts are the PASS's; the citation is this pass's only if it added
 * something. `partialAddedFields` is the rule for the second (round 4, R4-1): it
 * returns `{}` on a zero-add pass, so the earlier citation survives the
 * `...previous.partialCapture` spread untouched instead of being repointed at a
 * commit that had added nothing. Only its two citation fields are taken here -
 * the counts are `totals` below, which accumulate across this pass's commits.
 * The verdict keys on `addedFrameCount`, THIS run's additions: keying it on the
 * accumulated total would let a later commit of the same pass re-stamp the
 * citation for an earlier commit's frames.
 *
 * A pass that added nothing leaves the WHOLE added-pass record alone, counts
 * included. `addedFrames`/`addedSurfaces` describe the last pass that ADDED
 * frames, so a zero-add run that reset them to 0/[] would contradict the
 * citation written beside them - the incoherence round 4 R4-1 named, one field
 * along from the one it fixed. `continues` decides whether this pass's own
 * additions accumulate onto the previous ones.
 *
 * `refreshedFromHead` is where the pass STARTED, so the gate can measure the
 * whole round rather than its last commit. It is held across runs while the
 * total accumulates and re-anchored to the current head when a fresh pass
 * begins.
 */
export function partialCaptureRecord({
	previous,
	head,
	captured,
	storyDirs,
	themes,
	addedFrameCount,
	addedSurfaces,
	reachable = reachableFrom,
}) {
	const continues = partialPassContinues(previous, head, reachable);
	const priorStories = continues
		? (previous.partialCapture?.refreshedStories ?? [])
		: [];
	const priorThemes = continues
		? (previous.partialCapture?.refreshedThemes ?? [])
		: [];
	const priorSurfaces = continues
		? (previous.partialCapture?.addedSurfaces ?? [])
		: [];
	const added = partialAddedFields(addedFrameCount, addedSurfaces, head);
	const totals =
		added.addedFrames === undefined
			? {}
			: {
					addedFrames:
						(continues ? (previous.partialCapture?.addedFrames ?? 0) : 0) +
						addedFrameCount,
					addedSurfaces: [
						...new Set([...(continues ? priorSurfaces : []), ...addedSurfaces]),
					],
				};
	const citationFields =
		added.addedFrames === undefined
			? {}
			: { addedAt: added.addedAt, addedAtHead: added.addedAtHead };
	return {
		refreshedFromHead: continues
			? (previous.partialCapture?.refreshedFromHead ??
				previous.partialCapture?.refreshedAtHead ??
				head)
			: head,
		refreshedFrames:
			(continues ? Number(previous.partialCapture?.refreshedFrames ?? 0) : 0) +
			captured,
		refreshedStories: [...new Set([...priorStories, ...storyDirs])],
		refreshedThemes: [...new Set([...priorThemes, ...themes])],
		...totals,
		...citationFields,
	};
}

const main = async () => {
	/*
	 * The frame timezone, pinned before this run spawns anything and never at
	 * module scope: `evidence-tz.mjs` carries why a pin rather than a default,
	 * and why it must beat an ambient `TZ=` instead of deferring to it. Tests
	 * import this file, so the pin lives here - an import that re-zoned its
	 * importer would be a side effect nobody asked for. The reading taken first
	 * is what this process would otherwise have used, and the line below names
	 * both so the log says what was overridden.
	 */
	const ambientTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	process.env.TZ = EVIDENCE_TZ;
	console.log(
		`capture-evidence: frame timezone pinned to ${EVIDENCE_TZ} (ambient TZ=${ambientTz})`,
	);

	sweepStaleProfiles();
	if (!ALLOW_BACKEND) await assertBackendDown();

	dataDir = join(tmpdir(), `lo-evidence-${process.pid}`);
	mkdirSync(dataDir, { recursive: true });

	chrome = spawn(
		CHROME,
		withMockKeychain([
			"--headless=new",
			"--no-sandbox",
			"--disable-gpu",
			"--hide-scrollbars",
			`--user-data-dir=${dataDir}`,
			"--remote-debugging-port=0",
			"about:blank",
		]),
		/*
		 * The pinned env passed EXPLICITLY rather than left to inheritance. Same
		 * result either way (the pin at the head of main() re-zoned this process
		 * first), but the env Chrome gets is decided where a reader is looking,
		 * and `pinnedEvidenceEnv` is what makes it beat an ambient `TZ=` (see
		 * `evidence-tz.mjs`).
		 */
		{ env: pinnedEvidenceEnv(process.env) },
	);

	// Chrome prints the DevTools websocket on stderr.
	const wsUrl = await new Promise((resolve, reject) => {
		let buf = "";
		const t = setTimeout(
			() => reject(new Error("Chrome did not report a debug port")),
			30_000,
		);
		chrome.stderr.on("data", (d) => {
			buf += d.toString();
			const m = buf.match(DEBUG_PORT_LINE);
			if (m) {
				clearTimeout(t);
				resolve(m[1]);
			}
		});
		chrome.on("exit", (code) =>
			reject(new Error(`Chrome exited early (${code})`)),
		);
	});

	/* The debug port is chosen by Chrome (port 0), so derive the HTTP origin
	   from the websocket URL's own authority rather than assuming a port. */
	const { host } = new URL(wsUrl);
	const list = await fetch(`http://${host}/json`).then((r) => r.json());
	const target = list.find((t) => t.type === "page");
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", reject, { once: true });
	});
	const cdp = new Cdp(ws);

	await cdp.send("Page.enable");
	await cdp.send("Network.enable");
	/*
	 * `Runtime.enable` is here for the EVENTS rather than for `Runtime.evaluate`,
	 * which works without it: the play guard below reads the console, and the
	 * console is only delivered once this domain is on.
	 */
	await cdp.send("Runtime.enable");

	/*
	 * Every id in STORIES must exist before a single frame is taken.
	 *
	 * Storybook answers an unknown id with a rendered "not found" view rather
	 * than an error, and that view leaves the previous document's theme on the
	 * element - so a typo in an id surfaced as a confusing theme-mismatch
	 * failure on the FOLLOWING theme, pointing at the story system instead of
	 * at the id. Three ids in this list were wrong (they had been derived from
	 * a fixture filename rather than the story's own title) and this is what
	 * that cost. Checking the manifest first names the bad id directly.
	 */
	/*
	 * The directory an entry writes, read the same way the manifest's own
	 * `refreshedStories` list reads it: the entry's `dir`, or the story's leaf.
	 */
	const dirOf = ([id, , , entryOptions]) => {
		const cut = id.indexOf("--");
		return entryOptions?.dir ?? (cut === -1 ? id : id.slice(cut + 2));
	};
	const stories = STORIES.filter(
		(entry) =>
			(!ONLY || entry[0].includes(ONLY)) &&
			(!DIR_FILTER || DIR_FILTER.includes(dirOf(entry))),
	);
	if (stories.length === 0) {
		throw new Error(
			`--only=${ONLY ?? ""} --dirs=${DIR_FILTER?.join(",") ?? ""} matched no story`,
		);
	}
	const wanted = DIR_FILTER ? new Set(DIR_FILTER) : null;
	if (wanted) {
		const matched = new Set(stories.map(dirOf));
		const missing = [...wanted].filter((dir) => !matched.has(dir));
		if (missing.length > 0) {
			throw new Error(`--dirs matched no entry for: ${missing.join(", ")}`);
		}
	}
	/*
	 * A narrowed run may reach past the sweep's list (see the flag block at the
	 * top of this file) — and then the ids have to be real ones, because the id
	 * becomes both the `args=theme:` the preview reads and the frame's file
	 * name. A full sweep still intersects with the list, so an id the sweep does
	 * not carry cannot widen it.
	 */
	const unknownPalettes = (THEME_FILTER ?? []).filter(
		(id) => !PALETTE_IDS.has(id),
	);
	if (ONLY && unknownPalettes.length > 0) {
		throw new Error(
			`unknown theme id(s): ${unknownPalettes.join(", ")}. The ids are the \`id\` fields in src/renderer/src/shared/themes/palettes/.`,
		);
	}
	const themes = THEME_FILTER
		? ONLY
			? THEME_FILTER.filter((id) => PALETTE_IDS.has(id))
			: THEMES.filter((t) => THEME_FILTER.includes(t))
		: THEMES;
	if (themes.length === 0) throw new Error("--themes matched no palette");

	const index = await fetch(`${ORIGIN}/index.json`).then((r) => r.json());
	const known = new Set(Object.keys(index.entries ?? {}));
	// Checked against the ids this run will actually visit. A narrowed refresh
	// must not be blocked by a bad id in a story it is not capturing — that is a
	// real defect in the list, but it belongs to the sweep that would take it.
	const unknown = [...new Set(stories.map(([id]) => id))].filter(
		(id) => !known.has(id),
	);
	if (unknown.length > 0) {
		throw new Error(
			`unknown story id(s): ${unknown.join(", ")}. ` +
				`Check ${ORIGIN}/index.json for the real ids.`,
		);
	}
	/*
	 * A FULL SWEEP WIPES BEFORE IT CAPTURES, and the run that dies mid-flight takes
	 * the committed set with it. Measured on 2026-09-18 in this worktree, not
	 * inferred, because the trap is invisible from the flags:
	 *
	 *   - this call is in the NON-partial branch and runs BEFORE the story loop, and
	 *     it spares only paths under a declared supplementary set;
	 *   - there is exactly one try/catch, the top-level one at the foot of this
	 *     file, and no per-story catch - so a throw anywhere ends the run with the
	 *     wiped tree left on disk;
	 *   - `shell-app-shell--settings-appearance` (STORIES row 366 of 612) sets
	 *     `documentElement.dataset.capturePending` and clears it only once the
	 *     settings page renders the Appearance section container
	 *     (`[data-tour-tag="settings-appearance-section"]`) and the story has
	 *     scrolled it to the top of the viewport. On the measured date it
	 *     anchored instead on the section's switch, which the offline page never
	 *     rendered, so the readiness probe threw at its 60s bound and the sweep
	 *     ENDED there; the anchor is the section now (PR #1983), but a stub that
	 *     never mounts the section still strands the shutter the same way. The
	 *     repository's own measurement of that state is in
	 *     `docs/evidence/manifest.json` under `keycapsCapture.blocked`:
	 *     `{"drawn":false,"counted":88,"pending":true}`.
	 *
	 * So a bare `node scripts/capture-evidence.mjs` at this head deletes the frames
	 * of the 245 rows after that one and exits with NO manifest written - which
	 * leaves `frames` on disk disagreeing with the manifest and takes
	 * `pnpm check-evidence` down for every session on the machine, not only for the
	 * branch that ran it. Narrow the run instead: `--only=<surface>--` once per
	 * surface is append mode, nothing is deleted, and it reaches every row except
	 * that one and the row behind it (whose every substring it shares).
	 */
	// A narrowed run refreshes named frames in place and must not wipe the
	// rest of the tree. A full sweep still must not take the supplementary
	// sets with it — those are live-app captures this script cannot re-derive
	// (`clearSweptFrames` is the preservation rule, not a plain `rmSync`).
	/** Every frame this run wrote, and whether it was already on disk. */
	const writtenFrames = [];
	const supplementary = PARTIAL
		? (() => {
				try {
					return (
						JSON.parse(
							readFileSync(join(MANIFEST_DIR, "manifest.json"), "utf8"),
						).supplementary ?? []
					);
				} catch {
					return [];
				}
			})()
		: clearSweptFrames(OUT);

	/* zustand persist key for the UI preferences store. */
	const PREFS_KEY = "ui-preferences-storage";
	/*
	 * THE DRAFT STORE IS CLEARED FOR EVERY FRAME, and this is a correctness rule
	 * rather than tidiness. `conversation-input-store` is zustand's `persist`, so
	 * it outlives the document — and the credential stories TYPE into a composer
	 * keyed `story`, one of them (the Esc restore) leaving a live canary in the
	 * persisted draft on purpose. The NEXT story that mounts a composer for the
	 * same conversation therefore restored that canary and was photographed
	 * holding it: six states, seventy-two frames, beginning with
	 * `interrupt-left-work-running`, all of them pictures of a composer the story
	 * never asked for (design round 2, D1). The mechanism is §6's own decision to
	 * persist the Esc-restored characters, so the fix is not a code change: each
	 * frame now starts from the draft state its own story declares, the same way
	 * each frame already starts from its own theme.
	 *
	 * Nothing is lost by it: a story that needs a draft seeds one itself, in its
	 * own play function (the composer-band and quote stories do exactly that,
	 * after this script has run), which is the only honest way to photograph a
	 * restored draft anyway.
	 */
	const DRAFT_KEY = "conversation-input-store";
	/*
	 * THE SECTION DISCLOSURES, WHEN AN ENTRY ASKS FOR THEM TO BE CLEARED
	 * (design re-check, issue #765).
	 *
	 * WHY AN OPT-IN RATHER THAN ALWAYS. `chat-sidebar-disclosures` is written by
	 * every chevron press and survives the navigation to the next frame, so a
	 * sequence that ENDS on the close edge (the section collapsed) leaves the NEXT
	 * frame - and the NEXT THEME of the same entry, because an entry is re-run per
	 * palette - loading into a section that is already shut. The capture then
	 * photographs a state the entry did not ask for, and the run either refuses the
	 * frame or, worse, files one (measured on this lane: `cap/collapsed` and the two
	 * query-press frames could not be taken in both palettes at all, and round 1
	 * dropped the collapsed still for exactly this reason). The stories that mount
	 * this sidebar and need it open reset the key themselves for the same reason.
	 *
	 * IT IS NOT GLOBAL because a frame whose CLAIM IS the persisted disclosure
	 * (the sidebar view-menu states) must keep inheriting it; only the entries that
	 * declare `resetDisclosures` get the clear, and they get it on every document,
	 * before app code, so the entry's frame is a function of the story rather than
	 * of whichever entry ran before it.
	 */
	const DISCLOSURES_KEY = "chat-sidebar-disclosures";
	let seedScript = null;
	let captured = 0;
	for (const [story, width, height, options = {}] of stories) {
		for (const theme of themes) {
			/*
			 * `prefers-reduced-motion` is a VIEWPORT state rather than a story
			 * state: the app's own cap is a media block in `styles/index.css`, so a
			 * frame that faked the reduced style would be evidence about the fake.
			 * Reset for every story, so one reduced-motion frame cannot leak its
			 * media feature into the frames captured after it.
			 */
			await cdp.send("Emulation.setEmulatedMedia", {
				features: options?.reducedMotion
					? [{ name: "prefers-reduced-motion", value: "reduce" }]
					: [],
			});
			/*
			 * THE HOVER-LESS ARM IS A TOUCH RENDERER, and this is the lever that
			 * reaches it (design round 2 on #1002, D1).
			 *
			 * WHY AN ARM IS NEEDED AT ALL: `message-actions.ts` reveals the action
			 * row with `opacity-0 … group-hover:opacity-100 …
			 * [@media(hover:none)]:opacity-100`, so in a renderer that CAN hover the
			 * row is absent from every pointer-less frame - and nine of
			 * `chat-canonical-message-actions`'s states exist to show the row in its
			 * context. The arm is the app's own: a reader whose primary input cannot
			 * hover gets the row unconditionally, which is why the arrival animation
			 * beside it is gated on `hover: hover` (`styles/index.css`).
			 *
			 * WHY TOUCH EMULATION RATHER THAN A MEDIA OVERRIDE, measured rather than
			 * assumed (2026-10-02, Chrome 154.0.8037.93):
			 * `Emulation.setEmulatedMedia` ACCEPTS `{name:"hover", value:"none"}`
			 * without an error and ignores it - `matchMedia("(hover: none)")` stays
			 * `false` - and every `--blink-settings=primaryHoverType=…` spelling tried
			 * either left it false or made BOTH `hover` and `hover: hover` false.
			 * `Emulation.setTouchEmulationEnabled({ enabled: true, maxTouchPoints: 1 })`
			 * is the one that moves it: the same probe then reads
			 * `true,false,true,1` for `(hover: none)`, `(hover: hover)`,
			 * `(pointer: coarse)` and `navigator.maxTouchPoints`.
			 *
			 * It is sent for EVERY entry, on or off, for the reason the media call
			 * above is: a leak would silently arm the next frame's arm. The
			 * interaction states leave it OFF - their subject is a real pointer or a
			 * real keyboard, and Tailwind's `hover:` variant is itself gated on
			 * `hover: hover`, so a touch frame could not show the hover ground at all.
			 */
			await cdp.send("Emulation.setTouchEmulationEnabled", {
				enabled: Boolean(options?.touch),
				...(options?.touch ? { maxTouchPoints: 1 } : {}),
			});
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: 1,
				mobile: false,
			});
			/*
			 * A headless page is never the focused window, so `:focus` styling
			 * paints and `:focus-visible` does not, and anything a story focuses
			 * programmatically renders as if nothing were focused at all. The
			 * `code-focused` frames were byte-identical to `code` for exactly
			 * this reason. Focus emulation makes the page believe it has the
			 * window, which is what a user's screen actually looks like.
			 */
			await cdp.send("Emulation.setFocusEmulationEnabled", {
				enabled: true,
			});
			/*
			 * The theme is driven ONLY by the story arg.
			 *
			 * `.storybook/preview.tsx` wraps every story in one frame that reads
			 * `args.theme` and moves all three halves of the bridge together:
			 * the MUI theme object through context (MUI bakes palette values
			 * into Emotion classes as literal hexes when `createBaseTheme` runs,
			 * so it needs the object, not an attribute), `data-theme` plus the
			 * `dark` class on the document element for the Tailwind role
			 * utilities, and the preferences store for the components that read
			 * the palette from there. The arg is declared at preview level, so
			 * every story has it and none can ignore it.
			 *
			 * This used to be three mechanisms at once — seeding
			 * `ui-preferences-storage` before load, passing the arg, then poking
			 * `data-theme` and `dark` afterwards — because only eight of the
			 * fifteen story files implemented a theme decorator and the other
			 * seven rendered the default palette whatever was asked for. Two of
			 * those three could disagree, and did: the hardcoded light-theme
			 * list used by the last step had `dune` (a dark palette) in it and
			 * was missing `iceberg` (a light one), so every Dune and Iceberg
			 * frame was captured with the wrong `dark` class. One source cannot
			 * disagree with itself.
			 */
			await cdp.send("Page.navigate", { url: "about:blank" });
			await sleep(150);

			/*
			 * Seed the persisted preferences store before any app script runs.
			 *
			 * The theme arg drives the preview frame, but `useUiPreferencesStore`
			 * is a zustand store persisted to localStorage, and localStorage
			 * outlives the document. Components that read the theme from the
			 * store rather than from `data-theme` therefore rehydrated to
			 * whatever the previous frame left behind - the canvas surface stayed
			 * on the first theme captured while the attribute said otherwise, so
			 * every canvas frame after the first would have been named for a
			 * theme it was not showing.
			 *
			 * This runs on every new document, before app code, so the store's
			 * rehydration and the arg agree from the first paint instead of
			 * racing. It is re-registered per frame because the payload carries
			 * the theme.
			 */
			if (seedScript) {
				await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
					identifier: seedScript,
				});
			}
			({ identifier: seedScript } = await cdp.send(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					// Folded: main's `prefs` spread (its own run needs it) with this
					// branch's `resetDisclosures` tail, so neither side's seed is dropped.
					source: `try { localStorage.setItem(${JSON.stringify(PREFS_KEY)}, JSON.stringify({ state: ${JSON.stringify({ themeName: theme, ...(options?.prefs ?? {}) })}, version: 0 })); localStorage.removeItem(${JSON.stringify(DRAFT_KEY)});${options?.resetDisclosures ? ` localStorage.removeItem(${JSON.stringify(DISCLOSURES_KEY)});` : ""} } catch {}`,
				},
			));

			/*
			 * PARK THE POINTER, then load the story.
			 *
			 * A `{ hover }` entry leaves the pointer where it stopped, and the pointer
			 * outlives the document: the next story loads with the pointer already
			 * inside whatever sits at those coordinates, so a TOOLTIP can open on a
			 * frame that never asked for one - and, worse, only sometimes, because the
			 * tooltip opens on a delay. Measured rather than theorised: the row's
			 * `degraded-daemon` frame came back with two different hashes on two runs of
			 * the same tree, and the `value-hover` entry the settings surface ends on
			 * was the only difference between them.
			 *
			 * The bottom-right corner of the requested viewport is empty in every
			 * story this file captures, and moving there before the navigation is what
			 * makes a frame a function of its own story rather than of the previous
			 * one.
			 */
			await cdp.send("Input.dispatchMouseEvent", {
				type: "mouseMoved",
				x: width - 2,
				y: height - 2,
				button: "none",
				buttons: 0,
				clickCount: 0,
				modifiers: 0,
				pointerType: "mouse",
			});

			/*
			 * The console buffer is per STORY, cleared here rather than read with a
			 * timestamp filter, because everything before this line belongs to the
			 * previous document. See the pre-shutter play guard for what it is for.
			 */
			cdp.events.length = 0;

			await cdp.send("Page.navigate", {
				/*
				 * `glass: true` on a row asks the preview for the window glass through its
				 * own documented arg (`.storybook/preview.tsx`, `?args=glass:on`), so a
				 * frame claiming "translucency on" is painted under it rather than flat.
				 */
				url: `${ORIGIN}/iframe.html?id=${story}&viewMode=story&args=theme:${theme}${options?.glass ? ";glass:on" : ""}`,
			});
			await sleep(900);

			/* Assert the frame really is the theme this file is about to be
			   named after, rather than trusting the navigation. A mis-named
			   evidence file is worse than a missing one.

			   Polled rather than read once: the theme is applied by a decorator
			   effect, and a heavy story - the canvas mounts ag-grid and
			   CodeMirror - can still be mounting when a single read lands. A
			   fixed sleep long enough for the slowest story would be paid by
			   all 372 frames, so wait for the condition instead of for a
			   duration. The throw still fires if it never becomes true.

			   The budget is THEME_SETTLE_MS (10 s shipped, `--theme-settle-ms`
			   or its env var to raise it on a loaded machine - see that
			   constant for the 72.1 s measurement that made it a knob). */
			let applied = "";
			const settleAttempts = Math.ceil(THEME_SETTLE_MS / THEME_SETTLE_POLL_MS);
			for (let attempt = 0; attempt < settleAttempts; attempt++) {
				const { result } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: "document.documentElement.dataset.theme || ''",
				});
				applied = result.value;
				if (applied === theme) break;
				await sleep(THEME_SETTLE_POLL_MS);
			}
			if (applied !== theme) {
				throw new Error(
					`${story} @ ${theme}: document carries theme "${applied}" after ${THEME_SETTLE_MS / 1000}s`,
				);
			}

			/*
			 * Settle animations before the shutter.
			 *
			 * Entrance fades are real product behaviour, but a screenshot taken
			 * mid-fade records a half-opacity paragraph and reads as a contrast
			 * defect — which cost a full review cycle here. Removing the
			 * animation outright (rather than pausing it) is safe precisely
			 * because the system requires every animated element's RESTING state
			 * to be the visible one: `animation: none` drops the element back to
			 * its own `opacity: 1`. If this ever leaves something invisible, the
			 * animation was violating that rule and the evidence should show it.
			 */
			/*
			 * `caret-color: transparent` rides along for a different reason. The
			 * caret is not an animation, so `animation: none` never touched it:
			 * it is a blink the engine owns, on a phase this rig cannot observe
			 * or wait out, in any input that holds focus. So a frame recorded
			 * whichever half of the cycle the screenshot happened to land in,
			 * and two of the twelve edit-prompt frames carried a caret while
			 * ten did not - identical source, different pictures, churning on
			 * every recapture and burning a review round to identify.
			 *
			 * Hiding it costs nothing: the caret says the input has focus, and
			 * the focus ring already says that in a frame nobody is typing in.
			 */
			/*
			 * `{ liveMotion: true }` is the ONE exception to that rule, and it exists
			 * because two of this repository's claims are about motion itself: the
			 * composer's running-state mark spins (`motion-safe:animate-spin`), and the
			 * setup window's rail turns (`animate-install-turn`), and with the blanket
			 * override above no pair of frames can ever show either - two shutters of
			 * one story are byte-identical by construction. A tuple that asks for live
			 * motion therefore gets no ANIMATION override, and the tuples that take it
			 * differ in the phase the hold pins each mark to: same story, same theme,
			 * same rig, half a turn apart. The SELECTOR is the one part they cannot
			 * share: `motionSelector` names the elements whose animation is the
			 * subject, defaulting to the composer's row-scoped mark.
			 *
			 * TRANSITIONS ARE STILL FROZEN in that branch, and every OTHER animation
			 * is finished before the shutter, because dropping the blanket override
			 * dropped both controls: a transition or an entrance fade still in flight
			 * in one of the two frames is a second difference that no hold pins and no
			 * document declares. (Measured afterwards: freezing them changed no pixel
			 * of the pair, so nothing was in flight - the controls are prophylaxis, and
			 * the field round 3's M1' found outside the marks turned out to be the
			 * lossy encoder's response to a differing input: the same two phases
			 * captured losslessly differ in 220/228 pixels and all of them are in the
			 * marks.)
			 *
			 * It is deliberately not a general option: every other frame here WANTS the
			 * settled state (a half-faded paragraph reads as a contrast defect, and the
			 * caret blink cost a review round). A tuple that sets this is asserting "the
			 * motion is the subject", and its README entry has to say what the pair
			 * proves and what it does not.
			 */
			/*
			 * The phase hold, READ BACK - and read back AGAIN at the shutter.
			 *
			 * The hold is applied through the Web Animations API, and a re-render
			 * between the injection and the shutter would start a FRESH animation and
			 * quietly turn the pair back into a sampled one; the first version of this
			 * check ran once, several DOM reads and a rAF pair before the shutter
			 * (round 3's M1'). One function with two call sites, so the two checks
			 * cannot drift, and the failure says which one fired.
			 */
			/*
			 * The element(s) whose animation is the subject, per tuple: the
			 * composer's mark is found through its row and its `motion-safe:animate-spin`
			 * token, the setup window's through `animate-install-turn` (design round 2,
			 * D9 - the rail's second position had no frame a reviewer could check). The
			 * default keeps the composer's selector so its two tuples read exactly as
			 * they did, and the same value is checked in both places below.
			 */
			const motionSelector =
				options?.motionSelector ??
				'[data-composer-status-row] [class~="motion-safe:animate-spin"]';
			const assertPhaseHeld = async (when) => {
				if (!options?.liveMotion || typeof options?.phaseMs !== "number") {
					return;
				}
				const { result } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const marks = [
							...document.querySelectorAll(${JSON.stringify(motionSelector)}),
						];
						if (marks.length === 0) return 'no-mark';
						const animations = marks.flatMap((mark) => mark.getAnimations());
						if (animations.length === 0) return 'no-animation';
						return animations
							.map((a) => a.playState + '@' + a.currentTime)
							.join(' , ');
					})()`,
				});
				const held = String(result.value);
				const wanted = `paused@${options.phaseMs}`;
				if (held.split(" , ").some((entry) => entry !== wanted)) {
					throw new Error(
						`${story} @ ${theme}: liveMotion with phaseMs=${options.phaseMs} does not hold ${when} (${held}, wanted ${wanted}). The mark is found by the selector the tuple declares - ${motionSelector} - and held through the Web Animations API, because a hold that quietly matches nothing turns this pair back into a sampled one.`,
					);
				}
			};
			if (!options?.liveMotion) {
				/*
				 * `*:not(textarea)` on the caret, and the exception is the whole point of
				 * the composer's frames: the field there keeps its OWN caret so the
				 * capture can read it, which is how the highlight's caret guard is
				 * measured at all (the mirror paints over a transparent textarea, so
				 * "the caret is still the app's" is a claim about a colour that a
				 * blanket `caret-color: transparent` would have answered for us).
				 * A field that cannot be typed into is not what these frames are of.
				 */
				await cdp.send("Runtime.evaluate", {
					expression: `(() => {
						const s = document.createElement("style");
						s.textContent = "*,*::before,*::after{animation:none !important;transition:none !important}*:not(textarea){caret-color:transparent !important}";
						document.head.appendChild(s);
					})()`,
				});
			}
			await sleep(120);
			/* Assert the capture is of a rendered story, not Storybook's own
			   error page. A screenshot of "Configuration validation failed" is
			   indistinguishable from a real frame in a directory listing, and a
			   whole evidence set was once captured that way.

			   Emptiness is measured in ELEMENTS, not characters. A text-length
			   threshold rejected the inline-edit story, which is legitimately
			   almost wordless - a textarea whose prompt lives in a placeholder,
			   and icon buttons. Placeholders are not innerText. An unrendered
			   story has no elements; an error page has plenty of text, which is
			   what the pattern test above is for. */
			const { result: sane } = await cdp.send("Runtime.evaluate", {
				returnByValue: true,
				expression: `(() => {
					const t = document.body.innerText || "";
					if (/Configuration validation failed|no stories|Story not found/i.test(t)) return "storybook-error";
					/* Count from body, not from #storybook-root: dialogs, sheets
					   and the command palette render through a portal appended to
					   body, so a root-only count reports a fully rendered modal as
					   empty. */
					if (document.body.querySelectorAll("*").length < 8) return "empty";
					return "ok";
				})()`,
			});
			if (sane.value !== "ok") {
				throw new Error(
					`${story} @ ${theme}: story did not render (${sane.value})`,
				);
			}
			/*
			 * Wait for Storybook to finish preparing the story.
			 *
			 * Its spinner renders on a white page INSIDE an already-themed
			 * document, because the theme decorator sets the ground before the
			 * story mounts. Every other check here - theme attribute, element
			 * count, body background - therefore passes while the visible page
			 * is a spinner, which is how a frame of nothing shipped twice in a
			 * set of 396. It is intermittent, so a retry would only hide it.
			 *
			 * Measured by height, not presence: Storybook leaves all four
			 * wrappers in the DOM permanently and toggles display, so a
			 * presence test never clears and every story times out.
			 *
			 * This waits only for the loader to go. Whether what replaced it is
			 * a picture of the app is a separate question, and `check-evidence`
			 * answers it against the written file - which is also the version
			 * that tolerates a legitimate scrim over a modal, something no
			 * equality test on a ground colour can do.
			 */
			/*
			 * A REAL POINTER PRESS, for the frames whose claim is the state a MOUSE
			 * user gets — and it runs BEFORE the readiness probe, unlike the other
			 * interactions.
			 *
			 * Why the order matters: the probe is what enforces a story's
			 * `data-capture-pending` latch, so a press that produces the state the
			 * latch waits for has to happen first or the two deadlock — a story that
			 * holds the shutter until the EXPANDED picture decodes can never clear it
			 * while nothing has pressed the picture. Hover, selection and key presses
			 * stay after the probe because they change how an already-ready state
			 * looks; a press here is part of ARRIVING at the state, which is why the
			 * element lookup below waits for the selector instead of demanding it.
			 *
			 * `press: <selector>` moves the pointer to the element's centre and sends
			 * `mousePressed` + `mouseReleased` there, so the click arrives through the
			 * input pipeline rather than through a script call. That distinction is the
			 * whole reason this exists (design round 2, D2-4): a programmatic
			 * `element.click()` is treated as keyboard-ish by Blink for
			 * `:focus-visible`, so an overlay opened that way photographs the close
			 * button wearing a focus ring a mouse user never sees. Every overlay frame
			 * in the image-expand set used to carry one; the five press-reachable
			 * tuples press instead. A selector that matches nothing THROWS, for the
			 * same reason `hover`'s does: a rig that cannot find its target must fail
			 * rather than photograph the resting state under a name that claims
			 * otherwise.
			 *
			 * `pressSettleMs` is for a target whose open state is animated; the
			 * stories' own `data-capture-pending` latch is what holds the shutter until
			 * the overlay's picture has decoded, which is a different job.
			 */
			/**
			 * One pointer move, through the same input pipeline the hover above uses.
			 *
			 * Hoisted because two options below need it more than once - the chain and
			 * the press - so a second copy of the dispatch (with its own opinion about
			 * `modifiers`/`buttons`) cannot drift from this one.
			 */
			/**
			 * Evaluate until the expression answers something, or fail after a bounded wait.
			 *
			 * WHY A WAIT AND NOT A THROW. `press` has always retried (`for (let i = 0; i
			 * < 100 && !target.value; i++)`); the moves did not, so a story that had not
			 * finished painting - which is the normal shape on a loaded machine - ended
			 * the whole sweep with "the selector matched nothing". Measured 2026-09-17 at
			 * load ~200: `hover-same-turn-second-link` failed on a selector that four
			 * earlier entries in the SAME run had already matched, i.e. the story was
			 * simply not painted yet. A frame that cannot be taken is worth ten seconds
			 * before it is worth a failed sweep, and the message still names the
			 * selector when the wait runs out.
			 */
			const evaluateUntil = async (expression, what) => {
				for (let attempt = 0; attempt < 50; attempt++) {
					const { result } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression,
					});
					if (result.value) return result.value;
					await sleep(200);
				}
				throw new Error(
					`${story} @ ${theme}: ${what} matched nothing after 10s`,
				);
			};

			const movePointerTo = async (selector, what) => {
				const target = {
					value: await evaluateUntil(
						`(() => {
						const el = document.querySelector(${JSON.stringify(selector)});
						if (!el) return null;
						const r = el.getBoundingClientRect();
						return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
					})()`,
						`the ${what} selector \`${selector}\``,
					),
				};
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: target.value.x,
					y: target.value.y,
					button: "none",
					buttons: 0,
					clickCount: 0,
					modifiers: 0,
					pointerType: "mouse",
				});
				return target.value;
			};

			/*
			 * A POINTER ON A TEXT RUN, for the frame whose claim is the turn's own
			 * PROSE rather than a link inside it.
			 *
			 * No selector can name a text node, and the paragraph holding the run holds
			 * links too - so hovering the paragraph's own centre would photograph a
			 * link's toolbar under a name that says prose. `hoverText` finds the FIRST
			 * text node containing the substring that is not inside an anchor or a
			 * button, builds a `Range` over it and hovers the middle of its first line
			 * box, which is what a reader's pointer does. A substring that matches
			 * nothing outside a link THROWS rather than photographing the resting state
			 * under a hovered name.
			 */
			if (options?.hoverText) {
				const target = {
					value: await evaluateUntil(
						`(() => {
						const wanted = ${JSON.stringify(options.hoverText)};
						const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
						for (let node = walker.nextNode(); node; node = walker.nextNode()) {
							const at = node.data.indexOf(wanted);
							if (at === -1) continue;
							if (node.parentElement?.closest("a,button")) continue;
							const range = document.createRange();
							range.setStart(node, at);
							range.setEnd(node, at + wanted.length);
							const rect = range.getClientRects()[0];
							if (!rect) continue;
							return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
						}
						return null;
					})()`,
						`no text run matching ${JSON.stringify(options.hoverText)} outside a link or a button`,
					),
				};
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: target.value.x,
					y: target.value.y,
					button: "none",
					buttons: 0,
					clickCount: 0,
					modifiers: 0,
					pointerType: "mouse",
				});
				if (options?.hoverSettleMs) await sleep(options.hoverSettleMs);
			}

			/*
			 * A CHAIN OF POINTER MOVES, for the states whose claim is what happens when
			 * the subject CHANGES under an already-mounted control.
			 *
			 * The strip is rendered at a stable position inside its row, so pointing at
			 * a second link in the SAME turn re-renders it rather than re-mounting it,
			 * and nothing fires the measure on its own. Round 1 measured the result
			 * (design D1): contents and accessible name followed the second link while
			 * the RECT stayed where the first link's had been, so the strip floated over
			 * a target it was not about. A single `hover` cannot reach that state - it
			 * moves the pointer once, from wherever it was - which is why this is its own
			 * option.
			 *
			 * The steps are real `mouseMoved` dispatches, so the browser sees a pointer
			 * ARRIVING at each element and the `pointerout`/`pointerover` pair a reader
			 * would produce. `hoverChainSettleMs` is the dwell between steps: the reveal
			 * has a deliberate delay of its own, so a chain that skipped the wait would
			 * photograph the state before the strip moved and file it under the state
			 * after.
			 */
			if (options?.hoverChain) {
				for (const [index, selector] of options.hoverChain.entries()) {
					await movePointerTo(selector, `hoverChain[${index}]`);
					await sleep(options.hoverChainSettleMs ?? 400);
				}
			}

			/*
			 * A POINTER PATH WITH INTERMEDIATE SAMPLES, which is the ONE gesture the
			 * options above cannot make.
			 *
			 * `movePointerTo` dispatches a single `mouseMoved` at an element's centre, so
			 * every entry above moves the pointer by TELEPORT: one boundary crossing,
			 * no sample in between. A reader's mouse does not - a deliberate move
			 * delivers a stream of positions, and it is exactly those positions that
			 * round 2 (design D1, the BLOCKER) found the strip cannot survive: the
			 * toolbar sits 8px clear of the anchor's box, that clearance belongs to the
			 * row's WRAPPER rather than to the turn, and a pointerover on the wrapper
			 * cleared the subject - so `Copy`/`Open`/`Open folder` were reachable only
			 * by a gesture no mouse makes, and the `hover-toolbar-button`/
			 * `copy-pressed` frames showed a state a reader could not produce.
			 *
			 * `legs` is a list of moves, each starting from where the last one ended:
			 * `to` is a selector, or `text` for a run of prose outside any link (the
			 * same search `hoverText` does), and the samples between here and there are
			 * spaced by the GREATER of `samples` equal steps and `stepPx`, so a path can
			 * be stated the way a reader's move is ("1px at a time") or the way a test
			 * is ("four steps"). `expectKept` turns the leg into a CLAIM rather than a
			 * scene: the raised strip must still be up afterwards, and must name the
			 * target of `expectKept.on` when that is given - which is false on the
			 * pre-remediation tree for every path whose samples cross the gap, so the
			 * entry is a regression test and not a photograph.
			 */
			if (options?.hoverPath) {
				const { legs, stepSettleMs = 16 } = options.hoverPath;
				const pointFor = async (leg, index) => {
					if (leg.text) {
						return evaluateUntil(
							`(() => {
								const wanted = ${JSON.stringify(leg.text)};
								const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
								for (let node = walker.nextNode(); node; node = walker.nextNode()) {
									const at = node.data.indexOf(wanted);
									if (at === -1) continue;
									if (node.parentElement?.closest("a,button")) continue;
									const range = document.createRange();
									range.setStart(node, at);
									range.setEnd(node, at + wanted.length);
									const rect = range.getClientRects()[0];
									if (!rect) continue;
									return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
								}
								return null;
							})()`,
							`hoverPath leg ${index} matches no prose run`,
						);
					}
					return evaluateUntil(
						`(() => {
							const el = document.querySelector(${JSON.stringify(leg.to)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
						`hoverPath leg ${index} selector \`${leg.to}\``,
					);
				};
				const move = async (x, y) => {
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x: Math.round(x),
						y: Math.round(y),
						button: "none",
						buttons: 0,
						clickCount: 0,
						modifiers: 0,
						pointerType: "mouse",
					});
					await sleep(stepSettleMs);
				};
				const from = await movePointerTo(
					options.hoverPath.from,
					"hoverPath.from",
				);
				let at = from;
				for (const [index, leg] of legs.entries()) {
					const to = await pointFor(leg, index);
					const distance = Math.hypot(to.x - at.x, to.y - at.y);
					const count = Math.max(
						leg.samples ?? 1,
						leg.stepPx ? Math.ceil(distance / leg.stepPx) : 1,
					);
					for (let step = 1; step <= count; step++) {
						await move(
							at.x + ((to.x - at.x) * step) / count,
							at.y + ((to.y - at.y) * step) / count,
						);
					}
					at = to;
					if (leg.expectKept === undefined) continue;
					const { result: seen } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const strip = document.querySelector("[data-lo-link-toolbar]");
							const on = ${JSON.stringify(leg.expectKept.on ?? null)};
							const anchor = on ? document.querySelector(on) : null;
							return {
								strip: strip ? strip.getAttribute("aria-label") : null,
								target: anchor ? anchor.getAttribute("data-lo-target") : null,
							};
						})()`,
					});
					if (leg.expectKept && !seen.value.strip) {
						throw new Error(
							`${story} @ ${theme}: leg ${index} (${count} samples to ${leg.to ?? leg.text}) lost the strip - a pointer path a mouse can make must reach the buttons (design D1)`,
						);
					}
					if (!leg.expectKept && seen.value.strip) {
						throw new Error(
							`${story} @ ${theme}: leg ${index} left \`${seen.value.strip}\` up after the pointer moved onto ${JSON.stringify(leg.text ?? leg.to)} - leaving the link must dismiss`,
						);
					}
					const named = String(seen.value.target ?? "")
						.split("/")
						.pop();
					if (
						leg.expectKept &&
						named &&
						!String(seen.value.strip).includes(named)
					) {
						throw new Error(
							`${story} @ ${theme}: leg ${index} kept a strip for \`${seen.value.strip}\`, not ${named}`,
						);
					}
				}
			}

			/*
			 * `press` takes ONE selector or a LIST of them, pressed in order. The list
			 * exists for the rename editor's X, which lives in the same element slot
			 * as the pencil: entry one (the pencil) opens the editor, entry two (the
			 * same selector, now an X) leaves it through the cancel handler. Each
			 * press is a full move/press/release through the input pipeline; `hold`
			 * applies to the LAST press only, because holding an earlier one would
			 * leave a button down when the next press begins.
			 */
			const pressSelectors = options?.press ? [options.press].flat() : [];
			for (const [index, pressSelector] of pressSelectors.entries()) {
				let target = { value: null };
				for (let i = 0; i < 100 && !target.value; i++) {
					const { result } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(pressSelector)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							if (r.width === 0 || r.height === 0) return null;
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					target = result;
					if (!target.value) await sleep(150);
				}
				if (!target.value) {
					throw new Error(
						`${story} @ ${theme}: the press selector \`${pressSelector}\` never appeared (15s) - a press that finds nothing must fail rather than photograph the resting state under a name that claims otherwise`,
					);
				}
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: target.value.x,
					y: target.value.y,
					button: "none",
					buttons: 0,
					clickCount: 0,
					modifiers: 0,
					pointerType: "mouse",
				});
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mousePressed",
					x: target.value.x,
					y: target.value.y,
					button: "left",
					buttons: 1,
					clickCount: 1,
					modifiers: 0,
					pointerType: "mouse",
				});
				/*
				 * `hold` LEAVES THE BUTTON DOWN, which is the only way a committed frame can
				 * carry `:active` (design round 2, D7): the compound state is the browser's,
				 * no play function can set it, and a full click photographs the state AFTER
				 * the press, which is the resting one again. A held button cannot leak past
				 * this story: every capture navigates for its theme and each navigation is
				 * preceded by `about:blank`, so no page inherits Chromium's input state.
				 */
				if (!(options?.hold && index === pressSelectors.length - 1)) {
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						x: target.value.x,
						y: target.value.y,
						button: "left",
						buttons: 0,
						clickCount: 1,
						modifiers: 0,
						pointerType: "mouse",
					});
				}
				if (options?.pressSettleMs) await sleep(options.pressSettleMs);
			}

			/*
			 * A DOUBLE CLICK through the same input pipeline `press` uses - two
			 * press/release pairs, the second carrying `clickCount: 2`, which is what
			 * Blink runs its own double-click detection on (`dblclick` fires after the
			 * second release). It exists for the chat header's rename editor, whose
			 * entry gesture the operator named as a double-click on the title: a
			 * scene-level `element.dispatchEvent` would not prove the handler is
			 * REACHABLE through real input, which is the same reason `press` is a
			 * pointer sequence rather than a `.click()`.
			 */
			if (options?.dblclick) {
				let target = { value: null };
				for (let i = 0; i < 100 && !target.value; i++) {
					const { result } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(options.dblclick)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							if (r.width === 0 || r.height === 0) return null;
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					target = result;
					if (!target.value) await sleep(150);
				}
				if (!target.value) {
					throw new Error(
						`${story} @ ${theme}: the dblclick selector \`${options.dblclick}\` never appeared (15s)`,
					);
				}
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: target.value.x,
					y: target.value.y,
					button: "none",
					buttons: 0,
					clickCount: 0,
					modifiers: 0,
					pointerType: "mouse",
				});
				for (const clickCount of [1, 2]) {
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mousePressed",
						x: target.value.x,
						y: target.value.y,
						button: "left",
						buttons: 1,
						clickCount,
						modifiers: 0,
						pointerType: "mouse",
					});
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						x: target.value.x,
						y: target.value.y,
						button: "left",
						buttons: 0,
						clickCount,
						modifiers: 0,
						pointerType: "mouse",
					});
				}
				if (options?.dblclickSettleMs) await sleep(options.dblclickSettleMs);
			}

			/*
			 * TEXT through the input pipeline (`Input.insertText`), for the claims
			 * about what a field DOES WITH INPUT rather than about a key press. It
			 * lands in the focused element and replaces its selection - which is how
			 * the rename editor's select-all is exercised: the typed string replaces
			 * the prefilled name rather than appending to it, and that it landed is
			 * verifiable in the frame itself (`rename-edit-typed`).
			 */
			if (options?.insertText !== undefined) {
				await cdp.send("Input.insertText", { text: options.insertText });
				if (options?.insertTextSettleMs)
					await sleep(options.insertTextSettleMs);
			}

			/*
			 * A REAL DRAG, FOR THE STATE A `play` FUNCTION CANNOT HOLD.
			 *
			 * The same rule this file already applies to `:active` (see the `hold` arm above)
			 * reaches further here: the drag's transient - the lifted chip, the ghost, the
			 * indicator naming the operation - is held by a POINTER THAT IS DOWN, and a
			 * synthetic `PointerEvent` cannot be that pointer. Measured on the Mesh tab's
			 * own rows: the story's `play` dispatches a real-looking `pointerdown` and
			 * `pointermove` and resolves, the sweep takes its frame, and the frame is the
			 * SETTLED canvas - `expectSentence` then reports the claimed sentence absent,
			 * which is how this was found rather than assumed. The rig's own input pipeline
			 * does lift the chip (`Input.dispatchMouseEvent` is what the bench drives the
			 * shipped app with, and its "chip lifted" assertion passes), so the gesture is
			 * driven from here: move to `from`, press, interpolate to `to` with the button
			 * HELD, and leave it down for the guard and the shutter.
			 *
			 * Nothing leaks past the story: every capture navigates for its theme and each
			 * navigation is preceded by `about:blank`, so no page inherits Chromium's input
			 * state - the same argument the `hold` arm states.
			 */
			/*
			 * The point resolver both gesture options share: a selector's centre
			 * once it has a painted box, or a named failure. A gesture that
			 * finds nothing must fail the capture rather than photograph a
			 * state the gesture never reached.
			 */
			const pointAt = async (selector, what) => {
				for (let i = 0; i < 100; i++) {
					const { result } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(selector)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							if (r.width === 0 || r.height === 0) return null;
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					if (result.value) return result.value;
					await sleep(150);
				}
				throw new Error(
					`${story} @ ${theme}: the ${what} selector \`${selector}\` never appeared (15s) - a gesture that finds nothing must fail rather than photograph the settled state`,
				);
			};
			if (options?.drag) {
				const from = await pointAt(options.drag.from, "drag");
				const to = await pointAt(options.drag.to, "drag");
				const mouse = (type, x, y, buttons) =>
					cdp.send("Input.dispatchMouseEvent", {
						type,
						x,
						y,
						button: buttons === 0 ? "none" : "left",
						buttons,
						clickCount: type === "mousePressed" ? 1 : 0,
						modifiers: 0,
						pointerType: "mouse",
					});
				await mouse("mouseMoved", from.x, from.y, 0);
				await mouse("mousePressed", from.x, from.y, 1);
				const steps = options.drag.steps ?? 12;
				for (let i = 1; i <= steps; i += 1) {
					await mouse(
						"mouseMoved",
						Math.round(from.x + ((to.x - from.x) * i) / steps),
						Math.round(from.y + ((to.y - from.y) * i) / steps),
						1,
					);
					await sleep(16);
				}
				/*
				 * A HELD GESTURE CAN KEEP MOVING AFTER THE STEPS END (the board's edge
				 * auto-scroll advances while the pointer rests in an edge zone), so a
				 * shutter that fires the instant the last step lands photographs a
				 * scroll position that depends on scheduling. The settle holds until the
				 * state it can no longer change has settled - the scroll clamps at the
				 * end - which is what makes the frame reproducible. Zero (the default)
				 * leaves stories without such a mechanism untouched.
				 */
				if (options.drag.settleMs) await sleep(options.drag.settleMs);
			}

			/*
			 * A TRUSTED WHEEL, for the scroll-chain stories (operator
			 * refinement): a play's synthetic wheel cannot scroll a container
			 * (untrusted events skip the default action), so the gesture has
			 * to come through CDP. Ticks are delivered at ONE point, which is
			 * the case under test: a column that cannot scroll (or has hit
			 * its edge) must let the wheel chain to the board's own scroller.
			 */
			if (options?.wheel) {
				const at = await pointAt(options.wheel.at, "wheel");
				const times = options.wheel.times ?? 5;
				const deltaY = options.wheel.deltaY ?? 240;
				const settleMs = options.wheel.settleMs ?? 120;
				for (let i = 0; i < times; i += 1) {
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseWheel",
						x: at.x,
						y: at.y,
						deltaX: 0,
						deltaY,
						button: "none",
						buttons: 0,
						modifiers: 0,
						pointerType: "mouse",
					});
					await sleep(settleMs);
				}
			}

			/*
			 * THE GESTURE'S OWN CLAIM, checked in-page after it lands and
			 * before the shutter: an expression that must read exactly `true`,
			 * with the failure naming what was expected and what was read. A
			 * wheel that a column swallowed fails here rather than shipping a
			 * frame that claims a scroll the board never made.
			 */
			if (options?.expect) {
				/*
				 * `pollMs` makes the read a BOUNDED POLL for the rows whose claim is about a
				 * layout that SETTLES after the story mounts (#872, review R10). The panel
				 * rail's host goes 0 -> 44px in a layout effect once the route publishes
				 * `mounted`, which narrows the column, while the lane's `data-slot-edge` is
				 * React state that follows the measured box one render later; a single read
				 * landing between the two sees the column narrowed and the edge stale and
				 * reports "the slot kept a band" for a state that is correct a frame on. A
				 * persistent failure still fails: the poll ends at the bound and throws the
				 * last reading, so this cannot turn a wrong layout into a pass.
				 */
				const readExpect = async () =>
					(
						await cdp.send("Runtime.evaluate", {
							returnByValue: true,
							expression: options.expect.expression,
						})
					).result;
				let result = await readExpect();
				for (
					let waited = 0;
					result.value !== true && waited < (options.expect.pollMs ?? 0);
					waited += 100
				) {
					await sleep(100);
					result = await readExpect();
				}
				if (result.value !== true) {
					throw new Error(
						`${story} @ ${theme}: ${options.expect.message} (read ${JSON.stringify(result.value)})`,
					);
				}
			}

			/*
			 * A ROW MAY CORRECT THE CAPTION IT BORROWED (design round 3, D11). Some states
			 * are reached by a row that reuses another story's surface - the `:active`
			 * frame is the hover story, the compact hover and focus frames are the compact
			 * story - and each then carries that story's own `Frame label`, so the frame is
			 * anchored to a state it does not hold and a reader can only tell the three
			 * apart by measuring. The override rewrites the story's own label handle
			 * (`data-frame-label`); it FAILS when the handle is absent rather than shooting
			 * the old caption under a new name, which is the defect class this exists for.
			 */
			if (options?.label) {
				const written = (
					await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector("[data-frame-label]");
							if (!el) return null;
							el.textContent = ${JSON.stringify(options.label)};
							return el.textContent;
						})()`,
					})
				).result.value;
				if (written !== options.label) {
					throw new Error(
						`${story} @ ${theme}: the caption override could not be written (\`[data-frame-label]\` is missing) - a frame captioned with a state it does not hold is worse than no frame`,
					);
				}
			}
			// `let`, and biome must not be allowed to talk you out of it: line
			// 620 reassigns this. A formatter once rewrote it to `const` while
			// the file was briefly unparseable - a stray backtick had ended the
			// template literal below, so the browser-side code was being read
			// as real source - and the result was committed and would have
			// thrown on the first story.
			let prepared = false;
			/*
			 * The last probe's own numbers, kept so a timeout can say WHICH gate
			 * held. Without them the failure reads as "Storybook never finished
			 * preparing" whichever of the four it was, and the reader's next move
			 * is a browser session - which is exactly how a one-element floor
			 * error survived a diagnosis as "the story never reaches a rendered
			 * state" while the story was rendering all along.
			 */
			let probe = null;
			for (let i = 0; i < 300 && !prepared; i++) {
				const { result } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const loading = [
							...document.querySelectorAll(
								".sb-preparing-story, .sb-preparing-docs, .sb-nopreview, .sb-loader",
							),
						].some((el) => el.getBoundingClientRect().height > 0);
						/* A story that needs a moment after mount - data from a
						   stubbed query, then an interaction on the element it
						   produced - sets this on mount and clears it when the
						   frame is worth taking. Stories that never set it are
						   unaffected, so this costs nothing for the other 37
						   surfaces. */
						const pending = Boolean(
							document.documentElement.dataset.capturePending,
						);
						/* Webfonts must have resolved before the shutter.

						   Chrome paints a fallback box for a glyph whose face is
						   still loading, and against a dark ground that reads as
						   a solid filled blob exactly the size of the character
						   it replaced - a download count of "193" photographed
						   as an ellipse, a star count of "0" as a filled dot.
						   It is intermittent, it corrupts one glyph rather than
						   a frame, and it survived several rounds as a mystery
						   because a recapture usually repairs it, which is what
						   makes it look like encoder noise in a diff.

						   document.fonts.status is synchronous, so this poll can
						   read it without becoming async; fonts.ready resolving
						   is what flips it. No backticks in this comment: the
						   whole block is a template literal handed to
						   Runtime.evaluate, and one would end it here. */
						const fonts = document.fonts.status;
						/* Count the STORY's elements, wherever they live.
						   A plain body count passes on Storybook's own chrome,
						   which is how a frame of pure ground - the right colour
						   and nothing in it - got taken and then passed the paint
						   guard, since emptiness in the correct colour is still
						   the correct colour. A root-only count has the opposite
						   failure: the command palette, dialogs and sheets render
						   through a portal appended to the body and leave the
						   root empty, so it waits forever on exactly the surfaces
						   most worth photographing. Counting the root plus every
						   body child that is not Storybook's own furniture covers
						   both. */
						const root = document.getElementById("storybook-root");
						const docsRoot = document.getElementById("storybook-docs");
						const CHROME = [
							"sb-preparing-story",
							"sb-preparing-docs",
							"sb-nopreview",
							"sb-errordisplay",
						];
						/* Scripts and styles are body children too, and
						   the docs root is a permanent empty sibling of the story
						   root rather than an alternative to it - counting either
						   made the threshold cheaper than it reads, which is the
						   kind of margin that erodes without anyone noticing.

						   The body sweep's baseline is zero, but the story root's
						   is not: the preview decorator always renders a theme
						   wrapper and a toast container, so two elements are
						   present before a story draws anything. That is the 2 the
						   floor in storyDrew subtracts, and both of its numbers
						   are there rather than here so the gate this poll applies
						   is the one the test pins. */
						const INERT = ["SCRIPT", "STYLE", "LINK", "TEMPLATE", "NOSCRIPT"];
						let n = root ? root.querySelectorAll("*").length : 0;
						if (docsRoot) n += docsRoot.querySelectorAll("*").length;
						for (const child of document.body.children) {
							if (child === root || child === docsRoot) continue;
							if (INERT.includes(child.tagName)) continue;
							if (CHROME.some((c) => child.classList.contains(c))) continue;
							n += child.querySelectorAll("*").length + 1;
						}
						/* A story whose play function threw, or a story that failed to
						   render. sb-show-errordisplay is the class Storybook puts on the
						   BODY to show its error display (the element is always present and
						   display none otherwise), so the body's class list is the signal;
						   the element's own height is checked as well because it costs
						   nothing. A phase that threw does NOT set this - see the
						   pre-shutter play guard, which reads the console instead. */
						const errorDisplay = document.querySelector(".sb-errordisplay");
						const errored =
							document.body.classList.contains("sb-show-errordisplay") ||
							Boolean(
								errorDisplay && errorDisplay.getBoundingClientRect().height > 0,
							);
						return {
							drawn: !errored && !loading && !pending && fonts === "loaded" && (${storyDrew})(n),
							counted: n,
							errored,
							errorText: errored
								? (errorDisplay.innerText || "").trim().replace(/\s+/g, " ").slice(0, 300)
								: null,
							loading,
							pending,
							fonts,
						};
					})()`,
				});
				probe = result.value ?? probe;
				if (probe?.errored) {
					throw new Error(
						`${story} @ ${theme}: the story did not RENDER — Storybook is showing its error display: ${probe.errorText}. A frame over a story that failed to render is evidence of a state nobody chose. (A play function that threw is caught separately, at the shutter: it does not show this display.)`,
					);
				}
				prepared = probe?.drawn === true;
				if (!prepared) await sleep(200);
			}
			if (!prepared) {
				throw new Error(
					`${story} @ ${theme}: Storybook never finished preparing the story (60s). Last probe: ${JSON.stringify(probe)}. \`counted\` is the story's own elements with the decorator's two excluded, and \`drawn\` false with \`loading\`/\`pending\`/\`fonts\` clear means the element floor in \`storyDrew\` rejected it`,
				);
			}
			/*
			 * A STORY'S OWN SHUTTER LATCH THAT EXPIRED IS A REFUSAL, NOT A FRAME.
			 *
			 * `data-capture-pending` is how a story holds the shutter until the state
			 * its play produced is on screen (`agent-hub.stories.tsx`'s `holdShutter`,
			 * and `docs-library.stories.tsx`'s `HubHold`). Clearing it on a TIMEOUT
			 * without a word hands the shutter back mid-play and files whatever was on
			 * screen — the state the latch exists to avoid photographing. The story
			 * sets `data-capture-failed` in that seat, and this is the check that makes
			 * the marker mean something for THIS rig: `capture-docs-library.mjs` has
			 * read it since its own scenes grew latches, and the evidence sweep did
			 * not, so an expired latch was silent here (agent review round 2, N1).
			 */
			const latch = await cdp.send("Runtime.evaluate", {
				returnByValue: true,
				expression: 'document.documentElement.dataset.captureFailed || ""',
			});
			if (latch.result.value) {
				throw new Error(
					`${story} @ ${theme}: the story's shutter latch expired — ${latch.result.value}. The play did not put the state this frame claims on screen, and the frame was refused rather than taken mid-flight.`,
				);
			}
			/*
			 * Resize to the content, then capture the viewport.
			 *
			 * `captureBeyondViewport` asks the compositor for a region it is not
			 * currently painting, and on a long page it intermittently returned
			 * unpainted white - which is what put a blank frame in the set twice
			 * on this head, once for a surface whose body background had already
			 * been confirmed correct. Making the viewport the size of the
			 * content means the capture only ever asks for pixels the renderer
			 * is actually drawing.
			 *
			 * `body.scrollHeight` is read ALONGSIDE the document element's, and
			 * it is the term that carries the answer here. Since #101 contained
			 * the document scroll, `index.css` pins `html, body { height: 100%;
			 * overflow: hidden }` - correct for an Electron shell, which is not
			 * a page - and a pinned, clipped root reports
			 * `documentElement.scrollHeight` as the VIEWPORT height no matter
			 * how tall the content is. So this probe silently became "capture
			 * one screenful": measured on `chat-trace--conversation`, the
			 * document element reports 900 while the story is really 1286 tall,
			 * and the frame came back with its last third cut off. `body` is
			 * pinned and clipped by that same rule, but `scrollHeight` on a
			 * clipped element still reports its SCROLLABLE CONTENT extent — so
			 * `body.scrollHeight` sees the overflowing Storybook root even
			 * though `body`'s own box is one viewport tall, which is what makes
			 * it the term that carries the answer (QA round 2). Do not read
			 * this as `body` being free to grow: unpinning it would not be
			 * harmless. Taking the max of both is robust in either direction
			 * rather than swapping one single point of failure for another.
			 */
			const { result: full } = await cdp.send("Runtime.evaluate", {
				returnByValue: true,
				expression: `Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, ${height})`,
			});
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				width,
				height: Math.min(full.value, 16384),
				deviceScaleFactor: 1,
				mobile: false,
			});
			/*
			 * A POINTER HOVER, for the frames whose claim is a hover ground.
			 *
			 * `:hover` is browser state, not story state: no story can force it, and a
			 * story that faked the class would be evidence about the fake. So the rig
			 * moves the real pointer through the input pipeline
			 * (`Input.dispatchMouseEvent`), which is what a trackpad does, and then
			 * takes the frame with the pointer still there.
			 *
			 * Dispatched AFTER the content-height resize, because the coordinates are
			 * viewport pixels read from the element itself and a resize moves the
			 * element; and BEFORE the two paint frames, so the shutter opens on the
			 * hovered state. A selector that matches nothing THROWS rather than
			 * photographing the resting state, because the two are indistinguishable
			 * in a directory listing.
			 *
			 * `modifiers`/`clickCount`/`buttons` are not optional in every Chromium
			 * build: omitting them makes the bindings layer reject the call, which a
			 * rig that ignored rejections would read as "no hover happened".
			 */
			if (options?.hover) {
				const { result: target } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const el = document.querySelector(${JSON.stringify(options.hover)});
						if (!el) return null;
						const r = el.getBoundingClientRect();
						return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
					})()`,
				});
				if (!target.value) {
					throw new Error(
						`${story} @ ${theme}: the hover selector \`${options.hover}\` matched nothing`,
					);
				}
				await cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: target.value.x,
					y: target.value.y,
					button: "none",
					buttons: 0,
					clickCount: 0,
					modifiers: 0,
					pointerType: "mouse",
				});
				/*
				 * THE POINTER MUST ACTUALLY LAND (agent review round 1, F1).
				 *
				 * This branch used to dispatch the move and only sleep, so a frame whose
				 * claim is a hover could be filed from a resting control - and for an
				 * entry that exists to prove an ABSENCE (the team band's non-reaction to
				 * the pointer) a move that never arrived produces the same bytes as the
				 * absence itself, which is the one reading the pair cannot afford to be
				 * wrong about. `select.hover` already asserts this; the read is polled
				 * rather than taken once because the scene can still be settling under
				 * the fleet's load.
				 */
				let landed = false;
				for (let attempt = 0; attempt < 50 && !landed; attempt++) {
					const { result } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `document.querySelector(${JSON.stringify(options.hover)})?.matches(":hover") === true`,
					});
					landed = result.value === true;
					if (!landed) await sleep(200);
				}
				if (!landed) {
					throw new Error(
						`${story} @ ${theme}: the pointer is on \`${options.hover}\` but the element does not match :hover, so the frame would be a resting control filed under a hover`,
					);
				}
				/*
				 * A TOOLTIP IS NOT A `:hover` GROUND, and this is what tells the two apart.
				 *
				 * A colour step happens with the pointer; a tooltip opens on a TIMER
				 * (`TooltipProvider`'s 400 ms delay), so a frame taken on the next paint
				 * photographs the unopened state and files it under a name that claims the
				 * tooltip. An entry that names a tooltip's trigger says how long the
				 * shutter waits, which keeps the instrument the real pointer and keeps the
				 * claim honest; entries without it are unchanged, byte for byte.
				 */
				if (options?.hoverSettleMs) await sleep(options.hoverSettleMs);
			}

			/*
			 * A REAL HIGHLIGHT, for the frames whose claim is a selection-driven
			 * control.
			 *
			 * `select: { from, to?, fromChar?, toChar?, keyboard?, extendArrows?,
			 * dismiss?, scrollAfter? }` highlights the text of `from` (its whole text by
			 * default), or the run from `from` to `to` when the highlight spans two
			 * turns, through the browser's own input pipeline: a real `mouseMoved`, a
			 * real `mousedown`, real `mouseMoved` steps and a real `mouseup`, between the
			 * two points the range's own client rects report. Nothing here writes
			 * `selection.addRange()` - a scripted selection would be evidence about the
			 * script, which is the reason `:hover` cannot be a story state either - and a
			 * `play` function cannot dispatch a gesture at all.
			 *
			 * `keyboard: true` makes the highlight WITHOUT a drag, which is a different
			 * path through the same component: a real click puts a caret at the start of
			 * the run and a real Shift+click extends from it, so the highlight is made by
			 * a keyboard modifier rather than by a pointer sweep. `extendArrows: N` then
			 * presses Shift+ArrowLeft N times on top of whichever gesture ran, and
			 * asserts the highlight grew by exactly N - the arrows extend a highlight
			 * that exists, and cannot extend a bare caret in a non-editable document
			 * (that is caret browsing, a browser mode this app cannot turn on).
			 *
			 * `scrollAfter: "<selector>"` scrolls that element to the top of its own
			 * scroller AFTER the highlight exists, for the states that are a POSITION
			 * rather than a content difference - a highlight on the pane's top edge,
			 * where the placement this rig is photographing has to flip. It runs after
			 * the gesture rather than before it for a measured reason: a drag at the
			 * pane's top edge makes the browser autoscroll the pane under the pointer,
			 * which moves the text under the release point. The scroll is programmatic
			 * and the highlight is not: the claim is where the control goes, not the
			 * wheel that got the reader there.
			 *
			 * `dismiss: "<selector>"` clicks that element after the highlight, through
			 * the same pipeline, for the frames whose claim is that the control GOES
			 * AWAY. `press: true` is the other exit: a real click ON the control the
			 * highlight raised, after which the highlight must be answered and the
			 * control gone - the composer's chip in the same frame is what says a quote
			 * was staged rather than nothing at all.
			 *
			 * Four things THROW, for the hover's reason - a frame filed under a name that
			 * claims a highlight is indistinguishable in a directory listing from one
			 * that claims nothing: a selector that matched nothing, a range with no
			 * client rects, a gesture that produced no highlight (or an arrow walk that
			 * changed the highlight by some other number of characters than it claims),
			 * and a dismiss that left a control the reader could still press. What is
			 * deliberately NOT asserted is that a control IS present: this same entry is
			 * the before half of a before/after pair, and the tree it was captured from
			 * reveals its control on hover.
			 */
			if (options?.select) {
				const select = options.select;
				const spec = {
					from: select.from,
					to: select.to ?? select.from,
					fromChar: select.fromChar ?? null,
					toChar: select.toChar ?? null,
				};
				/*
				 * The two POINTS the gesture runs between, read from the range's own client
				 * rects: the first line's start and the last line's end, inset by a pixel so
				 * each lands on ink rather than on a glyph boundary. Calculated in the page
				 * rather than guessed from a box, because a highlight's ends are text
				 * positions and only the DOM knows where those are.
				 */
				const readGeometry = async () =>
					(
						await cdp.send("Runtime.evaluate", {
							returnByValue: true,
							expression: `(() => {
						const spec = ${JSON.stringify(spec)};
						const pointAt = (selector, offset) => {
							const host = document.querySelector(selector);
							if (!host) return { missing: selector };
							const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
							const nodes = [];
							let at = 0;
							for (let node = walker.nextNode(); node; node = walker.nextNode()) {
								nodes.push({ node: node, start: at, end: at + node.data.length });
								at += node.data.length;
							}
							if (nodes.length === 0) return { empty: selector };
							const wanted = offset === null ? at : offset;
							for (const entry of nodes) {
								if (wanted <= entry.end) {
									return { node: entry.node, offset: Math.max(0, wanted - entry.start) };
								}
							}
							const last = nodes[nodes.length - 1];
							return { node: last.node, offset: last.node.data.length };
						};
						const start = pointAt(spec.from, spec.fromChar);
						const end = pointAt(spec.to, spec.toChar);
						if (start.missing || end.missing) {
							return { missing: start.missing || end.missing };
						}
						if (start.empty || end.empty) {
							return { empty: start.empty || end.empty };
						}
						const range = document.createRange();
						range.setStart(start.node, start.offset);
						range.setEnd(end.node, end.offset);
						const rects = Array.from(range.getClientRects());
						if (rects.length === 0) return { rectless: true };
						const first = rects[0];
						const last = rects[rects.length - 1];
						return {
							start: {
								x: Math.round(first.left + 1),
								y: Math.round(first.top + first.height / 2),
							},
							end: {
								x: Math.round(last.right - 1),
								y: Math.round(last.bottom - last.height / 2),
							},
							text: range.toString(),
						};
					})()`,
						})
					).result.value;
				/*
				 * THE PANE HAS TO STOP MOVING BEFORE THE GESTURE, and how long that takes
				 * is not this rig's to guess: a programmatic scroll is a demand the
				 * transcript's own paging policy answers, and its answer can move content
				 * again after it looks settled. Measured: a row scrolled under the pointer
				 * shifted one slot (45px) after the first read, which put the drag's release
				 * point on the transcript's "Start of conversation" caption one row above
				 * the turn the entry names - a highlight that every other check here passed.
				 * So the point is sampled until two consecutive reads agree, and the
				 * endpoints are asserted after the gesture as well (see `anchored`).
				 */
				let box = await readGeometry();
				for (let attempt = 0; attempt < 10; attempt++) {
					await sleep(200);
					const next = await readGeometry();
					if (
						next?.start &&
						box?.start &&
						next.start.x === box.start.x &&
						next.start.y === box.start.y &&
						next.end.x === box.end.x &&
						next.end.y === box.end.y
					) {
						box = next;
						break;
					}
					box = next;
				}
				if (!box?.start || !box?.end) {
					throw new Error(
						`${story} @ ${theme}: the select range could not be built - ${JSON.stringify(box)}`,
					);
				}
				const mouse = (type, x, y, buttons) =>
					cdp.send("Input.dispatchMouseEvent", {
						type,
						x,
						y,
						button: "left",
						buttons,
						clickCount: 1,
						modifiers: 0,
						pointerType: "mouse",
					});
				if (select.keyboard) {
					/*
					 * THE KEYBOARD'S OWN HIGHLIGHT, which is a caret and a
					 * MODIFIER-CLICK rather than a drag. A real click puts the caret at the
					 * start of the run - the click is what makes the caret exist at all, and
					 * a scripted `setStart` would be this rig selecting rather than the
					 * browser - and a real Shift+click extends from it to the other end.
					 *
					 * WHY NOT Shift+Arrows FROM THE CARET, which is what this branch did
					 * first. Measured on the running surface: Chromium will not extend a
					 * BARE caret with Shift+Arrow in a non-editable document - the click
					 * leaves `ranges: 1` and an empty string, and 26 Shift+ArrowLeft presses
					 * leave it empty (that is caret browsing, F7, a browser mode this app
					 * cannot turn on). What the arrows DO do is extend a highlight that
					 * already exists, which `extendArrows` below drives and asserts.
					 */
					await mouse("mousePressed", box.start.x, box.start.y, 1);
					await mouse("mouseReleased", box.start.x, box.start.y, 0);
					await sleep(60);
					for (const type of ["mousePressed", "mouseReleased"]) {
						await cdp.send("Input.dispatchMouseEvent", {
							type,
							x: box.end.x,
							y: box.end.y,
							button: "left",
							buttons: type === "mousePressed" ? 1 : 0,
							clickCount: 1,
							// Shift, so the press EXTENDS the caret's selection rather than
							// dropping a new one.
							modifiers: 8,
							pointerType: "mouse",
						});
					}
					await sleep(120);
				} else {
					await cdp.send("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x: box.start.x,
						y: box.start.y,
						button: "none",
						buttons: 0,
						clickCount: 0,
						modifiers: 0,
						pointerType: "mouse",
					});
					await mouse("mousePressed", box.start.x, box.start.y, 1);
					/* Stepped rather than teleported: a selection follows the pointer, and
					   a single move to the end is a drag that never crossed the text. */
					const steps = 8;
					for (let i = 1; i <= steps; i++) {
						await mouse(
							"mouseMoved",
							Math.round(box.start.x + ((box.end.x - box.start.x) * i) / steps),
							Math.round(box.start.y + ((box.end.y - box.start.y) * i) / steps),
							1,
						);
						await sleep(12);
					}
					await mouse("mouseReleased", box.end.x, box.end.y, 0);
					await sleep(60);
				}
				/*
				 * `extendArrows: N` is the ARROWS half of the same keyboard claim, and it
				 * is applied on top of whichever gesture made the highlight: N real
				 * Shift+ArrowLeft presses, and an assertion that the highlight grew by
				 * exactly N. A highlight that did not move and one that moved are the same
				 * picture, so the number is the evidence rather than the frame.
				 */
				const beforeArrows = select.extendArrows
					? await cdp
							.send("Runtime.evaluate", {
								returnByValue: true,
								expression: `(() => {
									const selection = window.getSelection();
									return selection ? selection.toString().length : 0;
								})()`,
							})
							.then((r) => r.result.value)
					: 0;
				for (let i = 0; i < (select.extendArrows ?? 0); i++) {
					for (const type of ["rawKeyDown", "keyUp"]) {
						await cdp.send("Input.dispatchKeyEvent", {
							type,
							key: "ArrowLeft",
							code: "ArrowLeft",
							windowsVirtualKeyCode: 37,
							nativeVirtualKeyCode: 37,
							modifiers: 8,
						});
					}
				}
				if (select.extendArrows) await sleep(120);
				/*
				 * `scrollAfter` IS THE SCROLL, AND IT RUNS AFTER THE HIGHLIGHT - the
				 * order is the whole point. A drag made at the pane's own top edge
				 * makes the BROWSER autoscroll the pane under the pointer: measured on
				 * this surface, 73px of autoscroll during a single drag, which moved
				 * the text under the release point and landed the highlight on the
				 * transcript's "Start of conversation" caption one row above the turn
				 * the entry names. So a highlight that has to end up on the pane's top
				 * edge is made where the pointer is safe and then scrolled there - which
				 * is also what the frame is about: the control follows the highlight it
				 * belongs to, and flips below it when the scroll leaves no room above.
				 */
				if (select.scrollAfter) {
					const { result: scrolled } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const host = document.querySelector(${JSON.stringify(select.scrollAfter)});
							if (!host) return false;
							host.scrollIntoView({ block: "start" });
							return true;
						})()`,
					});
					if (!scrolled.value) {
						throw new Error(
							`${story} @ ${theme}: the scrollAfter selector \`${select.scrollAfter}\` matched nothing`,
						);
					}
					await sleep(400);
				}
				/*
				 * THE GESTURE IS CHECKED BEFORE THE SHUTTER, because a frame filed under a
				 * name that claims a highlight is indistinguishable from one that claims
				 * nothing. Both dispatch paths are asserted against the page's own
				 * `Selection`, which is what the component reads.
				 */
				const { result: held } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const selection = window.getSelection();
						const host = (selector) => document.querySelector(selector);
						return {
							text: selection ? selection.toString() : "",
							ranges: selection ? selection.rangeCount : 0,
							/**
							 * WHERE THE HIGHLIGHT'S OWN ENDPOINTS ARE, which is the
							 * assertion that makes this a picture of the state it names.
							 * A gesture is dispatched at coordinates, and a pane that
							 * moves between the measurement and the press puts those
							 * coordinates on different TEXT - measured: a row scrolled
							 * under the pointer landed the drag on the transcript's
							 * "Start of conversation" caption, one row above the turn the
							 * entry names, and every other check here passed. Non-empty
							 * text is not enough; the endpoints have to be in the
							 * elements the entry asked for.
							 */
							anchored: Boolean(
								selection?.anchorNode &&
									host(${JSON.stringify(select.from)})?.contains(selection.anchorNode),
							),
							ended: Boolean(
								selection?.focusNode &&
									host(${JSON.stringify(select.to ?? select.from)})?.contains(
										selection.focusNode,
									),
							),
						};
					})()`,
				});
				const selected = held.value?.ranges > 0 ? held.value.text : "";
				if (selected.trim().length === 0) {
					throw new Error(
						`${story} @ ${theme}: the ${select.keyboard ? "caret + Shift+click" : "drag"} gesture over \`${select.from}\` produced no highlight`,
					);
				}
				if (!held.value?.anchored || !held.value?.ended) {
					throw new Error(
						`${story} @ ${theme}: the highlight is not the run this entry names - anchored in \`${select.from}\`: ${held.value?.anchored}, ended in \`${select.to ?? select.from}\`: ${held.value?.ended}, text "${selected.slice(0, 40)}"`,
					);
				}
				if (
					select.extendArrows &&
					selected.length !== beforeArrows + select.extendArrows
				) {
					throw new Error(
						`${story} @ ${theme}: ${select.extendArrows} Shift+ArrowLeft presses took the highlight from ${beforeArrows} to ${selected.length} characters, so the frame is not the walk it claims`,
					);
				}
				/*
				 * THE STRING, where the entry names one (design round 1, D4).
				 *
				 * The endpoint assertions above ask whether the highlight's ends lie in
				 * the ELEMENTS the entry names; they cannot ask whether the span between
				 * them is the one the entry is talking about, and the two came apart:
				 * `fromChar`/`toChar` are offsets into the RENDERED text node, while a
				 * reader counting characters would count the markdown source - so the
				 * mid-turn entry named character 20 of "Because that row's `tenant_id`..."
				 * and the band it photographed began one character in, on the 'e' of
				 * `tenant_id`, with the 't' left outside it. Nothing is wrong with the
				 * product; the entry simply did not say that, and a frame is supposed to
				 * be a claim a reader can check. An entry that names the string cannot be
				 * misread that way, and this is the assertion that holds it: the reader's
				 * own range's text, not a copy of it.
				 */
				if (select.expectText !== undefined && selected !== select.expectText) {
					throw new Error(
						`${story} @ ${theme}: the gesture selected ${JSON.stringify(selected)}, but the entry says it selects ${JSON.stringify(select.expectText)} - the frame would carry a span other than the one it names`,
					);
				}
				/*
				 * `dismiss` is the OTHER half of the same claim: a click somewhere else,
				 * through the same input pipeline, and then a check that the control is
				 * gone. The check is about being OPERABLE rather than about the DOM node,
				 * so it holds on both halves of a before/after pair - what must not survive
				 * the click is a control the reader could still press.
				 */
				if (select.dismiss) {
					const { result: target } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(select.dismiss)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					if (!target.value) {
						throw new Error(
							`${story} @ ${theme}: the dismiss selector \`${select.dismiss}\` matched nothing`,
						);
					}
					await mouse("mousePressed", target.value.x, target.value.y, 1);
					await mouse("mouseReleased", target.value.x, target.value.y, 0);
					await sleep(120);
					const { result: survivors } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `Array.from(
							document.querySelectorAll("[data-lo-quote-toolkit]"),
					).filter((el) => {
							const style = getComputedStyle(el);
							return (
								style.visibility !== "hidden" &&
								style.opacity !== "0" &&
								style.display !== "none" &&
								el.getClientRects().length > 0
							);
						}).length`,
					});
					if (survivors.value > 0) {
						throw new Error(
							`${story} @ ${theme}: the control is still painted after the dismiss click - the frame would claim a state it is not in`,
						);
					}
				}
				/*
				 * `press: true` is the PRESS, and it is the one frame that shows what the
				 * highlight is FOR: a real click on the control the highlight raised, and
				 * then a check that the highlight has been answered - the composer's chip
				 * is in the frame, and the highlight and the control are gone, which is the
				 * operator's third ask ("when deselecting it also goes away, etc instead of
				 * sticking around") on the path that stages a quote.
				 */
				if (select.press) {
					const { result: target } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector("[data-lo-quote-toolkit] button");
							if (!el) return null;
							const r = el.getBoundingClientRect();
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					if (!target.value) {
						throw new Error(
							`${story} @ ${theme}: the press asked for the control and no control was on screen`,
						);
					}
					await mouse("mousePressed", target.value.x, target.value.y, 1);
					await mouse("mouseReleased", target.value.x, target.value.y, 0);
					await sleep(200);
					const { result: answered } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const selection = window.getSelection();
							return {
								text: selection ? selection.toString() : "",
								controls: Array.from(
									document.querySelectorAll("[data-lo-quote-toolkit]"),
								).filter((el) => {
									const style = getComputedStyle(el);
									return (
										style.visibility !== "hidden" &&
										style.opacity !== "0" &&
										style.display !== "none" &&
										el.getClientRects().length > 0
									);
								}).length,
							};
						})()`,
					});
					if ((answered.value?.text ?? "").length > 0) {
						throw new Error(
							`${story} @ ${theme}: the press left the highlight lit - the press must answer the highlight it staged`,
						);
					}
					if (answered.value?.controls > 0) {
						throw new Error(
							`${story} @ ${theme}: the control is still painted after the press`,
						);
					}
				}
				/*
				 * A POINTER ON THE CONTROL ITSELF, for the frames whose claim is its own
				 * hover (design round 1, D3: the control's `accent-wash`/`accent` grounds and
				 * its radius nesting were in no frame in the set, and neither was the
				 * tooltip as a reader sees it).
				 *
				 * IT RUNS AFTER THE GESTURE, which is why it is not the top-level `hover`
				 * option: that one runs before the select block, and this control does not
				 * EXIST until a highlight raises it - a selector that matches nothing there
				 * would throw, correctly, because the state it names is not reachable yet.
				 *
				 * `:hover` is browser state like every other hover in this file, so the
				 * pointer is moved through the input pipeline and left there. The wait is
				 * the tooltip's own delay (Radix opens after ~700ms), and `tooltip: true`
				 * makes the frame's claim checkable rather than merely likely: the frame
				 * that shows a tooltip says so, and a run where it had not opened throws.
				 */
				if (select.hover) {
					const { result: target } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(select.hover)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
						})()`,
					});
					if (!target.value) {
						throw new Error(
							`${story} @ ${theme}: the hover selector \`${select.hover}\` matched nothing after the gesture`,
						);
					}
					await mouse("mouseMoved", target.value.x, target.value.y, 0);
					await sleep(select.hoverSettleMs ?? 900);
					const { result: hovered } = await cdp.send("Runtime.evaluate", {
						returnByValue: true,
						expression: `(() => ({
							hover: document.querySelector(${JSON.stringify(select.hover)})?.matches(":hover") === true,
							tooltip: Array.from(document.querySelectorAll('[role="tooltip"]')).filter((el) => {
								const style = getComputedStyle(el);
								return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.5 && el.getClientRects().length > 0;
							}).length,
						}))()`,
					});
					if (!hovered.value?.hover) {
						throw new Error(
							`${story} @ ${theme}: the pointer is on \`${select.hover}\` but the element does not match :hover, so the frame would be a resting control filed under a hover`,
						);
					}
					if (select.tooltip && !(hovered.value?.tooltip > 0)) {
						throw new Error(
							`${story} @ ${theme}: the entry claims the tooltip, and none is painted after ${select.hoverSettleMs ?? 900}ms of hover`,
						);
					}
				}
			}
			/*
			 * A SCROLL POSITION, for the frame whose claim is a section's END.
			 *
			 * Like `:hover` above, this is browser state rather than story state: no
			 * story can scroll its own scroller, and a story that faked an offset
			 * would be evidence about the fake. So the rig sets each matched element to
			 * its own end before the shutter — `scrollTop = scrollHeight`, which the
			 * browser clamps to the real maximum, so the frame holds the state a reader
			 * reaches by scrolling rather than an offset this script chose.
			 *
			 * Two things THROW, for the hover's reason (the resting state and the
			 * scrolled one are indistinguishable in a directory listing): a selector
			 * that matches nothing, and a selector whose matches all sit at offset 0 —
			 * which is a resting frame filed under a name that claims an end.
			 */
			/*
			 * A KEYBOARD FOCUS RING, for the frames whose claim is one.
			 *
			 * `:focus-visible` is browser state like `:hover`, and it is stricter: a
			 * programmatic `element.focus()` does not match it in Blink unless the last
			 * interaction was the keyboard, so a story that focused a control on mount
			 * would photograph the resting state and be filed under a ring. The rig
			 * therefore presses the real Tab key (`Input.dispatchKeyEvent`) until the
			 * named element holds focus, and throws rather than photographing the
			 * unfocused state if it never does.
			 *
			 * Bounded, because a selector that matches nothing must fail loudly instead
			 * of walking every focusable in Storybook's own chrome; the walk passes
			 * through those on the way, which is what a keyboard user does too.
			 */
			if (options?.tabTo) {
				const focused = async () =>
					(
						await cdp.send("Runtime.evaluate", {
							returnByValue: true,
							expression: `document.activeElement?.matches(${JSON.stringify(options.tabTo)}) === true`,
						})
					).result.value === true;
				let reached = false;
				/*
				 * FORTY, NOT TWENTY-FOUR, and the number is measured rather than
				 * chosen: the chat sidebar draws its controls before its rows, so a
				 * walk that starts in Storybook's own chrome reaches the first chat
				 * row's team mark at 31 presses (`sidebar-team-mark-focus`, measured
				 * by widening this bound to 200 and printing the count). Twenty-four
				 * was already too tight for a legitimate walk on this surface, which
				 * makes the bound a guard against an unbounded walk rather than a
				 * budget for one. Forty keeps that property and ~1.3x headroom; the
				 * error text names it so a future failure is not read as the old 24.
				 */
				for (let i = 0; i < 40 && !reached; i++) {
					for (const type of ["rawKeyDown", "keyUp"]) {
						await cdp.send("Input.dispatchKeyEvent", {
							type,
							key: "Tab",
							code: "Tab",
							windowsVirtualKeyCode: 9,
							nativeVirtualKeyCode: 9,
						});
					}
					await sleep(40);
					reached = await focused();
				}
				if (!reached) {
					throw new Error(
						`${story} @ ${theme}: the tabTo selector \`${options.tabTo}\` never took focus in 24 Tab presses`,
					);
				}
			}
			/*
			 * A KEY PRESS on whatever holds focus, for the frames whose claim is not
			 * only that a control is REACHABLE by keyboard but that reaching it DOES
			 * something. `tabTo` above lands the focus; a focus ring in a still proves
			 * that and nothing about activation, so this presses a key on the focused
			 * element through the input pipeline and requires `reveals` to match
			 * afterwards — a press that opened nothing fails the capture instead of
			 * shipping an unchanged surface under a name that claims an activation.
			 *
			 * Both edges are sent, because a Radix menu trigger opens on the DOWN
			 * edge of Enter and a caller sending only the up edge would be testing a
			 * key the product ignores — the same reason the desktop suite's
			 * `pressEscape` twin sends `keydown`.
			 *
			 * Deliberately not a general key-press API: it exists so one frame in this
			 * repository can carry "reached by keyboard AND opened by keyboard".
			 */
			if (options?.pressKey) {
				const { key, reveals } = options.pressKey;
				const code = key === "Enter" ? 13 : key === " " ? 32 : null;
				if (code === null) {
					throw new Error(
						`${story} @ ${theme}: pressKey only knows Enter and Space, got \`${key}\``,
					);
				}
				for (const type of ["rawKeyDown", "keyUp"]) {
					await cdp.send("Input.dispatchKeyEvent", {
						type,
						key,
						code: key === " " ? "Space" : key,
						windowsVirtualKeyCode: code,
						nativeVirtualKeyCode: code,
					});
				}
				if (reveals) {
					const shown = async () =>
						(
							await cdp.send("Runtime.evaluate", {
								returnByValue: true,
								expression: `document.querySelectorAll(${JSON.stringify(reveals)}).length`,
							})
						).result.value > 0;
					let visible = false;
					for (let i = 0; i < 20 && !visible; i++) {
						await sleep(50);
						visible = await shown();
					}
					if (!visible) {
						throw new Error(
							`${story} @ ${theme}: pressing ${key} did not reveal \`${reveals}\` — the frame would be the resting state under a name that claims an activation`,
						);
					}
				}
			}
			if (options?.scrollToEnd) {
				const { result: scrolled } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const els = [...document.querySelectorAll(${JSON.stringify(options.scrollToEnd)})];
						for (const el of els) el.scrollTop = el.scrollHeight;
						return els.map((el) => el.scrollTop);
					})()`,
				});
				const offsets = scrolled.value ?? [];
				if (offsets.length === 0) {
					throw new Error(
						`${story} @ ${theme}: the scrollToEnd selector \`${options.scrollToEnd}\` matched nothing`,
					);
				}
				if (!offsets.some((top) => top > 0)) {
					throw new Error(
						`${story} @ ${theme}: the scrollToEnd selector \`${options.scrollToEnd}\` matched ${offsets.length} element(s) and none of them scrolls — the frame would be the resting state under a name that claims an end`,
					);
				}
			}
			/*
			 * `scrollTo` is `scrollToEnd`'s counterpart, and it exists because the
			 * at-rest frame of a section that sits BELOW the panel's own content is
			 * not the section: the panel body's scroll position is browser state no
			 * story can set, so a frame that is not parked shows the stat grid and
			 * the chart whatever the story's name says (review round 1, M2/D2/D3,
			 * where two committed directories were captioned with a subject no pixel
			 * contained).
			 *
			 * It parks the named element at the TOP of the nearest scrollable
			 * ancestor, and it FAILS rather than falling back: a scroll that did not
			 * land is the same defect as the side effect this replaces — the frame is
			 * captioned with a state it does not hold — and the only way to notice is
			 * to measure the offset rather than trust the assignment. The tolerance
			 * is a pixel, for sub-pixel layout.
			 *
			 * It is deliberately NOT a `play` doing `scrollIntoView`: the browser's
			 * scroll of a focused element is a side effect of whatever the play
			 * happens to click, so it is neither guaranteed nor stable, and a play
			 * that stopped focusing a control would silently degrade the frame.
			 */
			if (options?.scrollTo) {
				/*
				 * `result` then `result.value`: `Runtime.evaluate` answers with a
				 * RemoteObject, and a reader that destructured the whole envelope
				 * as the value saw `ok` undefined on every entry - which is a
				 * failure that LOOKS like a selector that matched nothing.
				 */
				const { result } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const el = document.querySelector(${JSON.stringify(options.scrollTo)});
						if (!el) return { ok: false, why: "matched nothing" };
						let scroller = el.parentElement;
						while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) {
							scroller = scroller.parentElement;
						}
						if (!scroller) return { ok: false, why: "no scrollable ancestor" };
						const delta = () => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
						const before = scroller.scrollTop;
						scroller.scrollTop = before + delta();
						return { ok: true, before, after: scroller.scrollTop, offset: Math.round(delta()) };
					})()`,
				});
				const parked = result?.value;
				if (!parked?.ok) {
					throw new Error(
						`${story} @ ${theme}: the scrollTo selector \`${options.scrollTo}\` ${parked?.why ?? "failed"} — a frame that is not parked shows whatever the body happens to be showing, under a name that claims otherwise`,
					);
				}
				if (Math.abs(parked.offset) > 1) {
					throw new Error(
						`${story} @ ${theme}: after parking \`${options.scrollTo}\` its top is still ${parked.offset}px from the scroller's top (scrollTop ${parked.before} -> ${parked.after}) — it cannot be scrolled that far, so the frame would not be the state its name claims`,
					);
				}
			}
			/*
			 * THE PHASE HOLD RUNS HERE, at the last moment before the shutter, and
			 * round 3 is why it moved: it used to run where the story's styles are
			 * overridden, BEFORE Storybook had mounted anything, and a cold Storybook
			 * (the first story of a fresh dev server) therefore served an empty
			 * document - the hold found no row, held nothing and the pair was sampled
			 * while the check that exists to catch exactly that was reading the same
			 * empty document. A hold can only mean something once the mark exists, and
			 * this is the last point at which it does.
			 */
			if (options?.liveMotion && typeof options?.phaseMs === "number") {
				/*
				 * ...and `{ phaseMs }` HOLDS that live animation at a chosen point of its
				 * own timeline, because a phase SAMPLED from a running clock is not
				 * reproducible evidence: measured, three consecutive live captures of one
				 * story produced two distinct rotations and one repeat, so a committed
				 * pair could regenerate identical and quietly turn its own README claim
				 * false.
				 *
				 * The hold is `pause()` plus an explicit `currentTime` on the animation
				 * the mark actually carries - `getAnimations()` returns the CSSAnimation
				 * the stylesheet started - and it is MEASURED rather than argued: with it
				 * in place, three consecutive captures of both frames came back
				 * byte-identical. A stylesheet RULE cannot do it, and round 2's M1 found
				 * both halves of that in one line: the rule this option used selected
				 * `.animate-spin`, a token the mark does not have (`motion-safe:animate-spin`
				 * is), so it matched nothing; and `animation-play-state: paused` freezes
				 * wherever the rule happens to land, so even with the selector fixed the
				 * pair would have stayed sampled.
				 */
				/*
				 * The wait is load-bearing, and it is this option's own cost: with no
				 * blanket override the row's ENTRANCE fade is still in flight, and a
				 * shutter inside it renders the text at an alpha the other frame of the
				 * pair does not share — measured, the two frames then differ across every
				 * glyph on the row (491 pixels, x48-919) and the pair says nothing about
				 * the mark. Sleeping past the longest entrance (300ms in this system)
				 * leaves the ONLY live animation the mark's own spin.
				 */
				await sleep(700);
				await cdp.send("Runtime.evaluate", {
					expression: `(() => {
						/*
						 * HOLD THE SPIN AT A PHASE, through the Web Animations API rather
						 * than through a stylesheet rule. Both halves of that are round 2's
						 * M1: the rule this replaced selected ".animate-spin", which is NOT
						 * the token the mark carries - "motion-safe:animate-spin" is
						 * (run-detail-row-parts.tsx) - so a class selector matched nothing and
						 * the option silently did nothing; and a paused RULE is not a hold
						 * either, because "animation-play-state: paused" freezes at whatever
						 * moment the rule lands, so the pair stays sampled however the
						 * selector is spelled. pause() followed by an explicit currentTime says
						 * the phase outright, and re-running lands on it every time. No
						 * backticks in here: this comment lives inside a template literal.
						 */
						/* EVERY mark the tuple's selector matches, not the first one: a
						   band with two running chips carries two, and holding one leaves
						   the other spinning freely - caught by re-running the capture and
						   finding the un-held mark had moved. The selector is per-tuple,
						   the same value the phase-hold assertion reads: the composer's
						   mark lives under its row, the setup rail's carries the
						   install-turn token (no backticks in here: this block is inside
						   a template literal). */
						const marks = [
							...document.querySelectorAll(${JSON.stringify(motionSelector)}),
						];
						const held = new Set();
						for (const mark of marks) {
							for (const animation of mark.getAnimations()) {
								animation.pause();
								animation.currentTime = ${options.phaseMs};
								held.add(animation);
							}
						}
						/*
						 * ...and EVERY OTHER ANIMATION IS SETTLED, which is the fix
						 * for round 3's M1' and not a tidy-up: an entrance fade still
						 * in flight in ONE of the two shutters renders the row's text
						 * at an alpha the other does not share, and that is a
						 * sub-perceptual, one-sided, achromatic field across every
						 * glyph on the row - measured at 7,724 (dark) / 1,682 (light)
						 * pixels outside the two marks, with only 193/168 of them above
						 * the 8/255 the README's count used. finish() jumps an
						 * animation to the state the stylesheet settles on rather than
						 * removing it; an infinite one that cannot finish is left
						 * alone, and the marks' own spin is in the held set and is
						 * never touched here.
						 */
						for (const animation of document.getAnimations({ subtree: true })) {
							if (held.has(animation)) continue;
							try {
								animation.finish();
							} catch {
								/* an animation that never ends has no settled state */
							}
						}
						/*
						 * TRANSITIONS FROZEN, animations left live - the split this
						 * branch needs, and the one the blanket override could not
						 * express. A transition in flight is a difference between the
						 * two shutters that the hold does not pin and no document
						 * declares; the caret is the same argument as above, including
						 * its :not(textarea) scope (no backticks in here: this block is inside a template literal).
						 */
						const s = document.createElement("style");
						s.textContent = "*,*::before,*::after{transition:none !important}*:not(textarea){caret-color:transparent !important}";
						document.head.appendChild(s);
					})()`,
				});
				await assertPhaseHeld("right after it was applied");
			}
			/* Two frames: one for the resize to lay out, one for it to paint. */
			await cdp.send("Runtime.evaluate", {
				awaitPromise: true,
				expression:
					"new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
			});
			/*
			 * ...and the hold is read back here, at the last moment before the shutter
			 * (round 3's M1'). Everything between the injection and this line - the
			 * settle, the story-ready probe, a scroll pass, a resize, a rAF pair - is
			 * an opportunity for a re-render to hand the mark a fresh animation, and a
			 * pair that was held when it was applied and sampled when it was
			 * photographed is exactly the state three documents claimed was impossible.
			 */
			await assertPhaseHeld("at the shutter");
			/*
			 * A STORY WHOSE PLAY THREW IS NOT EVIDENCE, so the frame is not taken.
			 *
			 * Why this is the console rather than the DOM, which was the obvious
			 * first move and does not work: Storybook shows its error display only
			 * for a story that failed to RENDER (it does that by putting
			 * `sb-show-errordisplay` on the body, and the element is present and
			 * `display: none` otherwise). A phase that threw - an `expect` inside a
			 * `play` - is reported to the manager and to the CONSOLE, and
			 * `window.__STORYBOOK_PREVIEW__.currentRender.phase` reads `finished`
			 * either way, so the console error is the one signal a frame's producer
			 * can see. It is also the signal QA read to find seven of the nine
			 * by-session plays red at the shipping head while this rig photographed
			 * them cleanly (QA round 1, Q-1: `sb-errordisplay` was on this file's
			 * CHROME list, i.e. Storybook furniture to EXCLUDE from the count).
			 *
			 * The three signatures are the three ways a play throws: an assertion
			 * (`@storybook/test`'s `expect` throws `AssertionError`), a pointer
			 * interaction user-event refused, and a query that found nothing. A play
			 * that threw something else - a `TypeError` in its own body - is NOT
			 * caught here, which is the limit of reading the console rather than
			 * hooking Storybook's channel; it is stated rather than implied.
			 */
			const playFailure = cdp.events
				.filter(
					(event) =>
						event.method === "Runtime.consoleAPICalled" &&
						event.params.type === "error",
				)
				.map((event) =>
					event.params.args
						.map((arg) => arg.value ?? arg.description ?? "")
						.join(" "),
				)
				// The pattern's own reasoning lives beside its definition (`PLAY_FAILURE`),
				// because a rule this easy to widen needs its cases testable rather than
				// described where the sweep reads them: `capture-evidence.test.mjs` drives
				// the measured miss and the refusals through this same constant.
				.find((text) => PLAY_FAILURE.test(text));
			if (playFailure) {
				throw new Error(
					`${story} @ ${theme}: the story's play function THREW — ${playFailure.split("\n")[0].slice(0, 200)}. The story's own assertions rejected the state this frame would have photographed, so the frame is not taken and the sweep stops here. Run the story in Storybook to see it fail.`,
				);
			}
			/*
			 * KEYS through the input pipeline, for the claims that are a KEYBOARD
			 * interaction rather than a visual state - `keys: [{ key: "Escape" }]`.
			 */
			const sendKeys = async (specs) => {
				for (const spec of specs) {
					const codes = KEY_CODES[spec.key];
					if (!codes) {
						throw new Error(`${story} @ ${theme}: no keyCode for ${spec.key}`);
					}
					for (const type of ["keyDown", "keyUp"]) {
						await cdp.send("Input.dispatchKeyEvent", {
							type,
							key: spec.key,
							code: codes.code,
							windowsVirtualKeyCode: codes.keyCode,
							nativeVirtualKeyCode: codes.keyCode,
							modifiers: spec.shiftKey ? 8 : 0,
							/*
							 * `spec.text`: the optional half that makes a key's DEFAULT ACTION
							 * run. A `keyDown` without `text` delivers keydown alone; with it,
							 * Chromium also produces the keypress Blink hangs default actions
							 * on - measured on this sweep's own Enter-submits-a-form row
							 * (`secret-answer-in-flight`): without `text` the story never
							 * flipped, the shutter refused, and the frame was correctly not
							 * taken. Rows that drive EXPLICIT keydown handlers leave it out on
							 * purpose: adding a keypress to THEIR dispatch would change what
							 * they exercise.
							 */
							...(spec.text !== undefined && type !== "keyUp"
								? { text: spec.text }
								: {}),
						});
					}
					await sleep(spec.settleMs ?? 120);
				}
			};
			if (options?.keys) {
				await sendKeys(options.keys);
			}
			/*
			 * TYPED TEXT, for a claim that is about a FILTER rather than about a state:
			 * `type: "rev"` on the identity menu's entries, where what the frame has to
			 * show is the list the field narrowed to, and the sentence the panel shows
			 * when nothing matches at all.
			 *
			 * `Input.insertText` and not a `dispatchKeyEvent` per character, because
			 * what a filter reads is the element's VALUE after an `input` event: the
			 * insertion path is the one a real keyboard ends at, and it does not depend
			 * on a keycode table that only declares the handful of navigation keys this
			 * rig needs. It types into whatever holds focus, which for these entries is
			 * the panel's own search field - the field the open gesture focuses.
			 */
			if (options?.type) {
				await cdp.send("Input.insertText", { text: options.type });
				await sleep(options.typeSettleMs ?? 250);
			}
			/*
			 * KEYS AFTER THE TYPED TEXT: the one order `keys` cannot express, because
			 * `keys` runs before `type` by its own callers' needs. The refused-row
			 * answer (review round 1, D2/U1) IS type-then-Enter - a filter that
			 * leaves only refused rows, then the confirm key on the highlighted one -
			 * so this second position dispatches through the same loop.
			 */
			if (options?.thenKeys) {
				await sendKeys(options.thenKeys);
			}
			/*
			 * WHAT THE GESTURES ABOVE MUST HAVE PRODUCED, asserted rather than
			 * photographed.
			 *
			 * The frame is what a design round LOOKS at; these are what make the entry
			 * FALSIFIABLE in a sweep, which is the difference between evidence and a
			 * picture. All three are the shape round 1's findings needed and no still
			 * could settle on its own:
			 *
			 *   `expectAnchored: { on, gap? }` - the raised link toolbar's box must sit
			 *   `gap` (default 8) px from the box of THAT selector, on whichever side the
			 *   placement chose, and its accessible name must name that element's own
			 *   target. This is design D1's regression: hovering one link and then another
			 *   in the SAME turn must leave the strip anchored to the SECOND.
			 *
			 *   `expectGone` / `expectPresent` - selectors that must match nothing / must
			 *   match something. This is UX U2 (`escape-dismisses`: one real Escape and
			 *   the strip is gone) and the spanning-highlight rule (`selection-*`: the
			 *   TURN's control is the only one raised).
			 *
			 *   `expectAttribute: { selector, name, equals? | includes? }` - the press
			 *   produced the state the frame is named for (`copy-pressed` -> `Copied`).
			 */
			if (options?.expectAnchored) {
				const claim = options.expectAnchored;
				const { result: measured } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => {
						const strip = document.querySelector("[data-lo-link-toolbar]");
						const anchor = document.querySelector(${JSON.stringify(claim.on)});
						if (!strip || !anchor) return { strip: Boolean(strip), anchor: Boolean(anchor) };
						const s = strip.getBoundingClientRect();
						const a = anchor.getBoundingClientRect();
						return {
							strip: true,
							anchor: true,
							target: anchor.getAttribute("data-lo-target"),
							label: strip.getAttribute("aria-label"),
							above: Math.round(a.top - s.bottom),
							below: Math.round(s.top - a.bottom),
						};
					})()`,
				});
				const seen = measured.value;
				const gap = claim.gap ?? 8;
				if (!seen?.strip || !seen?.anchor) {
					throw new Error(
						`${story} @ ${theme}: expectAnchored needs a raised strip and \`${claim.on}\` on screen; saw ${JSON.stringify(seen)}`,
					);
				}
				if (seen.above !== gap && seen.below !== gap) {
					throw new Error(
						`${story} @ ${theme}: the strip is ${seen.above}px above / ${seen.below}px below \`${claim.on}\`, not ${gap}px - the placement did not follow its subject (design D1)`,
					);
				}
				const name = String(seen.target ?? "")
					.split("/")
					.pop();
				if (name && !String(seen.label ?? "").includes(name)) {
					throw new Error(
						`${story} @ ${theme}: the strip is anchored to \`${claim.on}\` but names \`${seen.label}\`, not ${name}`,
					);
				}
			}

			if (options?.expectGone || options?.expectPresent) {
				const gone = [options.expectGone].flat().filter(Boolean);
				const present = [options.expectPresent].flat().filter(Boolean);
				const { result: seen } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `(() => ({
						gone: ${JSON.stringify(gone)}.filter((s) => document.querySelector(s) !== null),
						missing: ${JSON.stringify(present)}.filter((s) => document.querySelector(s) === null),
					}))()`,
				});
				if (seen.value?.gone?.length) {
					throw new Error(
						`${story} @ ${theme}: ${seen.value.gone.join(", ")} is still on screen - this frame claims it is not`,
					);
				}
				if (seen.value?.missing?.length) {
					throw new Error(
						`${story} @ ${theme}: ${seen.value.missing.join(", ")} is not on screen - this frame claims it is`,
					);
				}
			}

			if (options?.expectAttribute) {
				const claim = options.expectAttribute;
				const { result: read } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `document.querySelector(${JSON.stringify(claim.selector)})?.getAttribute(${JSON.stringify(claim.name)}) ?? null`,
				});
				const value = String(read.value ?? "");
				const ok =
					claim.equals !== undefined
						? value === claim.equals
						: value.includes(claim.includes ?? "");
				if (!ok) {
					throw new Error(
						`${story} @ ${theme}: \`${claim.selector}\` carries ${claim.name}=${JSON.stringify(value)}, which does not satisfy ${JSON.stringify(claim.equals ?? `includes ${claim.includes}`)} - the press did not produce the state this frame is named for`,
					);
				}
			}

			/*
			 * `expectValueKept: "<selector>"` — the value the row's OWN `insertText`
			 * typed is STILL on that field at the shutter.
			 *
			 * The secret frames exist to show the mask HOLDING a value (typed, and for
			 * the in-flight and held states KEPT while the outcome is unknown); an
			 * empty field is equally what a premature clear would look like, and no
			 * existing claim can tell the two apart — `expectAttribute` reads
			 * ATTRIBUTES (a controlled input's value is a property, not an attribute)
			 * and `expectSentence` reads text, which a bullet mask is not. The
			 * comparison uses the row's own `insertText`, so the fixture never becomes
			 * a second literal that can drift, and failures report LENGTHS, never the
			 * value: this option exists for a credential field and must not become the
			 * thing that echoes one into a log.
			 */
			if (options?.expectValueKept) {
				if (options.insertText === undefined)
					throw new Error(
						`${story} @ ${theme}: expectValueKept has nothing to compare against — the row must also carry \`insertText\``,
					);
				const { result: keptRead } = await cdp.send("Runtime.evaluate", {
					returnByValue: true,
					expression: `document.querySelector(${JSON.stringify(options.expectValueKept)})?.value ?? null`,
				});
				const keptValue = keptRead?.value ?? null;
				if (keptValue !== options.insertText)
					throw new Error(
						`${story} @ ${theme}: \`${options.expectValueKept}\` does not hold the typed value at the shutter (typed ${options.insertText.length} characters, read ${keptValue === null ? "no such field" : `${String(keptValue).length}`}) — the frame would show a field this state claims it is not`,
					);
			}

			/*
			 * THE SENTENCE CLAIM, at the last moment before the shutter: a state whose whole point
			 * is a sentence has to be photographed WITH that sentence on screen. The control that
			 * makes this worth having is `backend-update-in-flight-source-build`, which was once
			 * committed as evidence for copy no reader could see - the stories' mock registered no
			 * listener, the panel painted the fallback, and the frame was byte-identical to the
			 * release route's in all twelve themes. `storyDrew` counts elements and the attribute
			 * checks ask about controls; neither can tell two sentences apart.
			 *
			 * A DISTINCT OPTION from the `select.expectText` above, which asserts a text SELECTION
			 * and not a sentence the reader is meant to read: one name for two meanings is how a
			 * guard stops guarding.
			 */
			/*
			 * A LIST IS ALLOWED, and the draining entry is why: the state it exists for is a
			 * sentence AND the reading under it, and a single substring claim about the
			 * sentence cannot refuse a shutter on a frame that lost the reading (design round
			 * 2, D8). One claim, one meaning - each string is a sentence the reader is meant
			 * to read.
			 */
			/*
			 * WAITED FOR, not read once, because a story is allowed to fill a line LATE and a
			 * shutter that can beat it will eventually beat it (review round 2's MAJOR 1: the
			 * `wedged-owner` readout is written by a 200ms poll, and a frame was committed
			 * reading `Row tooltips: (none on screen)` — the sentence that frame exists to
			 * evidence, absent, with the height still paid for the line). The claim is about
			 * what a reader sees, so the run waits for the subject to appear and FAILS if it
			 * never does: a frame without its subject is evidence for something else, and it
			 * must not be committed silently. Two seconds is ten poll ticks — the interval is
			 * the story's own 200ms — and it costs a passing sweep nothing.
			 */
			/*
			 * SCOPED TO A PLACE, NOT TO THE DOCUMENT (round 3, found by the reader
			 * re-taking this very frame). The first version of this check searched
			 * `document.body.innerText`, and the `sr-only` remedy span is RENDERED —
			 * clipped to a pixel rather than `display: none` — so its text is in the
			 * document's innerText whatever the readout says. The gate therefore passed
			 * on a frame reading `Row tooltips: (none on screen)`: it asserted that the
			 * sentence existed SOMEWHERE, which is not the claim. A subject gate has to
			 * name the surface the frame was sized for, so the sentence form below is
			 * `{ selector, includes }` and the subject is that element's own text.
			 *
			 * EACH CLAIM IN A LIST GETS ITS OWN SURFACE, because the two forms are one gate:
			 * an entry may name several sentences, and the frame is refused until every one
			 * of them is on the screen it names.
			 *
			 * EQUALITY IS THE SECOND MATCHER (design review round 1's D2): `includes`
			 * cannot refuse the state its claim exists to catch when the wanted text is a
			 * PREFIX of the regression — "Open browser" is a substring of "Open browser
			 * (Ctrl+B)", so a paren that appeared would keep the guard green while the
			 * frame's whole point (an unbound action prints none) was gone. `equals`
			 * reads the subject's WHOLE text and fails on any addition. It lives here,
			 * not at the `expect` position, because that claim runs BEFORE the row's
			 * `hover`: the tooltip these rows photograph is opened by the pointer move,
			 * so an equality over it can only be read at this shutter-side phase.
			 */
			const declared = options?.expectSentence;
			if (declared) {
				const claims = Array.isArray(declared) ? declared : [declared];
				const paintedIn = async (claim) => {
					const scoped = typeof claim === "string" ? null : claim.selector;
					const { result: claimRead } = await cdp.send("Runtime.evaluate", {
						expression: scoped
							? `(() => { const el = document.querySelector(${JSON.stringify(scoped)}); return el ? (el.innerText || "") : "\\u0000missing"; })()`
							: "document.body.innerText || ''",
						returnByValue: true,
					});
					const value = String(claimRead?.value ?? "");
					if (value.includes("\u0000missing")) {
						throw new Error(
							`${story} @ ${theme}: expectSentence names the surface ${JSON.stringify(scoped)}, which is not in the document — the gate cannot vouch for a frame whose subject never rendered`,
						);
					}
					return value;
				};
				const outstanding = async () => {
					const unmet = [];
					for (const claim of claims) {
						const wanted =
							typeof claim === "string"
								? claim
								: (claim.equals ?? claim.includes);
						const painted = await paintedIn(claim);
						const matched =
							typeof claim === "string" || claim.equals === undefined
								? painted.includes(wanted)
								: painted.trim() === wanted.trim();
						if (!matched) unmet.push({ claim, wanted, painted });
					}
					return unmet;
				};
				let unmet = await outstanding();
				for (let waited = 0; unmet.length > 0 && waited < 2000; waited += 100) {
					await sleep(100);
					unmet = await outstanding();
				}
				if (unmet.length > 0) {
					const { claim, wanted, painted } = unmet[0];
					const scoped = typeof claim === "string" ? null : claim.selector;
					throw new Error(
						`${story} @ ${theme}: the frame's claimed sentence is not on the screen. This story exists to show ${JSON.stringify(wanted)}${scoped ? ` in ${JSON.stringify(scoped)}` : ""}, and a frame without it is evidence for something else.${typeof claim === "string" || claim.equals === undefined ? "" : ` It reads ${JSON.stringify(painted.trim())}.`}`,
					);
				}
			}

			const { data } = await cdp.send("Page.captureScreenshot", {
				format: "webp",
				quality: 88,
			});
			/*
			 * A story captured at several widths writes one directory per width,
			 * so a sweep does not overwrite itself. Single-width stories keep the
			 * plain path, which keeps every existing frame reference valid.
			 */
			/*
			 * A story captured at several widths writes one directory per width,
			 * so a sweep does not overwrite itself. Single-width stories keep the
			 * plain path, which keeps every existing frame reference valid.
			 *
			 * An entry may name its own directory instead (`dir`), which is how a
			 * story is captured in a SECOND state — a scroll position, where the
			 * state is partial in a way the viewport cannot describe. Those entries
			 * are excluded from the width count above, or adding one would rename
			 * the frames of the state that was already there.
			 */
			const widths = STORIES.filter(
				([s, , , entryOptions]) => s === story && !entryOptions?.dir,
			);
			const leaf =
				options?.dir ??
				(widths.length > 1
					? `${story.split("--")[1]}@${width}`
					: story.split("--")[1]);
			const dir = join(OUT, story.split("--")[0], leaf);
			/*
			 * Whether this directory existed BEFORE the run, recorded before
			 * `mkdirSync` creates it.
			 *
			 * A partial run that refreshes an existing surface overwrites frames
			 * the manifest already counts; one that adds a surface writes frames
			 * it does not. Only the second may raise the declared total, and the
			 * difference is not recoverable after the fact — which is why it is
			 * captured here rather than derived from the tree later. See the
			 * manifest block at the end of this file for why deriving it from
			 * the tree is precisely the bug this replaces.
			 */
			mkdirSync(dir, { recursive: true });
			const framePath = join(dir, `${theme}.webp`);
			/*
			 * A partial run can ADD a surface as well as refresh one, and the
			 * whole-set totals have to grow with it. `writeFileSync` overwrites
			 * either way, so the only thing that tells the two apart is whether
			 * the file was there before - which is what `frames`/`surfaces`
			 * need, and what a refreshed-only count got wrong: eight new
			 * frames landed on disk while the manifest still said 474.
			 *
			 * A frame inside a DECLARED set is not the sweep's to ADD either:
			 * those sets declare their own counts, so counting theirs here
			 * would count them twice. That is why the declared-set test ORs
			 * with `existsSync` rather than narrowing it - the question this
			 * variable answers is "was this frame already accounted for", and a
			 * declared frame always was. The comparison is separator-aware
			 * because a sibling whose name merely starts with a declared set's
			 * name (`tool-rows-baseline` against `tool-rows`) is not inside it.
			 */
			const existedBefore =
				existsSync(framePath) ||
				supplementary.some((set) => {
					const declared = join(OUT, set.path);
					return dir === declared || dir.startsWith(`${declared}${sep}`);
				});
			writeFileSync(framePath, Buffer.from(data, "base64"));
			writtenFrames.push({
				surface: `${story.split("--")[0]}/${leaf}`,
				existedBefore,
			});
			/*
			 * And check it is a picture of the app before moving on.
			 *
			 * The three guards above ask whether the DOM has nodes, whether
			 * Storybook rendered an error page, and whether the document carries
			 * the right theme. A story that mounts and then sits on its own
			 * loading spinner answers yes to all three - which is how a frame of
			 * a white page with a spinner on it shipped in a set of 396. Failing
			 * here rather than at review time costs one screenshot.
			 */
			await assertFramePaints(framePath, theme);
			captured++;
		}
	}

	/*
	 * A manifest, so the set can be falsified.
	 *
	 * Twice in review a claim was made about a frame while the committed set
	 * was two commits behind, and there was no way to tell from the directory
	 * which head it came from - the frames looked authoritative and were stale.
	 * Recording the commit turns "the evidence is current" from an assertion
	 * into something a reader can check with one `git log`.
	 */
	const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT })
		.toString()
		.trim();
	/*
	 * Source dirtiness, which means `docs/evidence` is excluded: the capture
	 * has just rewritten every frame in it, so including it would report
	 * `true` on every run and the field would carry no information at all -
	 * the same uselessness it exists to prevent. What matters to a reader is
	 * whether the CODE behind these frames was committed.
	 */
	const dirty =
		execFileSync(
			"git",
			["status", "--porcelain", "--", ".", ":(exclude)docs/evidence"],
			{ cwd: ROOT },
		)
			.toString()
			.trim().length > 0;
	/*
	 * THE REBASE TRAP, WHICH OUTLIVES THE RETIRED TREE HASHES.
	 *
	 * A rebase is where a manifest goes wrong: resolving `manifest.json` by keeping
	 * upstream's top-level block while the branch's own delta rewrites a
	 * neighbouring key produces a file whose COUNTS describe somebody else's tree -
	 * and git reports no conflict, so nothing local notices. At the round-3 head
	 * the then-stored tree hashes and `surfaces` both named `origin/main` while the
	 * branch's own `STORIES` list had moved nine entries (round 3, M1).
	 * `scripts/evidence-manifest.test.mjs` binds the shipped manifest's counts
	 * against the tree it ships in, inside `test:desktop`, so that resolution fails
	 * CI rather than shipping, and the expected aftermath of any rebase that
	 * touches this file is a re-derive before the suite is green.
	 *
	 * THE TREE HASHES THAT USED TO SIT HERE ARE GONE, deliberately: a stored
	 * `git rev-parse HEAD:src` is false for every open branch the moment any commit
	 * anywhere moves `src/`, so it forced a re-derive per fold and proved nothing
	 * about the frames (every recorded re-derive in this file's history is
	 * "re-stamped, not re-captured"). `head` plus `dirtyWorkingTree`-
	 * whose own comment is above - carry what a reader can act on: which commit
	 * the frames were captured from, and whether that tree was clean at the time.
	 */
	/*
	 * A narrowed run must not overwrite the record of the set it did not take.
	 *
	 * `frames`/`surfaces`/`themes` describe the WHOLE committed set, and a
	 * two-story refresh knows nothing about the other 470 frames — writing its
	 * own counts there would claim the set had shrunk to two. So a partial run
	 * preserves the existing totals and records what it refreshed under
	 * `partialCapture`, which is the field a reader consults to tell a narrowed
	 * set from a swept one.
	 */
	/*
	 * A FOLD'S RESOLVER READS THIS BLOCK. When `main` and this branch have both
	 * rewritten this file, the merge is a PER-FIELD decision and NOT "keep main's
	 * record" - and per FIELD rather than per entry, for the same reason: a union
	 * taken at entry granularity silently replaces an authored field inside an
	 * entry both sides have, which is how this branch's `why` clauses on two
	 * `supplementary` entries vanished on the ninth fold (review round 8, R8-2).
	 *
	 * THE RULE BELOW IS IMPLEMENTED, NOT JUST WRITTEN DOWN, since 2026-10-01:
	 * `scripts/evidence-fold.mjs` (`pnpm evidence:fold`) is the resolver, with a
	 * merge driver (`pnpm evidence:fold:install`) so a fold does not stop on this
	 * file at all, and `scripts/evidence-fold.test.mjs` validates it against real
	 * folds in this repository's history. SO BY HAND ONE SHOULD RUN IT rather than
	 * follow the paragraphs below - they stay because they are the authority the
	 * tool implements and the thing to read when its output is being judged, and
	 * because a resolver that disagrees with them is a bug in the resolver. When
	 * they change, change `scripts/evidence-fold.mjs` too.
	 *
	 *   1. `head`, `headNote` and the `partialCapture` fields that DESCRIBE a pass
	 *      - `refreshedAt`, `refreshedAtHead`, `refreshedFromHead`, `addedAt`,
	 *      `addedAtHead`, `addedFrames`, `note`, `passScopeNote` and every
	 *      per-pass `*Note` - are THIS branch's. Main's values name main's pass,
	 *      and taking them sends a verifier to a tree that does not carry this
	 *      branch's frames (rounds 4, 5 and 6 each found that, the third time
	 *      inside the round that had just fixed it).
	 *   2. The fields that LIST what both sides touched - `supplementary`'s
	 *      ENTRIES, and `refreshedStories`, `refreshedThemes`, `addedSurfaces` -
	 *      are the UNION of the two sides' entries or values, because the merged
	 *      tree carries both and either side's list alone would claim a pass that
	 *      did not run in it.
	 *   2b. EVERY TOP-LEVEL FIELD THIS BRANCH CARRIES THAT MAIN DOES NOT IS
	 *      KEPT, and main's own keys this branch lacks are dropped rather than
	 *      carried (group 5) - with one deliberate exception: the RETIRED
	 *      `srcTree`/`scriptsTree` pair is dropped from whichever side carries it,
	 *      including this branch's, so a branch that still holds it hands nothing
	 *      back to the merged file (see group 4). Unlike a group (5) drop, that
	 *      one is reported as `dropped srcTree - retired by this change`, and the
	 *      key gate accepts it. The union is taken at the TOP level as well as
	 *      inside it: a resolver that starts from main's schema loses this
	 *      branch's own records without a word, which is what the twelfth fold
	 *      onto `c69f78b92` did to seven of them
	 *      (`browserMarkRemovalPass`, `roundOneRemediationNote`,
	 *      `roundTwoCaptureNote`, `roundThreeCaptureNote`, `roundFourRePortNote`,
	 *      `chatSlashHighlightEvidence`, `themeLegibilityCapture`) while every
	 *      other group was honoured. `scripts/evidence-manifest.test.mjs` binds
	 *      this clause now, so the next resolver finds it by failing rather than
	 *      by reading this far.
	 *   3. INSIDE a `supplementary` entry that exists on both sides, this pass's
	 *      AUTHORED keys - `why`, `capturedAt`, `capturedAtHead` and any note -
	 *      are KEPT and only the listings are unioned. An entry is a record this
	 *      branch wrote, not a listing, and taking main's whole entry loses
	 *      exactly the field a reader follows the rule to find.
	 *   4. `refreshedFrames` is RE-DERIVED against the merged tree rather than
	 *      added up, and `frames`, `surfaces`, `themes` and the LEADING paragraph
	 *      of every `countsMean` cell are re-derived from it and taken from
	 *      neither side. `countsMean` is in this group because it restates
	 *      `frames`/`surfaces` - its prose says what each field counts and where
	 *      to read it, and only its lead is derived (the paragraphs under it are
	 *      history by construction). The RETIRED `srcTree`/`scriptsTree` pair sat
	 *      in this group and is now DROPPED rather than derived, from whichever
	 *      side still carries it, because a stored hash of the shipping tree is
	 *      false for every open branch the moment any sibling commit moves that
	 *      tree - which is what made every fold rewrite this file. A fold reports
	 *      the drop rather than performing it silently
	 *      (`dropped srcTree - retired by this change`), and
	 *      `scripts/check-fold-keys.mjs` accepts it.
	 *      The counts are derived from the MERGED tree, which means AFTER the
	 *      merge commit exists. Deriving them while the merge is still uncommitted
	 *      reads `git show HEAD:scripts/capture-evidence.mjs` and gets the
	 *      PRE-merge head's literal: a real file, so nothing looks wrong in the
	 *      diff, just not this one's. Fold 11
	 *      shipped exactly that to `main` and the desktop suite's own stamp test
	 *      caught it. Fold 10 was stale from the OTHER side one commit earlier for
	 *      the same underlying reason: `a5d81f0af`'s manifest declared
	 *      `7072b9d21`/`3e32dcbe4`, which are its second parent `013aad424`'s
	 *      (then-main's) trees, against the merged tree's `aca12e400`/`311c0b6a2`,
	 *      and the correction came only in the follow-up `3fdee3e53`. The class is
	 *      therefore "a merge resolution that does not re-derive the counts at the
	 *      commit it produces", and it reaches a shipping branch when nothing
	 *      re-derives before that merge lands.
	 *      Two things follow for a change that also touches `scripts/`, and only
	 *      one of them is about this file: the story/theme counts cannot include
	 *      the edit until the edit is COMMITTED (`HEAD:scripts` does not see a
	 *      working-tree change), so a reading written before that commit describes
	 *      a tree that is not the one it rides in; and the `--amend` after writing
	 *      the values in keeps the reading and the tree it was read from inside ONE
	 *      commit - the amendment moves `docs/` only, so the reading stays true.
	 *   5. And NO FIELD THAT SPELLS OUT WHAT A CITATION NAMES is carried from
	 *      main's side under any name: main's manifest still has
	 *      `refreshedAtHeadNote`, the spelling this branch deleted, and carrying
	 *      main's keys this branch lacks re-introduces it.
	 *   6. EVERY MERGED JSON/CONFIG FILE IS KEY-CHECKED before the fold is pushed,
	 *      because the union rule is "no key may be lost and no form may be
	 *      re-imposed" and a LIST-union read is blind to both halves: `node
	 *      scripts/check-fold-keys.mjs` (no argument scans every fold on this
	 *      branch, one argument checks a single merge) compares the merged key set
	 *      against BOTH parents', nested objects walked and arrays read through
	 *      their elements' key union. A BRANCH-side vanish is a fault unless the
	 *      fold's record states the deliberate carry: the fold onto `44249a6796`
	 *      took main's copy as the base for its list union, main had lost
	 *      `check-themes` at `53c5cfec6b` (#714) while this branch carried it, and
	 *      the key vanished without a word while that fold reported a clean union
	 *      - `pnpm check-themes` stopped resolving until agent review round 8
	 *      (R11) restored it. A MAIN-side vanish must be either group (5) of
	 *      `citationConvention`, the retired `srcTree`/`scriptsTree` drop, or a
	 *      stated repair. The check does NOT see form,
	 *      so a clean run is not the whole rule - re-read the lists too.
	 *
	 * The gate cannot catch a `head` that names the wrong tree, and BOTH halves of
	 * what it does ask are worth naming so this is auditable rather than a summary:
	 * `citationFailures` asks whether the sha RESOLVES, and
	 * `citationAncestryFailures` asks whether it is an ANCESTOR OF `HEAD` - named by
	 * symbol rather than by line, since a line number is one more thing a later pass
	 * has to keep true. Main's own commit satisfies both, which is exactly why
	 * the gate could not see the round-6 defect; neither half asks whether the tree
	 * a citation names carries the frames this record declares. The same rule is
	 * stated for readers in the manifest's `citationConvention`.
	 */
	const manifestPath = join(MANIFEST_DIR, "manifest.json");
	let previous = {};
	try {
		previous = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch {
		// No prior manifest: a full sweep writes the first one.
	}
	const addedFrames = writtenFrames.filter((frame) => !frame.existedBefore);
	const addedSurfaces = [...new Set(addedFrames.map((frame) => frame.surface))];
	/*
	 * The directories THIS run rewrote, as `<surface>--<leaf>`.
	 *
	 * THE DIRECTORY, not the story id, and the difference is not cosmetic. A
	 * story captured in a SECOND state names its own `dir` (see the STORIES
	 * header), so one story can write several directories - and
	 * `check-evidence.mjs` reads this list as DIRECTORIES (`<surface>--<leaf>`),
	 * asking of each frame a pass rewrote whether some entry names the directory
	 * it sits in. One bare story id can only name one of them, which is measured:
	 * the quote set's six `dir` states left five directories unclaimed and failed
	 * `pnpm test:desktop`'s stamp test.
	 *
	 * The `@<width>` suffix is deliberately NOT carried: a story swept at several
	 * widths writes `leaf@800`, `leaf@1024`, ... and the gate normalises the
	 * suffix away when it reads a frame's directory, so the entry has to be the
	 * un-suffixed form for the same reason - one entry then names every width's
	 * directory.
	 */
	const refreshedStoryDirs = stories.map(([id, , , entryOptions]) => {
		const cut = id.indexOf("--");
		const surface = cut === -1 ? id : id.slice(0, cut);
		const leaf = entryOptions?.dir ?? id.slice(cut + 2);
		return `${surface}--${leaf}`;
	});
	const manifest = PARTIAL
		? {
				...previous,
				head,
				/*
				 * A narrowed run that only refreshed frames leaves the totals
				 * alone; one that added a surface moves them, because otherwise
				 * the set it did not take and the frames it did add no longer
				 * add up to what is on disk.
				 */
				frames: partialFrameCount(previous, addedFrames),
				/*
				 * The STORY COUNT, recomputed rather than incremented, because
				 * `surfaces` is a claim about the whole declared set and the
				 * declared set is the table above.
				 *
				 * It used to be `previous.surfaces + addedSurfaces.length`, and
				 * that drifts the moment a narrowed run ADDS frames to a surface
				 * that already existed: `--only=chat-message-input` matched four
				 * committed stories plus three new ones and wrote 355 against the
				 * table's 351, because the four existing surfaces each gained
				 * frames they had never had (only the two `localOperator*` themes
				 * were committed for that surface). `stampFailures` compares this
				 * field against the table's own row count, so the drift is a
				 * failing suite rather than a silent one - and the fix is the
				 * same number the full sweep writes below.
				 */
				surfaces: STORIES.length,
				dirtyWorkingTree: dirty,
				partialCapture: {
					...(previous.partialCapture ?? {}),
					refreshedAt: new Date().toISOString(),
					refreshedAtHead: head,
					...partialCaptureRecord({
						previous,
						head,
						captured,
						storyDirs: refreshedStoryDirs,
						themes,
						addedFrameCount: addedFrames.length,
						addedSurfaces,
					}),
				},
			}
		: {
				head,
				dirtyWorkingTree: dirty,
				capturedAt: new Date().toISOString(),
				frames: captured,
				surfaces: STORIES.length,
				themes: THEMES.length,
				/*
				 * Carried over from the manifest this run replaced: the frames
				 * these entries account for were preserved above, so dropping
				 * their declaration would leave them undeclared on disk and
				 * fail the gate for whoever ran the sweep.
				 */
				...(supplementary.length > 0 ? { supplementary } : {}),
			};
	/*
	 * TWO SPACES, MATCHING THE FILE AND ITS SIBLINGS (review round 2, R2-1;
	 * supersedes round 1's R1-3). Round 1 read the whole-file re-indent as a
	 * writer/tree mismatch and made this line write tabs — but the tree's
	 * convention is two spaces: main's own writer writes `null, 2`, main's
	 * manifest was re-serialised to two spaces, and every sibling evidence
	 * writer above does the same. What the manifest cannot survive is a
	 * writer that disagrees with the bytes on disk: whichever style the tree
	 * settles on, this line has to match it, so a capture never re-indents a
	 * 9k-line file as a side effect of stamping it.
	 */
	/*
	 * The manifest's own directory is created here rather than borrowed from a
	 * frames-tree `mkdirSync`: on a checkout whose frames tree has never been
	 * captured, that would be the one write that fails.
	 */
	mkdirSync(MANIFEST_DIR, { recursive: true });
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	console.log(`Captured ${captured} frames into ${OUT} at ${head.slice(0, 9)}`);
};

/*
 * Only sweep when run as a command. `clearSweptFrames` is exported so its
 * preservation rule can be exercised directly, and importing this file to
 * reach it must not launch Chrome and delete the evidence tree - the same
 * guard `check-evidence.mjs` uses for `assertFramePaints`.
 */
if (isEntryPoint(import.meta.url)) {
	/* Also covers Ctrl-C and a kill, which a try/finally alone does not. */
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			teardown();
			process.exit(130);
		});
	}

	try {
		await main();
	} catch (err) {
		console.error(err);
		process.exitCode = 1;
	} finally {
		teardown();
	}
}
