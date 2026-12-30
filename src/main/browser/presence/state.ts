import {
	DEFAULT_POINT,
	HOST_LABEL_MAX_CHARS,
	IDLE_AFTER_LAST_COMMAND_MS,
	INACTIVE_AFTER_LEAVE_MS,
	INTENT_MAX_CHARS,
	LEAVE_FADE_MS,
	LINGER_CLICK_MS,
	LINGER_TYPE_SCROLL_MS,
	MOVE_MS_MAX,
	MOVE_MS_MIN,
	MOVE_MS_PER_PX,
	TAKEOVER_FADE_MS,
} from "./constants";

/**
 * What the agent pointer over one tab is showing, as plain data.
 *
 * PURE, with the clock handed in: every transition is a method call carrying
 * `now`, and nothing here owns a timer, a view or a page. The controller beside
 * it (`controller.ts`) asks `nextDeadline()` when to call `tick()` and pushes the
 * snapshot to the page; that split is what lets the whole presentation be tested
 * without Electron (`scripts/browser-presence-state.test.mjs`).
 *
 * The state is main-process memory. The page holds only a rendering of it, and
 * is re-sent the FULL snapshot each time, so a page that navigated, or one that
 * removed the overlay's node, is repaired by the next push rather than by a
 * second protocol.
 */

/** The glyph the pointer wears. */
export type PresenceGlyph = "arrow" | "dots" | "keys" | "scroll";

export type PresencePhase =
	| "idle"
	| "browsing"
	| "clicking"
	| "scrolling"
	| "typing"
	| "thinking"
	| "loading"
	/** Holding for a person to finish (the arbiter's HOLDING). */
	| "waiting"
	/** Leaving: the glyph is fading in place. */
	| "done";

export type ScrollDirection = "up" | "down" | "left" | "right";

/** A host-authored label, as the catalogue key's last segment plus parameters.
 * Resolved to text in main (`labels.ts`); the page never sees a key. */
export type PresenceLabelKey =
	| "thinking"
	| "waiting"
	| "reading"
	| "clicking"
	| "selecting"
	| "hovering"
	| "typing"
	| "pressing_key"
	| "pressing"
	| "scrolling_up"
	| "scrolling_down"
	| "scrolling_left"
	| "scrolling_right"
	| "opening_host"
	| "opening_page"
	| "uploading";

export interface PresenceLabel {
	key: PresenceLabelKey;
	params?: Record<string, string>;
}

/** What the renderer's presence control shows. Deliberately coarse: it changes
 * a few times per action at most, never per pointer move. */
export type PresenceActivity = "acting" | "waiting" | "thinking" | "idle";

export interface PresenceSnapshot {
	/** Whether the overlay is on the page at all. */
	active: boolean;
	/** Fading out; `active` follows `INACTIVE_AFTER_LEAVE_MS` later. */
	leaving: boolean;
	/** The fade the current leave uses (idle vs a person taking over). */
	fadeMs: number;
	x: number;
	y: number;
	phase: PresencePhase;
	glyph: PresenceGlyph;
	/** Incremented per click; the page mounts one burst per value. */
	clickSeq: number;
	/** How long the move to (x, y) takes. 0 = jump (re-apply, first paint). */
	moveDurationMs: number;
	/** The model's own words for this action, already sanitised and clipped, or
	 * "". Shown verbatim; never logged, never persisted. */
	intent: string;
	/** The host's label for this action, used when there is no intent. */
	label: PresenceLabel | null;
	scrollDirection: ScrollDirection;
	/** A command is in flight (drives which elapsed wording applies). */
	executing: boolean;
	/** When the current executing/not-executing stretch began (clock ms). */
	since: number;
	/** Incremented when a command that ACTS on the page starts: the page then
	 * re-raises its top-layer node, so the pointer is above a dialog the page
	 * opened since. Never for a read - re-raising is the one thing a page can
	 * observe (`beforetoggle` / `toggle`), and a read must stay invisible. */
	raiseSeq: number;
}

/** Clamp a travel distance to a duration. A zero-length move is no move. */
export function moveDurationFor(distancePx: number): number {
	if (!(distancePx > 0)) return 0;
	return Math.round(
		Math.min(MOVE_MS_MAX, Math.max(MOVE_MS_MIN, MOVE_MS_PER_PX * distancePx)),
	);
}

