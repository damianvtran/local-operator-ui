/**
 * Every number, curve and colour the agent presence overlay uses, in one file.
 *
 * WHY ONE FILE: the overlay is painted inside a page this app did not author, so
 * none of the app's CSS variables reach it and every value travels to the page
 * as data. Keeping them together makes a design ruling a constants edit, and it
 * is what `scripts/browser-presence-state.test.mjs` pins.
 *
 * PROVENANCE. Travel, burst, morph, liveness and linger values are the reference
 * implementation's (Antigravity 2.36.0), accepted by the design ruling of
 * 2026-12-01 and documented in `docs/branding.md` "Agent presence". Values
 * marked [lop] were set here, each with its reason beside it.
 */

// ---- travel ----------------------------------------------------------------

/** A glide is never shorter or longer than this, whatever the distance. */
export const MOVE_MS_MIN = 120;
export const MOVE_MS_MAX = 220;
export const MOVE_MS_PER_PX = 0.45;
export const MOVE_EASE = "cubic-bezier(.6,0,.2,1)";
/** The longest a command waits for its own glide. Equal to `MOVE_MS_MAX`: there
 * is no move that bypasses the clamp, so there is nothing longer to wait for. */
export const MOVE_AWAIT_MAX_MS = 220;
/** Where the pointer first appears when it has never had a position. */
export const DEFAULT_POINT = { x: 70, y: 60 } as const;

// ---- arriving and leaving [lop] --------------------------------------------

export const APPEAR_FADE_MS = 240;
/** Idle timeout: the showing glyph fades in place. No flourish — here "idle" is a
 * host-side timeout, not completion, and a gesture that says "finished" while the
 * model may still be thinking would be a false signal. */
export const LEAVE_FADE_MS = 240;
/** A person pressed Take over: get out of their way faster than an idle fade. */
export const TAKEOVER_FADE_MS = 120;
/** How long after a leave starts the state reads `active: false`. One frame of
 * slack over the longest fade, so the overlay is never torn down mid-fade. */
export const INACTIVE_AFTER_LEAVE_MS = 260;
/**
 * The host's whole "is the agent still working" signal: this long after the last
 * command ended the pointer leaves. Host-only inference (the host sees every
 * command and nothing of the model's run state), at the reference's own default.
 */
export const IDLE_AFTER_LAST_COMMAND_MS = 15_000;

// ---- click burst -----------------------------------------------------------

export const BURST_BASE_PX = 32;
export const BURST_DISC = {
	ms: 520,
	ease: "ease-out",
	scale: [0.5, 1.9],
	opacity: [0.35, 0],
} as const;
export const BURST_RING = {
	ms: 700,
	ease: "cubic-bezier(.2,.7,.3,1)",
	scale: [0.3, 2.4],
	opacity: [1, 0],
	borderPx: 2,
} as const;
export const BURST_RING2 = {
	ms: 820,
	delayMs: 110,
	ease: "cubic-bezier(.2,.7,.3,1)",
	scale: [0.3, 3.1],
	opacity: [0.75, 0],
	borderPx: 1.5,
} as const;
/** Ring 2 starts 110 ms late, so the burst ends at 110 + 820. */
export const BURST_TOTAL_MS = 930;
export const PRESS = { scale: 0.86, ms: 90 } as const;
/** Reduced motion keeps the acknowledgement and drops the motion. */
export const REDUCED_ACK_MS = 240;

// ---- glyph morph -----------------------------------------------------------

export const MORPH_THINKING_MS = 650;
export const MORPH_TOOL_MS = 320;
export const MORPH_EASE = "cubic-bezier(.6,0,.2,1)";
/**
 * The glyph cross-fade's opacity times. Shape (scale) follows `MORPH_*_MS`;
 * these are how long a glyph takes to become, or stop being, visible.
 *
 * WHY THE ARROW AND THE DOTS HAVE THEIR OWN (design review round 1, D6): the
 * usual hand-off is dots -> arrow at the START of a glide, and the click lands
 * when the glide ends, as little as `MOVE_MS_MIN` later. With the general
 * times the arrow was at opacity .54 on arrival and the dots were still
 * showing under the first third of the burst. So the arrow is opaque within
 * the shortest glide, and the dots leave on the tool glyphs' out time instead
 * of their own slow one (which is kept for ENTERING the thinking state).
 */
export const GLYPH_FADE = {
	/** Any glyph leaving, the dots included. */
	outMs: Math.round(MORPH_TOOL_MS * 0.6),
	/** The keyboard and the scroll glyph entering. */
	toolInMs: Math.round(MORPH_TOOL_MS * 0.7),
	/** The arrow entering: opaque by the earliest possible click. */
	arrowInMs: MOVE_MS_MIN,
	/** The dots entering. */
	dotsInMs: Math.round(MORPH_THINKING_MS * 0.7),
} as const;

// ---- liveness: exactly one of these runs at a time --------------------------

export const DOTS = { ms: 1400, staggerMs: 350, opacity: [0.2, 1] } as const;
/** [lop] opacity only: the reference also translates the keys. */
export const KEYS = { ms: 720, staggerMs: 90, opacity: [0.45, 1] } as const;
export const WHEEL = { ms: 700, translateYPx: 3, opacity: [1, 0.2] } as const;

