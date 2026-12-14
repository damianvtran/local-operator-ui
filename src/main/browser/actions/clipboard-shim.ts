/**
 * Host-side single-use arm ledger for agent-triggered `clipboard-sanitized-write`
 * requests on agent-owned tabs.
 *
 * WHY THIS EXISTS (and why the old main-world JS shim is gone):
 * Electron 45.1.0 surfaces main-frame `navigator.clipboard.writeText()` as
 * `clipboard-sanitized-write` whenever the document is focused and carries
 * transient user activation (whereas gesture-less writes and `readText()`
 * escalate to `clipboard-read`, which stays denied at the session level in
 * `profile.ts`). Passing `userGesture: true` on `click`'s CDP dispatch supplies
 * native transient user activation without injecting any globals, bindings, or
 * prototype patches into the page's main world.
 *
 * For user-owned tabs, Chromium's own focus + transient activation gate is the
 * authority. For agent-owned tabs, `profile.ts` calls `allowClipboardWrite`,
 * which admits a `clipboard-sanitized-write` request only when EITHER:
 *   1. this single-use arm is live (minted right before an agent main-frame
 *      `click`, capped at the click's settle window, consumed on the first write,
 *      and cleared on failure, navigation, takeover, or detach); OR
 *   2. a real human (non-synthetic) primary pointer or non-modifier/non-Escape
 *      key activation happened on that active, presented tab in the focused
 *      window within the last 5 s, focus emulation is NOT active, and the
 *      activation has not yet been consumed or cleared.
 *
 * Timed by `performance.now()` (monotonic main-process clock) so system clock
 * jumps cannot extend an arm.
 */

/** Maximum clipboard text size retained as a shared constant (1 MiB). */
export const CLIPBOARD_SHIM_MAX_BYTES = 1_048_576;

/**
 * Default lifetime of a host-minted agent click arm, in milliseconds.
 *
 * Shorter than a browser's 5 s transient-activation window on purpose: `click`
 * caps this further to its own settle window (`SETTLE_CAP_MS`, 1200 ms) right
 * after dispatch so a deferred `setTimeout(..., 3000)` write is refused.
 */
export const CLIPBOARD_ARM_WINDOW_MS = 2_000;

/**
 * Lifetime of a single-use human activation for native `clipboard-sanitized-write`
 * on an agent-owned tab, matching Chromium's 5 s transient user activation window.
 */
export const HUMAN_CLIPBOARD_ACTIVATION_WINDOW_MS = 5_000;

interface ClipboardArm {
	expiresAt: number;
}

const arms = new Map<number, ClipboardArm>();
const armListeners = new Set<(webContentsId: number) => void>();

/** Monotonic host clock so wall-clock adjustments cannot widen an arm window. */
const hostNow = (): number => performance.now();

/**
 * Observe whenever `armHostClipboardWrite` arms a view. Used by the host
 * wiring to clear any prior human clipboard activation on that view so an
 * agent click can never fall back to a stale human activation for a second write.
 */
export function onHostClipboardArm(
	listener: (webContentsId: number) => void,
): () => void {
	armListeners.add(listener);
	return () => {
		armListeners.delete(listener);
	};
}

/**
 * Arm ONE main-frame `clipboard-sanitized-write` for an agent `click` that is
 * about to run on `webContentsId`. Returns `false` if `windowMs` is invalid.
 */
export function armHostClipboardWrite(
	webContentsId: number,
	windowMs: number = CLIPBOARD_ARM_WINDOW_MS,
): boolean {
	if (!Number.isFinite(windowMs) || windowMs <= 0) return false;
	arms.set(webContentsId, { expiresAt: hostNow() + windowMs });
	for (const listener of [...armListeners]) listener(webContentsId);
	return true;
}

/**
 * Cap what remains of a live arm at `ms` from now. Never extends an existing
 * arm and never resurrects one that has already been consumed or cleared.
 */
export function limitHostClipboardArm(webContentsId: number, ms: number): void {
	const arm = arms.get(webContentsId);
	if (!arm) return;
	if (!Number.isFinite(ms) || ms <= 0) {
		arms.delete(webContentsId);
		return;
	}
	arm.expiresAt = Math.min(arm.expiresAt, hostNow() + ms);
}