// A model's sentence is shown verbatim, so the characters that could reorder
// it, hide part of it or pad it invisibly are removed first.
//
// Control characters and the bidi marks/overrides/isolates (U+061C, U+200E/F,
// U+202A-E, U+2066-9) become a space: several of them stand where a separator
// was meant (a newline, a tab).
const UNSAFE_INTENT_CHARS =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the purpose; they are what this strips from a model's intent.
	/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// The zero-width characters (U+200B-D, U+2060, U+FEFF) are DELETED instead: they
// have no width, so a space in their place would split the word they sit in.
// Deleting the joiners costs some scripts a ligature and splits an emoji
// sequence into its parts; that is a display nicety given up so that nothing
// invisible rides in the pill.
// biome-ignore lint/suspicious/noMisleadingCharacterClass: these are matched one code point at a time on purpose; the class lists invisible characters, not a grapheme.
const ZERO_WIDTH_INTENT_CHARS = /[\u200b-\u200d\u2060\ufeff]/g;
const WHITESPACE_RUN = /\s+/g;

/**
 * The model's intent as the pill may show it.
 *
 * The harness already sanitised and redacted it (`sanitize_intent`); this is the
 * host's own pass, kept because the host must not trust a peer to have done it
 * and because an older or different peer may not. Clipped to `INTENT_MAX_CHARS`
 * plus an ellipsis; the pill's CSS ellipsis handles the pixel width.
 */
export function sanitizeIntent(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const flat = raw
		.replace(ZERO_WIDTH_INTENT_CHARS, "")
		.replace(UNSAFE_INTENT_CHARS, " ")
		.replace(WHITESPACE_RUN, " ")
		.trim();
	if (!flat) return "";
	const chars = Array.from(flat);
	return chars.length > INTENT_MAX_CHARS
		? `${chars.slice(0, INTENT_MAX_CHARS).join("").trimEnd()}\u2026`
		: flat;
}

const WWW_PREFIX = /^www\./i;

/** The host a navigation label names, or "" when the URL has none worth
 * showing (too long to read at a glance, or not a URL). */
export function hostLabel(url: unknown): string {
	if (typeof url !== "string" || !url.trim()) return "";
	try {
		const candidate = url.includes("://") ? url : `https://${url}`;
		const host = new URL(candidate).hostname.replace(WWW_PREFIX, "");
		return host && host.length <= HOST_LABEL_MAX_CHARS ? host : "";
	} catch {
		return "";
	}
}

/** How a method presents: the phase and glyph it runs under, and the label it
 * wears when the model gave no intent. `null` = this method does not change the
 * presentation at all (`tabs`, `logs`, `network_*`, `record_*`, access verbs). */
export interface MethodPresentation {
	phase: PresencePhase;
	glyph: PresenceGlyph;
	label: PresenceLabel;
	/** How long the glyph stays after the command ends before `thinking`. */
	lingerMs: number;
}

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

function scrollDirectionOf(params: Record<string, unknown>): ScrollDirection {
	const direction =
		typeof params.direction === "string" ? params.direction.toLowerCase() : "";
	if (SCROLL_DIRECTIONS.has(direction)) return direction as ScrollDirection;
	if (direction === "top") return "up";
	if (direction === "bottom") return "down";
	const dx = typeof params.x === "number" ? params.x : 0;
	const dy = typeof params.y === "number" ? params.y : 0;
	// Explicit deltas: the dominant axis names the direction. A selector scroll
	// and the bare default both read as "down", which is what they mostly are.
	if (!params.selector && Math.abs(dx) > Math.abs(dy))
		return dx < 0 ? "left" : "right";
	return dy < 0 ? "up" : "down";
}

/** The last segment of a chord, which is the key a person would name
 * ("Control+Shift+K" -> "K"). Empty when there is nothing to name. */
function keyLabel(key: unknown): string {
	if (typeof key !== "string") return "";
	const trimmed = key.trim();
	if (!trimmed) return "";
	// "+" itself is a key: "Control++" names it.
	if (trimmed.endsWith("+")) return "+";
	const last = trimmed.split("+").pop() ?? "";
	return last.length <= 12 ? last : "";
}

