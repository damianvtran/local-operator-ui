/**
 * Toast Manager Utility
 *
 * This utility provides functions for managing toast notifications,
 * including deduplication and rate limiting to prevent toast spam.
 * Toasts are styled using sonner and themed according to the application.
 */

import type { ReactNode } from "react";
import { toast } from "sonner";
import type { ExternalToast } from "sonner"; // Using ExternalToast for options type
import { t } from "../../../../i18n/messages";
import {
	stripErrorPrefixes,
	transientTransportFragment,
} from "../../../../shared/transport-failure";

// Store active toast IDs by message
const activeToasts = new Map<string, string | number>(); // Sonner IDs can be string or number

// Store the last time a specific error was shown
const lastErrorShownTime = new Map<string, number>();

// Store count of similar errors shown in the current time period
const errorCountInPeriod = new Map<string, number>();

// Default cooldown period for showing the same error again (in milliseconds)
const DEFAULT_ERROR_COOLDOWN = 5000; // 5 seconds

// Maximum number of similar errors to show in a given time period
const MAX_SIMILAR_ERRORS = 1;

// Group error messages by type
const ERROR_GROUPS = {
	CONNECTION: [
		"Failed to fetch",
		"Network error",
		"ERR_CONNECTION_REFUSED",
		"Server is offline",
		"Connection failed",
	],
	// Add other error groups as needed
};

/*
 * The verbatim strings a failed `fetch` throws, engine by engine. They reach a
 * toast unchanged wherever a caller hands `error.message` straight to
 * `showErrorToast`, and not one of them is addressed to a person: Chromium
 * says "Failed to fetch" for a refused connection, a DNS miss and a blocked
 * request alike, so the string names neither what broke nor what to do.
 *
 * Matched whole rather than by substring, unlike the grouping above. "Failed
 * to fetch conversation messages" is a sentence someone wrote on purpose and
 * says strictly more than the replacement would.
 */
const RAW_TRANSPORT_ERRORS: Record<string, true> = {
	"Failed to fetch": true,
	"TypeError: Failed to fetch": true,
	"Load failed": true,
	"NetworkError when attempting to fetch resource.": true,
	ERR_CONNECTION_REFUSED: true,
	"net::ERR_CONNECTION_REFUSED": true,
};

const connectionFailureCopy = (): string =>
	t("ui.common.connection.transport_failure");

/**
 * The sentence a person reads, for one raw transport failure.
 *
 * WHY THE CLASSIFIER IS CONSULTED AT ALL, given the table above. That table
 * held exactly six strings and one of them was `net::ERR_CONNECTION_REFUSED` -
 * which is one of these having reached a toast before, and evidence that the
 * next member of the family would too. The table is a list of the spellings
 * somebody had seen; `isTransientTransportFailure` is the rule, covering the
 * whole Chromium `net::ERR_*` family and Node's errno forms, and it is the same
 * module MAIN retries the update check against
 * (`shared/transport-failure.ts`). ~50 `showErrorToast` call sites cannot each
 * be fixed by widening a table.
 *
 * TWO SHAPES, ONE RULE, and the difference is the authored half:
 *
 * - the WHOLE message is a transport string, so the sentence replaces it;
 * - the message CONTAINS one, so only that fragment is replaced and the
 *   authored prefix survives: `Failed to post comment: Failed to fetch` reads
 *   as "Failed to post comment: Could not reach the server...", never as a raw
 *   fragment and never with the prefix thrown away.
 *
 * The sentence is never emitted twice: the replacement is the same text in both
 * shapes, so a message already carrying it has nothing left for the classifier
 * to find.
 *
 * THE SLICE IS TAKEN FROM THE STRIPPED MESSAGE, because the offsets ARE offsets
 * into the stripped one (`TransportFragment`): computing a position in the
 * cleaned text and using it to cut the raw one spliced the sentence in at the
 * wrong place and left the code's tail on screen - `Error: net::ERR_TIMED_OUT`
 * rendered as "...then try again.MED_OUT" (review round 1, R1). The prefixes the
 * stripper removes are exactly the ones a `String(err)`-derived message carries,
 * so this was reachable from any call site that did not pre-clean.
 */
const transportFailureText = (message: string): string => {
	const trimmed = message.trim();
	if (Object.prototype.hasOwnProperty.call(RAW_TRANSPORT_ERRORS, trimmed)) {
		return connectionFailureCopy();
	}
	const cleaned = stripErrorPrefixes(trimmed);
	const fragment = transientTransportFragment(cleaned);
	if (fragment === null) return message;
	// A fragment inside machine vocabulary is replaced along with it - see
	// `TransportFragment.clause`; one that is a clause of an authored message
	// leaves the authored half in place.
	if (!fragment.clause) return connectionFailureCopy();
	return `${cleaned.slice(0, fragment.start)}${connectionFailureCopy()}${cleaned.slice(fragment.end)}`;
};

