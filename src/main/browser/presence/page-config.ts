import type { PresencePageConfig } from "../actions/page-programs/presence";
import {
	APPEAR_FADE_MS,
	BURST_BASE_PX,
	BURST_DISC,
	BURST_MIN_CONTRAST,
	BURST_RING,
	BURST_RING2,
	BURST_TOTAL_MS,
	DOTS,
	ESCALATE_EXECUTING_MS,
	ESCALATE_THINKING_ELAPSED_MS,
	ESCALATE_THINKING_MS,
	GLYPH_FADE,
	KEYS,
	LABEL_SWAP,
	MORPH_EASE,
	MORPH_THINKING_MS,
	MORPH_TOOL_MS,
	MOVE_EASE,
	PILL_IN,
	PILL_OUT_MS,
	PILL_SHADOW,
	PRESENCE_SCHEMES,
	PRESS,
	REDUCED_ACK_MS,
	SCHEME_CROSSFADE_MS,
	SCHEME_LUMINANCE_THRESHOLD,
	WHEEL,
} from "./constants";

/**
 * `constants.ts` as the one argument the page program is installed with.
 *
 * The program is injected as source and can import nothing, so the numbers it
 * draws with cross as data. Building the bag here, from the same constants the
 * state machine and the tests read, is what keeps a second copy of any of them
 * out of the page program.
 */
export const PRESENCE_PAGE_CONFIG: PresencePageConfig = {
	schemes: PRESENCE_SCHEMES,
	pillShadow: PILL_SHADOW,
	luminanceThreshold: SCHEME_LUMINANCE_THRESHOLD,
	burstMinContrast: BURST_MIN_CONTRAST,
	moveEase: MOVE_EASE,
	appearMs: APPEAR_FADE_MS,
	morphThinkingMs: MORPH_THINKING_MS,
	morphToolMs: MORPH_TOOL_MS,
	morphEase: MORPH_EASE,
	glyphFade: GLYPH_FADE,
	disc: BURST_DISC,
	ring: BURST_RING,
	ring2: BURST_RING2,
	burstBasePx: BURST_BASE_PX,
	burstTotalMs: BURST_TOTAL_MS,
	press: PRESS,
	reducedAckMs: REDUCED_ACK_MS,
	dots: DOTS,
	keys: KEYS,
	wheel: WHEEL,
	pillIn: PILL_IN,
	pillOutMs: PILL_OUT_MS,
	labelSwap: LABEL_SWAP,
	schemeMs: SCHEME_CROSSFADE_MS,
	escalateThinkingMs: ESCALATE_THINKING_MS,
	escalateThinkingElapsedMs: ESCALATE_THINKING_ELAPSED_MS,
	escalateExecutingMs: ESCALATE_EXECUTING_MS,
};