export function presentationFor(
	method: string,
	params: Record<string, unknown>,
): MethodPresentation | null {
	switch (method) {
		case "click":
		case "download":
			return {
				phase: "clicking",
				glyph: "arrow",
				label: { key: "clicking" },
				lingerMs: LINGER_CLICK_MS,
			};
		case "select":
			return {
				phase: "clicking",
				glyph: "arrow",
				label: { key: "selecting" },
				lingerMs: LINGER_CLICK_MS,
			};
		case "type":
		case "paste":
		case "setvalue":
			return {
				phase: "typing",
				glyph: "keys",
				label: { key: "typing" },
				lingerMs: LINGER_TYPE_SCROLL_MS,
			};
		case "press": {
			const key = keyLabel(params.key);
			return {
				phase: "typing",
				glyph: "keys",
				label: key
					? { key: "pressing_key", params: { key } }
					: { key: "pressing" },
				lingerMs: LINGER_TYPE_SCROLL_MS,
			};
		}
		case "hover":
		case "hit_test":
			return {
				phase: "browsing",
				glyph: "arrow",
				label: { key: "hovering" },
				lingerMs: LINGER_CLICK_MS,
			};
		case "scroll": {
			const direction = scrollDirectionOf(params);
			return {
				phase: "scrolling",
				glyph: "scroll",
				label: { key: `scrolling_${direction}` },
				lingerMs: LINGER_TYPE_SCROLL_MS,
			};
		}
		case "open":
		case "goto": {
			const host = hostLabel(params.url);
			return {
				phase: "loading",
				glyph: "dots",
				label: host
					? { key: "opening_host", params: { host } }
					: { key: "opening_page" },
				lingerMs: 0,
			};
		}
		case "snapshot":
		case "read":
		case "screenshot":
		case "query":
		case "styles":
		case "ancestors":
		case "copy":
			return {
				phase: "loading",
				glyph: "dots",
				label: { key: "reading" },
				lingerMs: 0,
			};
		case "upload":
			return {
				phase: "loading",
				glyph: "dots",
				label: { key: "uploading" },
				lingerMs: 0,
			};
		default:
			return null;
	}
}

/** One tab's presentation. See the module comment for why it owns no timer. */
export class TabPresence {
	private state: PresenceSnapshot;
	/** Under a person's explicit takeover nothing but a deactivation is
	 * accepted: the pointer must not reappear over a page they claimed. */
	private frozen = false;
	/** When the lingering action glyph gives way to `thinking`. */
	private lingerUntil: number | null = null;
	/** When the last command ended; the idle timeout counts from here. */
	private lastEndAt: number | null = null;
	/** When a leave in progress becomes `active: false`. */
	private inactiveAt: number | null = null;
	/** What the pre-hold presentation was, restored when a hold ends. */
	private held: Pick<
		PresenceSnapshot,
		"phase" | "glyph" | "label" | "intent"
	> | null = null;
	private current: MethodPresentation | null = null;
	/** Whether this command has been given a point. Only a pointed action wears
	 * the arrow, takes its tool glyph on arrival, or bursts. */
	private pointed = false;

	constructor(now: number) {
		this.state = {
			active: false,
			leaving: false,
			fadeMs: LEAVE_FADE_MS,
			x: DEFAULT_POINT.x,
			y: DEFAULT_POINT.y,
			phase: "idle",
			glyph: "dots",
			clickSeq: 0,
			moveDurationMs: 0,
			intent: "",
			label: null,
			scrollDirection: "down",
			executing: false,
			since: now,
			raiseSeq: 0,
		};
	}

	snapshot(): PresenceSnapshot {
		return {
			...this.state,
			label: this.state.label && { ...this.state.label },
		};
	}

	get isFrozen(): boolean {
		return this.frozen;
	}

	/** The coarse activity the renderer's control shows. */
	activity(): PresenceActivity {
		if (this.frozen || !this.state.active || this.state.leaving) return "idle";
		if (this.state.phase === "waiting") return "waiting";
		// `since` restarts whenever a stretch of work or of thinking begins.
		if (this.state.executing || this.lingerUntil !== null) return "acting";
		return "thinking";
	}