/**
 * Consume a live arm for `webContentsId` (single-use). Returns `true` iff an
 * unexpired arm was present, and always deletes the entry so a second write
 * from the same click is refused.
 */
export function consumeHostClipboardArm(webContentsId: number): boolean {
	const arm = arms.get(webContentsId);
	if (!arm) return false;
	arms.delete(webContentsId);
	return arm.expiresAt > hostNow();
}

/** Clear any pending arm for `webContentsId` (failed click, navigation, detach). */
export function clearHostClipboardArm(webContentsId: number): void {
	arms.delete(webContentsId);
}

/** Keys excluded from HTML user activation (bare modifiers + Escape). */
const NON_ACTIVATING_KEYS: ReadonlySet<string> = new Set([
	"Shift",
	"Control",
	"Alt",
	"Meta",
	"CapsLock",
	"NumLock",
	"ScrollLock",
	"AltGraph",
	"Fn",
	"Super",
	"Hyper",
	"Escape",
]);

/**
 * Whether a keyboard event qualifies as a human activation for native
 * `clipboard-sanitized-write` on an agent-owned tab.
 *
 * Excludes keyUp, auto-repeats, bare modifiers, and Escape so passive
 * navigation/dismissal keys cannot open a clipboard-write window.
 */
export function isHumanClipboardActivationKey(input: {
	type?: string;
	key?: string;
	isAutoRepeat?: boolean;
}): boolean {
	if (input.type !== "keyDown" || input.isAutoRepeat === true) return false;
	if (typeof input.key !== "string" || input.key.length === 0) return false;
	return !NON_ACTIVATING_KEYS.has(input.key);
}

/**
 * Single-use per-view tracker for real human activations that justify a native
 * `clipboard-sanitized-write` on an agent-owned tab.
 *
 * Pure and clock-injectable so every expiry, single-use, blur, tab-switch,
 * navigation, and ownership boundary is unit-testable without Electron.
 */
export class HumanClipboardActivations {
	private readonly timestamps = new Map<number, number>();

	constructor(
		private readonly windowMs: number = HUMAN_CLIPBOARD_ACTIVATION_WINDOW_MS,
	) {}

	/** Record a verified human activation on `webContentsId`. */
	record(webContentsId: number, now: number = hostNow()): void {
		this.timestamps.set(webContentsId, now);
	}

	/**
	 * Consume one live human activation for `webContentsId` (single-use).
	 * Returns `true` iff an unexpired activation existed, and always deletes it
	 * so a second write cannot ride the same gesture.
	 */
	consume(webContentsId: number, now: number = hostNow()): boolean {
		const recordedAt = this.timestamps.get(webContentsId);
		if (recordedAt === undefined) return false;
		this.timestamps.delete(webContentsId);
		return now >= recordedAt && now - recordedAt <= this.windowMs;
	}

	/** Drop any pending activation for `webContentsId` (blur, nav, owner change, close). */
	clear(webContentsId: number): void {
		this.timestamps.delete(webContentsId);
	}

	/** Drop all pending activations (window blur, chrome focus, tab switch, stop). */
	clearAll(): void {
		this.timestamps.clear();
	}
}

export interface AgentClipboardWriteContext {
	webContentsId: number;
	windowFocused: boolean;
	isActiveTab: boolean;
	presented: boolean;
	emulatingFocus: boolean;
	humanActivations: HumanClipboardActivations;
	now?: number;
}

/**
 * Decide whether a main-frame `clipboard-sanitized-write` request on an
 * agent-owned tab may proceed.
 *
 * 1. A live single-use agent click arm wins (and clears any prior human
 *    activation on that view so a second write cannot fall back to it).
 * 2. Otherwise requires live window focus, active + presented tab state,
 *    NO active CDP focus emulation, AND a single-use human activation within
 *    the 5 s window.
 */
export function allowAgentClipboardWrite(
	ctx: AgentClipboardWriteContext,
): boolean {
	if (consumeHostClipboardArm(ctx.webContentsId)) {
		ctx.humanActivations.clear(ctx.webContentsId);
		return true;
	}
	if (
		!ctx.windowFocused ||
		!ctx.isActiveTab ||
		!ctx.presented ||
		ctx.emulatingFocus
	) {
		return false;
	}
	return ctx.humanActivations.consume(ctx.webContentsId, ctx.now);
}