// ---- linger: how long a finished action keeps its glyph ----------------------

export const LINGER_CLICK_MS = 90 + 420;
export const LINGER_TYPE_SCROLL_MS = 320 + 520;

// ---- pill: an ordinary floating surface, on the ordinary motion contract -----

export const PILL_IN = {
	opacityMs: 120,
	transformMs: 180,
	ease: "cubic-bezier(.2,.8,.2,1)",
	risePx: 2,
} as const;
export const PILL_OUT_MS = 120;
export const LABEL_SWAP = { ms: 180, fromOpacity: 0.25, risePx: 2 } as const;
export const SCHEME_CROSSFADE_MS = 120;

/** When the pill starts saying how long this has been going on. */
export const ESCALATE_THINKING_MS = 4_000;
export const ESCALATE_THINKING_ELAPSED_MS = 10_000;
export const ESCALATE_EXECUTING_MS = 8_000;

/** The model's intent as the pill shows it: clipped here, ellipsised by CSS. */
export const INTENT_MAX_CHARS = 80;
/** The host shown in "Opening {host}". */
export const HOST_LABEL_MAX_CHARS = 20;

// ---- colour ----------------------------------------------------------------

/**
 * The page-luminance threshold that picks a scheme (relative luminance; 0.20 is
 * grey `#7C7C7C`). It sits where both pill pairs are equally strong against the
 * page (3.79:1 and 3.88:1), which is why mid-grey needs no third scheme.
 */
export const SCHEME_LUMINANCE_THRESHOLD = 0.2;
/** A burst in the accent must reach this against the sampled page, else it is
 * drawn in the neutral fill. */
export const BURST_MIN_CONTRAST = 3;

/**
 * The two fixed colour sets, chosen by the luminance of the page UNDER the
 * pointer and never by the app's active theme.
 *
 * WHY NOT THE THEME'S ROLES: a role's contrast floor is asserted against that
 * palette's own grounds. On someone else's page it guarantees nothing — measured
 * across the 59 palettes, `accent` reaches 3:1 on a white page in 0 of the 41
 * dark ones — and the pill has to be inverse to the page, which one palette
 * cannot supply. So the overlay is a product mark with one identity: brand
 * neutrals and brand green, from the two `localOperator*` palettes.
 *
 * Each literal is pinned to the palette role it was taken from by
 * `scripts/browser-presence-state.test.mjs`, so a palette edit cannot drift the
 * overlay silently. The role names are the comment on each line.
 */
export const PRESENCE_SCHEMES = {
	/** For a LIGHT page. */
	light: {
		fill: "#211e18", // localOperatorLight.ink
		key: "#fefdfa", // localOperatorLight.elevated
		accent: "#137742", // localOperatorLight.accent
		pillBg: "#26221c", // localOperatorDark.surface (the opposite palette)
		pillFg: "#c2bcaf", // localOperatorDark.inkMuted
	},
	/** For a DARK page. */
	dark: {
		fill: "#f1eee6", // localOperatorDark.ink
		key: "#171512", // localOperatorDark.sunken
		accent: "#38c96a", // localOperatorDark.accent
		pillBg: "#f7f5ee", // localOperatorLight.surface (the opposite palette)
		pillFg: "#4e4940", // localOperatorLight.inkMuted
	},
} as const;

/** The pill's one shadow. Literal because a `var()` from the app cannot reach
 * the page: `--shadow-overlay`'s contact pair plus a pill-scale ambient. */
export const PILL_SHADOW =
	"0 0 2px -1px rgb(0 0 0 / .27), 0 2px 6px -3px rgb(0 0 0 / .27), 0 6px 16px -8px rgb(0 0 0 / .35)";

// ---- arbitration -----------------------------------------------------------

/**
 * A key press keeps the tab "in use by a person" for this long. The reference's
 * own human-key window; a pointer button counts for exactly as long as it is
 * held, and the wheel never gates (it cannot misdirect a node-targeted action).
 */
export const HUMAN_KEY_QUIET_MS = 1_000;

/**
 * The longest ONE agent command waits for a person to finish before it is
 * refused with `busy` / `human_active`. Shared by the command's two checks.
 *
 * [lop] DERIVED, NOT MEASURED, and said so: the smallest actuating command
 * budget is 20 s (`hover`, `COMMAND_TIMEOUTS_S`), minus the longest
 * post-dispatch path (1.2 s grace + 10 s settle) and the 0.22 s glide leaves
 * 8.58 s of headroom, and 5 s leaves 3.5 s of that. No distribution of real
 * holds existed when this was written, so the host logs every observed hold
 * (`ArbiterHoldStats`: n, median, max) and this number is to be revisited with
 * that data rather than defended.
 */
export const HUMAN_HOLD_MAX_MS = 5_000;

/** How many hold durations the arbiter keeps for its statistics. Durations
 * only — never what was pressed. */
export const HOLD_SAMPLE_LIMIT = 256;

/** `params.turn` is opaque to the host; this bounds what it will remember. */
export const TURN_MAX_CHARS = 64;
