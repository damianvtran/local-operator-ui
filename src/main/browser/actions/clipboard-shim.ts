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
 *   2. a real human (non-synthetic) pointer/key activation happened on that tab
 *      within the last 5 s.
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

interface ClipboardArm {
	expiresAt: number;
}

const arms = new Map<number, ClipboardArm>();

/** Monotonic host clock so wall-clock adjustments cannot widen an arm window. */
const hostNow = (): number => performance.now();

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