/**
 * Get the error group for a message
 *
 * @param message - The error message
 * @returns The error group or null if not in any group
 */
const getErrorGroup = (message: string): string | null => {
	for (const [group, patterns] of Object.entries(ERROR_GROUPS)) {
		if (patterns.some((pattern) => message.includes(pattern))) {
			return group;
		}
	}
	return null;
};

/**
 * Show a loading toast - a card that exists to be REPLACED.
 *
 * WHY IT EXISTS AS A CHANNEL FUNCTION: sonner renders a `type: 'loading'` card
 * without a close button, so a loading toast that is never superseded is a
 * spinner the user cannot dismiss. Every caller therefore passes a stable `id`
 * and replaces it with the outcome's own toast (or retires it, the one branch
 * with no outcome to show). Routing it through the manager keeps that
 * obligation stated in one place, next to `dismissToast`, rather than at each
 * call site.
 *
 * @param message - The loading message to display
 * @param options - Sonner toast options (ExternalToast); `id` is required in
 * every call site of this app's one user (the request-update flow).
 * @returns The toast ID
 */
export const showLoadingToast = (
	message: ReactNode,
	options?: ExternalToast,
): string | number => {
	return toast.loading(message, options);
};

/**
 * Show an error toast with deduplication and rate limiting
 *
 * @param message - The error message to display
 * @param options - Sonner toast options (ExternalToast)
 * @returns The toast ID or null if the toast was suppressed
 */
export const showErrorToast = (
	message: string,
	options?: ExternalToast,
): string | number | null => {
	const now = Date.now();
	const errorGroup = getErrorGroup(message);
	const key = errorGroup || message;

	/* Dedup still keys off what the caller passed, so two different raw
	   transport strings collapse the same way they did before. Only what the
	   person reads changes. The `hasOwnProperty` guard inside
	   `transportFailureText` is why a message of "toString" cannot find
	   `Object.prototype` and be rewritten; `Object.hasOwn` reads better but
	   needs an ES2022 lib this tsconfig does not target. */
	const text = transportFailureText(message);

	const lastShown = lastErrorShownTime.get(key);
	if (lastShown && now - lastShown < DEFAULT_ERROR_COOLDOWN) {
		return null;
	}

	const errorCount = errorCountInPeriod.get(key) || 0;
	if (errorCount >= MAX_SIMILAR_ERRORS) {
		return null;
	}

	if (activeToasts.has(key)) {
		lastErrorShownTime.set(key, now);
		// Optionally, update the existing toast if sonner allows, or just return its ID
		// For simplicity, we'll return the existing ID. Sonner might dismiss and show a new one.
		return activeToasts.get(key) as string | number;
	}

	const id = toast.error(text, {
		...options,
		onDismiss: (toastItem) => {
			activeToasts.delete(key);
			options?.onDismiss?.(toastItem);
		},
		onAutoClose: (toastItem) => {
			activeToasts.delete(key);
			options?.onAutoClose?.(toastItem);
		},
	});

	activeToasts.set(key, id);
	lastErrorShownTime.set(key, now);
	errorCountInPeriod.set(key, errorCount + 1);

	setTimeout(() => {
		errorCountInPeriod.set(key, 0);
	}, DEFAULT_ERROR_COOLDOWN);

	return id;
};

/**
 * Publish an error card that REPLACES whatever sits at its id, with NO
 * deduplication.
 *
 * `showErrorToast`'s dedupe is a policy for unsolicited refusals: one
 * sentence, one shot per window. A caller whose card is a REPLACEMENT CARD -
 * the request-update flow's per-project id, raised by a deliberate press and
 * superseded by each result it produces - must answer every press, and must
 * supersede the card it replaces IN PLACE: the id-replacement is the very
 * mechanism that retires a raised loading card, so it cannot be the dedupe's
 * to drop (UX round 2, U6: routing the failure through the deduping path
 * suppressed the repeat's answer, and the `dismissToast` that papered over it
 * was deferred by sonner to the next rAF while the same-id publish ran at
 * setTimeout(0) - so on the browser's ordering the queued removal landed on
 * the FRESH error card and deleted it ~20 ms after it appeared).
 *
 * Deliberately does NOT touch the dedupe maps: this is not a deduplicated
 * refusal, it is the answer to a press, and recording it would let this
 * lane's presses silence another lane's refusals.
 *
 * @param message - The error message to display
 * @param options - Sonner toast options (ExternalToast); `id` is required in
 * every call site of this app's one user (the request-update flow).
 * @returns The toast ID
 */
export const replaceErrorToast = (
	message: string,
	options?: ExternalToast,
): string | number => {
	return toast.error(transportFailureText(message), options);
};

// Last error card published for each explicit-action key (e.g. one session's rename).
const actionErrorToastIds = new Map<string, string | number>();

