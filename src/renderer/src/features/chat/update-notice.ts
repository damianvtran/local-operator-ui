/**
 * ONE OWNER FOR THE UPDATE VOICE, and no red copies of what it says.
 *
 * WHY THIS MODULE EXISTS (operator report: a red `role="alert"` line above the
 * blue `updating` strip repeating "The Local Operator server is updating. It
 * will be back in a moment.", flickering as polls and `/health` probes alternated):
 *
 * - Main's `snapshot.updating` window is the ONE fact that says an update episode
 *   is in progress. While it is open, `chatStatusDisplay` returns `kind: "updating"`
 *   (`role="status"`, info wash, spinner, no Retry) on chat, and
 *   `BackendCompatibilityBanner` (`inUpdate`, info severity, no Retry) speaks on
 *   routes where the strip is not mounted.
 * - Store `error` and draft/composer notices only carry a rendered sentence once
 *   classified; comparing that localized sentence in render logic breaks on locale
 *   and cannot separate `serverUpdating` from `markUpdating` follow-on codes. So
 *   the store records structured provenance (`errorUpdating` on state and drafts,
 *   `updating` on composer notices) from `isServerUpdatingError` at write time, and
 *   the pure predicates here decide visibility from that flag and the code.
 * - NOTHING here changes admission or outcome state: codes, `admissionAttempted`,
 *   `errorRetry` and unknown-outcome `transport.failed` claims are untouched.
 *   Suppression is a read-side decision over live inputs (`serverUpdating` read via
 *   narrow hooks, provenance flags), so an unresolved unknown-outcome row reappears
 *   honestly if still unresolved when the window closes, while stale update-only
 *   sentences never flash on close.
 */

import { DESKTOP_REFUSAL_CODE } from "../../../../shared/desktop-contract";

/** Which route pathnames mount the chat pane's status strip (`ChatPage`). */
export function isChatStripRoute(pathname: string): boolean {
	return pathname === "/chat" || pathname.startsWith("/chat/");
}

/**
 * The sentence for the chat pane's top `<p role="alert">` route notice, or null.
 *
 * `routeError` (the legacy-link route refusal) always speaks. A store `error`
 * carrying update provenance NEVER paints red: during the window the update
 * indicator owns the voice, and after the window closes that stored sentence is
 * stale ("It will be back in a moment") - a fresh failure after completion writes
 * `errorUpdating: false` and renders normally. Non-update store errors keep their
 * existing stand-down to the strip and the compatibility banner.
 */
export function routeNoticeSentence(input: {
	routeError: string | null;
	error: string | null;
	errorUpdating?: boolean;
	stripSpeaksConnection: boolean;
	coveredByCompatibilityBanner: boolean;
}): string | null {
	if (input.routeError) return input.routeError;
	if (!input.error) return null;
	if (input.errorUpdating) return null;
	return !input.stripSpeaksConnection && !input.coveredByCompatibilityBanner
		? input.error
		: null;
}

/** True when a composer notice describes the update episode rather than a separate fault. */
export function isUpdateEpisodeNotice(input: {
	code?: string;
	updating?: boolean;
}): boolean {
	return (
		input.updating === true ||
		input.code === DESKTOP_REFUSAL_CODE.serverUpdating
	);
}

/**
 * Whether the composer's red `sendError` alert stands down.
 *
 * Update-episode composer notices are withheld throughout the window and never
 * pop back up on close: pre-paint text never left the box, and provably-unadmitted
 * fence refusals have already returned their payload to the box in the store.
 * Non-update failures keep the existing connection stand-down (transport failure
 * when the strip already states the lost connection).
 */
export function composerSendErrorWithheld(input: {
	code?: string;
	updating?: boolean;
	stripSpeaksConnection: boolean;
}): boolean {
	if (isUpdateEpisodeNotice(input)) return true;
	return (
		input.stripSpeaksConnection &&
		input.code === DESKTOP_REFUSAL_CODE.transportFailed
	);
}

/**
 * Whether a failed-row `UndeliveredLine` stands down to the `updating` strip.
 *
 * Only while the window is OPEN (`serverUpdating`) and only for update-episode
 * rows. A `transport.failed` row's outcome is unknown: once the window closes, if
 * reconciliation has not resolved it, the row speaks again with its real code's
 * sentence (`sendFailureMessageWithoutUpdateHint`) and its existing recovery
 * rules - never muted permanently and never auto-resent.
 */
export function undeliveredSuppressedForUpdate(input: {
	code?: string;
	updating?: boolean;
	serverUpdating: boolean;
}): boolean {
	return (
		input.serverUpdating &&
		(input.updating === true ||
			input.code === DESKTOP_REFUSAL_CODE.serverUpdating)
	);
}

/**
 * Whether a non-chat page's local red `<Alert variant="danger">` (and its Retry /
 * `Try again` control) stands down to the `inUpdate` compatibility banner.
 *
 * `updateProvenance` is `isServerUpdatingError` on the query's caught error
 * object (its refusal code or `markUpdating` hint - never rendered copy), and
 * `caughtInWindow` records that this SAME error instance was alive during an
 * open update window. While the window is open, only update-caused errors yield
 * to the blue banner (a genuine validation/store failure still renders). Once
 * the window closes, an update-caused error still sitting in TanStack's query
 * cache stays withheld until the query's next refetch resolves, so a stale red
 * update alert cannot flash in the step after the banner clears.
 */
export function pageLocalUpdateAlertWithheld(input: {
	serverUpdating: boolean;
	updateProvenance: boolean;
	caughtInWindow: boolean;
}): boolean {
	if (!input.updateProvenance) return false;
	return input.serverUpdating || input.caughtInWindow;
}