	/**
	 * A command starts. Returns false when the method has no presentation, so
	 * the caller can skip its `end` too.
	 *
	 * The pointer appears where it last was (or at the default point) and wears
	 * the thinking dots until the action knows where it is going: an arrow
	 * parked at a stale position would point at something the agent is not
	 * about to touch.
	 */
	begin(
		method: string,
		intent: string,
		params: Record<string, unknown>,
		now: number,
		// Whether this command acts on the page (`actuates`): only those re-raise
		// the node. See `raiseSeq`.
		raise = false,
	): boolean {
		const presentation = presentationFor(method, params);
		if (!presentation || this.frozen) return false;
		this.current = presentation;
		this.held = null;
		this.lingerUntil = null;
		this.lastEndAt = null;
		this.inactiveAt = null;
		this.pointed = false;
		this.state = {
			...this.state,
			active: true,
			leaving: false,
			// Dots until the action has a point to go to (`moveTo`). An action that
			// never gets one - a target inside a cross-origin frame, a node with no
			// layout - keeps the dots and its label, and is never given a ring.
			phase: presentation.glyph === "dots" ? presentation.phase : "browsing",
			glyph: "dots",
			moveDurationMs: 0,
			intent,
			label: presentation.label,
			scrollDirection:
				method === "scroll"
					? scrollDirectionOf(params)
					: this.state.scrollDirection,
			executing: true,
			since: now,
			raiseSeq: this.state.raiseSeq + (raise ? 1 : 0),
		};
		return true;
	}

	/** Travel to a point. Returns the glide's duration (0 = already there). */
	moveTo(x: number, y: number): number {
		if (this.frozen || !this.state.active) return 0;
		const distance = Math.hypot(x - this.state.x, y - this.state.y);
		const moveDurationMs = moveDurationFor(distance);
		this.pointed = true;
		// Travel as the arrow, whatever the action is; `arrive` changes it.
		this.state = {
			...this.state,
			x,
			y,
			moveDurationMs,
			glyph: "arrow",
			phase: "browsing",
		};
		return moveDurationMs;
	}

	/** The pointer reached its target: take the action's own glyph. */
	arrive(): void {
		if (this.frozen || !this.state.active || !this.current) return;
		// A tool glyph (keyboard, scroll) says what KIND of action this is and is
		// honest wherever it sits; an arrow claims a place, so it needs a point.
		if (!this.pointed && this.current.glyph === "arrow") return;
		this.state = {
			...this.state,
			phase: this.current.phase,
			glyph: this.current.glyph,
			moveDurationMs: 0,
		};
	}

	/** One click landed. */
	burst(): void {
		if (this.frozen || !this.state.active || !this.pointed) return;
		this.state = {
			...this.state,
			phase: "clicking",
			glyph: "arrow",
			clickSeq: this.state.clickSeq + 1,
			moveDurationMs: 0,
		};
	}

	/**
	 * The command is holding for a person to finish (or stopped holding).
	 *
	 * The first hold of a command happens BEFORE the tab lane, so before `begin`:
	 * the pointer may not be on the page yet, and the hold is what brings it there
	 * (dots, "Waiting for you to finish"). A hold that ends without a command
	 * starting - the budget ran out - goes back to thinking and starts the idle
	 * clock, exactly as a finished command does.
	 */
	hold(on: boolean, now: number): void {
		if (this.frozen) return;
		if (on) {
			if (this.state.phase === "waiting") return;
			this.held =
				this.state.active && this.state.executing
					? {
							phase: this.state.phase,
							glyph: this.state.glyph,
							label: this.state.label,
							intent: this.state.intent,
						}
					: null;
			this.inactiveAt = null;
			this.lingerUntil = null;
			this.state = {
				...this.state,
				active: true,
				leaving: false,
				since: this.state.active ? this.state.since : now,
				phase: "waiting",
				glyph: "dots",
				label: { key: "waiting" },
				// The wait is the host's news, not the model's: its sentence would
				// read as if the action were under way.
				intent: "",
				moveDurationMs: 0,
			};
			return;
		}
		if (this.state.phase !== "waiting") return;
		if (this.held) {
			this.state = { ...this.state, ...this.held, moveDurationMs: 0 };
			this.held = null;
			return;
		}
		this.toThinking();
		if (!this.state.executing) this.lastEndAt = now;
	}