/**
 * Publish the answer to an explicit user action failure on EVERY attempt.
 *
 * Unlike `showErrorToast`, never deduplicated or rate-limited: a second press
 * that meets the same refusal still gets its answer inside five seconds. Unlike
 * `replaceErrorToast` with a fixed sonner `id`, also survives re-publication
 * inside the 200 ms exit window of a card the person just closed: sonner merges
 * updates into the mounted card's props while `removed` local state stays true
 * (`opacity: 0`) and `delete` stays set, so same-id reuse right after a dismiss
 * can stay invisible. Publishing a fresh id and dismissing ONLY the previous id
 * gives every press a fresh card while leaving at most one per `actionKey`.
 */
export const replaceActionErrorToast = (
	message: string,
	actionKey: string,
): string | number => {
	const previousId = actionErrorToastIds.get(actionKey);
	if (previousId !== undefined) toast.dismiss(previousId);
	const id = toast.error(transportFailureText(message));
	actionErrorToastIds.set(actionKey, id);
	return id;
};

/**
 * Forget every refusal `showErrorToast` has already accounted for.
 *
 * The deduplication above is a user-facing policy - the same refusal must not
 * stack, and repeating it inside the cooldown shows nothing - and it is done in
 * module state, which is right for the app: one window, one person, one
 * cooldown clock. It is wrong for a fixture that mounts the same refusal twice
 * in one document, and it does not clean itself up. A held toast (the refusal
 * story's `toastDuration: Infinity`) is never dismissed and never auto-closes,
 * so `activeToasts` keeps its id for the page's life while Sonner keeps
 * nothing: the next mount's identical refusal finds the key present, returns
 * the stale id and publishes no toast at all. The story then has no refusal on
 * screen even though the write really was refused, which is exactly the frame
 * the story exists to produce (agent review round 4, C-11).
 *
 * Production never calls this, and the policy itself is untouched: the shipping
 * cooldown still applies to everything the app says. Only the fixture's own
 * teardown does, at the same moment it dismisses the toast it was holding
 * (`RefusalFixture` in `canvas.stories.tsx`).
 */
export const resetToastDedup = () => {
	activeToasts.clear();
	lastErrorShownTime.clear();
	errorCountInPeriod.clear();
};

/**
 * Show an info toast
 *
 * @param message - The info message to display
 * @param options - Sonner toast options (ExternalToast)
 * @returns The toast ID
 */
/**
 * A toast whose body is a STRUCTURE the caller builds, not a formatted string.
 *
 * Sonner renders whatever it is handed inside the toast's `[data-title]` element, so a
 * `ReactNode` message is the channel's own shape rather than a widening for one call
 * site: the archive offer needs the part that may be truncated (a name) and the part
 * that may not (its verb) to be two elements, and a string cannot carry that distinction
 * - a single string that overflows loses its TAIL, which for `“<title>” archived.` is the
 * sentence's own verb (agent review round 2, R2-3). Everything else in the app keeps
 * passing strings; a string is a `ReactNode`.
 */
export const showInfoToast = (
	message: ReactNode,
	options?: ExternalToast,
): string | number => {
	return toast.info(message, options);
};

/**
 * Take one toast back, by the id `showInfoToast` returned when it was shown.
 *
 * The app's ONE way to retire something it has said, and it exists as a channel
 * function rather than as a direct `toast.dismiss` at the call site for the reason
 * every other entry here does: the composer's status row is the only caller today,
 * and a component reaching into the toast library itself would be a second route to
 * the channel the rest of the app speaks through.
 *
 * WHY A TOAST HAS TO BE RETIRABLE AT ALL (UX round 2, U7): the goal's confirmation
 * carries an `Undo`, and an `Undo` is only honest while the state it was taken from
 * still holds. With the wire's goal re-set underneath it, the offer has to go rather
 * than sit there pressing into a sentence the person never asked to replace.
 *
 * @param id - The id `showInfoToast` (or a sibling) returned
 */
export const dismissToast = (id: string | number): void => {
	toast.dismiss(id);
};

/**
 * Show a success toast
 *
 * @param message - The success message to display
 * @param options - Sonner toast options (ExternalToast)
 * @returns The toast ID
 */
export const showSuccessToast = (
	message: string,
	options?: ExternalToast,
): string | number => {
	return toast.success(message, options);
};

/**
 * Show a warning toast
 *
 * @param message - The warning message to display, or a node when the sentence
 * needs a shape a string cannot carry (the dictated-send refusal names the chat
 * on its own truncated line above the sentence; see `dictated-send.ts`). A
 * node is only ever used where the copy is already keyed and translated - this
 * widens the CHANNEL, not the policy: every caller still passes copy from `t()`.
 * @param options - Sonner toast options (ExternalToast)
 * @returns The toast ID
 */
export const showWarningToast = (
	message: ReactNode,
	options?: ExternalToast,
): string | number => {
	return toast.warning(message, options);
};