	/** The command ended (either way). The glyph lingers, then thinks. */
	end(now: number): void {
		if (!this.state.executing) return;
		const lingerMs = this.current?.lingerMs ?? 0;
		this.current = null;
		this.held = null;
		this.lastEndAt = now;
		this.state = {
			...this.state,
			executing: false,
			since: now,
			moveDurationMs: 0,
		};
		if (this.frozen || !this.state.active) return;
		if (this.state.phase === "waiting") {
			// A hold that ran out of budget ends the command; there is no action
			// glyph to linger on.
			this.toThinking();
			return;
		}
		if (lingerMs > 0) this.lingerUntil = now + lingerMs;
		else this.toThinking();
	}

	private toThinking(): void {
		this.lingerUntil = null;
		this.state = {
			...this.state,
			phase: "thinking",
			glyph: "dots",
			label: { key: "thinking" },
			moveDurationMs: 0,
		};
	}

	/**
	 * A person took over, or handed back.
	 *
	 * Taking over starts a fast leave and freezes the setter; handing back only
	 * unfreezes it — nothing is drawn until the agent's next command, because a
	 * pointer that reappeared on Resume would claim activity that is not there.
	 */
	setFrozen(frozen: boolean, now: number): void {
		if (frozen === this.frozen) return;
		this.frozen = frozen;
		if (frozen) this.leave(now, TAKEOVER_FADE_MS);
	}

	/** The tab's document or authority changed: drop to nothing at once. */
	reset(now: number): void {
		this.frozen = false;
		this.current = null;
		this.held = null;
		this.lingerUntil = null;
		this.lastEndAt = null;
		this.inactiveAt = null;
		this.state = {
			...this.state,
			active: false,
			leaving: false,
			phase: "idle",
			executing: false,
			since: now,
			moveDurationMs: 0,
			intent: "",
			label: null,
		};
	}

	private leave(now: number, fadeMs: number): void {
		this.lingerUntil = null;
		if (!this.state.active) return;
		if (this.state.leaving && this.state.fadeMs <= fadeMs) return;
		this.inactiveAt = now + Math.min(INACTIVE_AFTER_LEAVE_MS, fadeMs + 20);
		this.state = {
			...this.state,
			leaving: true,
			fadeMs,
			phase: "done",
			moveDurationMs: 0,
		};
	}

	/** The next moment `tick` has something to do, or null. */
	nextDeadline(): number | null {
		const deadlines: number[] = [];
		if (this.inactiveAt !== null) deadlines.push(this.inactiveAt);
		if (this.lingerUntil !== null) deadlines.push(this.lingerUntil);
		if (
			this.lastEndAt !== null &&
			this.state.active &&
			!this.state.leaving &&
			!this.state.executing
		)
			deadlines.push(this.lastEndAt + IDLE_AFTER_LAST_COMMAND_MS);
		return deadlines.length ? Math.min(...deadlines) : null;
	}

	/** Advance time. Returns true when the snapshot changed. */
	tick(now: number): boolean {
		let changed = false;
		if (this.inactiveAt !== null && now >= this.inactiveAt) {
			this.inactiveAt = null;
			this.lastEndAt = null;
			this.state = {
				...this.state,
				active: false,
				leaving: false,
				phase: "idle",
				intent: "",
				label: null,
			};
			changed = true;
		}
		if (this.lingerUntil !== null && now >= this.lingerUntil) {
			if (!this.state.executing && this.state.active && !this.state.leaving)
				this.toThinking();
			this.lingerUntil = null;
			changed = true;
		}
		if (
			this.lastEndAt !== null &&
			this.state.active &&
			!this.state.leaving &&
			!this.state.executing &&
			now >= this.lastEndAt + IDLE_AFTER_LAST_COMMAND_MS
		) {
			this.leave(now, LEAVE_FADE_MS);
			changed = true;
		}
		return changed;
	}
}
