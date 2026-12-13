/**
 * The Wakes section's cancel interaction: the one-press write, the chief of
 * staff's confirmation, and the per-row record of what an attempt did.
 *
 * ## Why the state lives in the pane body and not in the section (U2, monitors)
 *
 * The section is gated on `details.wakes.length` (`run-details-panel.tsx`),
 * and every cancel — success or refusal — fires the canonical re-read
 * (`use-wake-controls.ts`'s `resync`), which for a moment re-renders the pane
 * with an EMPTY wakes list. A surface owned by the section unmounted with it
 * mid-refusal: measured for monitors, ~8 of 34 refusals lost their sentence
 * 60-400 ms after it painted and the keyboard fell to `<body>` (UX review round
 * 1, U2), and nothing about wakes makes them different — the two lists are
 * published on the same canonical frame. The pane BODY is above that gate and
 * never unmounts on list churn, so the whole interaction — the pending row, the
 * refusal, the in-flight flag and the per-row records — is owned there and the
 * section stays presentational: it renders rows from `details` and asks
 * `request` on a press.
 *
 * Ordinary requests write immediately. A protected question freezes both its
 * opener's viewport rect (the opener can unmount) and the requested targets.
 * Clear all excludes managed check-ins and follows the same guard as each row.
 * The shared writer records each outcome by handle + creation time: the backend
 * can re-mint the lowest free handle during the re-read. A protected single
 * refusal stays in its question; a mixed batch leaves each refusal on its row.
 *
 * ## Where the keyboard lands after a write (UX round 1, U1-U3)
 *
 * A landed cancel takes its row off the canonical list, and the control that
 * was pressed with it — the browser drops focus to `<body>`, which is the one
 * outcome the pane's own standard forbids. Every close path therefore hands the
 * keyboard to a resolved LANDING STOP (`wakeCancelLanding`): the pressed row's
 * own control while it is still a control (a dismissal or a refusal — the next
 * attempt is itself, U2), otherwise the successor row's control, otherwise the
 * pane ([`data-run-panel-pane`] — a programmatic focus container,
 * `run-panel.tsx`), never `<body>`.
 *
 * The card's dismissal fires the same resolution from the effect watching
 * `pending`; the one-press path fires it from the effect watching `onePress`.
 * Both ask "did focus fall through?" first — a focus that is already somewhere
 * real is left exactly where it is. The card's own element counts as nowhere on
 * the outside-press path (U3): the press's focus default lands AFTER this
 * commit, so at the instant the question closes the keyboard is still on the
 * card's Keep, and a check against `<body>` alone missed the one dismissal that
 * left nobody holding it. The dismissal's own default is cancelled at the
 * press (`wake-cancel-popover.tsx`) so it cannot steal the same landing on a
 * target that cannot hold focus (Q6).
 *
 * THE LANDING IS HELD ACROSS THE CHURN — AND ACROSS THE PANEL'S OWN UNMOUNT
 * (F13, then Q7). The canonical re-read this interaction fires re-renders the
 * pane with an EMPTY wakes list for a moment; and its reconnect can push an
 * `open{gap}` whose commit nulls `frontend` for a beat, takes `runDetails` with
 * it, and unmounts the WHOLE run panel — the hook, its effects and the node the
 * keyboard was just on, all at once (QA round 4 measured it: 4/13 natural
 * presses settled on `<body>`, the panel back 13–700 ms later, nothing
 * re-resolving). The watch therefore lives at MODULE scope, outside React: see
 * `holdWakeLanding` below for the ladder that never ends on `<body>`.
 *
 * Everything resets when the SESSION changes: wake handles are per-session
 * (`w1`..), so a pending row or a mark from one conversation must not be read
 * against another conversation's list.
 */
import { wakePromptHead } from "@features/schedules/scheduled-task-model";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { WakeRow } from "./run-detail-model";
import {
	type ScheduleCancelState,
	useScheduleCancel,
} from "./use-schedule-cancel";
import {
	type AidaWakeIdentity,
	type WakeControls,
	wakeControlMode,
	wakeRowKey,
} from "./wake-controls-model";

/*
 * THE LANDING STOPS, resolved from the DOM at the moment an outcome is known.
 * The pane's rows are the only surfaces that carry `[data-wake-cancel]` (the
 * Schedules page's lines do not), so a document query is pane-local, and the
 * same selector idiom the card path and the monitors' fallback already use.
 */

/** The pressed row's own control, by handle. */
const wakeCancelControl = (id: string): HTMLElement | null =>
	document.querySelector<HTMLElement>(`[data-wake-cancel="${CSS.escape(id)}"]`);

/**
 * The NEXT wake row's control after the pressed one, when a later row exists.
 *
 * The section's DOM order is its list order, and the pressed control is
 * DISABLED by its own mark while the re-read is in flight, so the successor is
 * the next control that can still take the keyboard. A pressed control that the
 * re-read already dropped has no position to count from and answers `null` -
 * the caller falls back.
 */
const successorWakeCancelControl = (id: string): HTMLElement | null => {
	const pressed = wakeCancelControl(id);
	if (pressed === null) return null;
	const controls = [
		...document.querySelectorAll<HTMLElement>("[data-wake-cancel]"),
	];
	for (let i = controls.indexOf(pressed) + 1; i < controls.length; i += 1) {
		if (!controls[i].hasAttribute("disabled")) return controls[i];
	}
	return null;
};

/** The Overview card or run-panel focus container (`tabIndex={-1}`). */
const wakePaneFocusTarget = (): HTMLElement | null =>
	document.querySelector<HTMLElement>('[data-overview-card="expanded"]') ??
	document.querySelector<HTMLElement>("[data-run-panel-pane]");

/**
 * Where a closed question's keyboard lands, for every outcome.
 *
 * The row's own control while it is still a control: a dismissal hands the
 * keyboard back to where the question came from, and a refusal's row stays
 * live as its own next attempt (U2). Otherwise the act landed (or is landing) -
 * the control is disabled by its mark or gone with the row - and the same act's
 * successor is the next row's control, else the pane itself (U1's rule).
 */
const wakeCancelLanding = (id: string): HTMLElement | null => {
	const control = wakeCancelControl(id);
	if (control !== null && !control.hasAttribute("disabled")) return control;
	return successorWakeCancelControl(id) ?? wakePaneFocusTarget();
};

/**
 * Whether the keyboard fell through after a close or a write, for the effects
 * below; the resolution itself decides where it lands.
 *
 * The arms:
 * - nothing, or the `<body>` — the browser dropped focus and nobody caught it;
 * - the CLOSING CARD's own element — the outside press (U3) resolves its focus
 *   default AFTER the commit that closed the question, so the card still holds
 *   it at the instant this is asked; a press on a real control keeps that
 *   control's own focus and is left alone (U2's rule);
 * - the pressed row's own control — whether the browser has moved off it yet is
 *   the engine's timing, not the outcome (`wakeCancelLanding` hands a live
 *   control back to itself, a no-op), and the resolution must not depend on
 *   that timing: jsdom keeps focus on a disabled button where Chromium blurs
 *   it (measured 2026-10-09), and the keyboard must land the same way in both;
 * - a DISABLED control — a control that cannot act is not holding the keyboard.
 */
const wakeFocusFellThrough = (active: Element | null, id: string): boolean =>
	active === null ||
	active === document.body ||
	active.closest("[data-wake-confirm]") !== null ||
	active === wakeCancelControl(id) ||
	(active instanceof HTMLElement &&
		"disabled" in active &&
		(active as { disabled: boolean }).disabled);

/*
 * THE LANDING'S WATCH, AT MODULE SCOPE (Q7) — outside React on purpose. F13
 * held a landing from inside the hook, and QA round 4 measured the limit of
 * that placement: the resync's `open{gap}` commit unmounts the panel the hook
 * lives in, taking the watch with it, and the keyboard settles on `<body>`
 * with nothing left to re-resolve. This registry outlives every unmount: one
 * watch at a time, armed when a landing moves the keyboard — a pane it can
 * see, the pane's own opener (the close destination `run-details-trigger.tsx`
 * uses), or a brief HOLD until the pane comes back (13–700 ms measured) rather
 * than camping on a stale landing — and a HOME keeps the guard alive (U5): the
 * resync churns in waves, so the guard re-arms on the node it just focused
 * until a real ending (the reader moves the keyboard, or the settle bound).
 */
let wakeLandingWatch: {
	id: string;
	node: HTMLElement;
	/**
	 * The conversation the landing belongs to. Handles collide across sessions
	 * by construction (`w1`..), so this is what tells a session BOUNDARY from
	 * the panel's own remount — and the remount is the pane's return (round 5).
	 */
	sessionId: string | null;
	/**
	 * The settle bound: set when the watch holds with no home on screen, and
	 * armed from the start on a re-arm (U5) — its timer ends the guard silently
	 * once the remounts stop.
	 */
	holdUntil: number | null;
} | null = null;
let wakeLandingObserver: MutationObserver | null = null;
let wakeLandingHoldTimer: ReturnType<typeof setTimeout> | null = null;

/** How long a home-less landing waits for the pane (or its opener) to return. */
const WAKE_LANDING_HOLD_MS = 3000;

/**
 * The pane, else its own opener. NOT the composer: it never unmounted, so a
 * landing there is the yank U1 exists to prevent, not a fallback.
 */
const wakeLandingHome = (): HTMLElement | null =>
	document.querySelector<HTMLElement>('[data-overview-card="expanded"]') ??
	document.querySelector<HTMLElement>("[data-run-panel-pane]") ??
	document.querySelector<HTMLElement>("[data-run-panel-trigger]");

const endWakeLandingWatch = (): void => {
	wakeLandingWatch = null;
	wakeLandingObserver?.disconnect();
	wakeLandingObserver = null;
	if (wakeLandingHoldTimer !== null) {
		clearTimeout(wakeLandingHoldTimer);
		wakeLandingHoldTimer = null;
	}
};

const checkWakeLandingWatch = (): void => {
	const watch = wakeLandingWatch;
	if (watch === null) return;
	if (watch.node.isConnected) return;
	if (!wakeFocusFellThrough(document.activeElement, watch.id)) {
		endWakeLandingWatch();
		return;
	}
	const home = wakeLandingHome();
	if (home !== null) {
		/*
		 * A HOME IS THERE — land it, and KEEP GUARDING (U5): the resync churns
		 * in WAVES, so the pane that receives the keyboard now can itself be
		 * replaced while the resync is still settling. UX round 2 measured the
		 * cost of ending here: the guard landed the pane, the fallback effect
		 * then read the pane as a real owner and declined its own watch (`no new
		 * observer follows the landing`), and the next wave removed the landed
		 * node — the keyboard sat on `<body>` for 70.5 ms with nothing left to
		 * re-resolve (1 of 10 churn samples, timing-dependent). The guard
		 * re-arms on the node it just focused, home or opener.
		 */
		home.focus();
		rearmWakeLandingWatch(watch.id, home, watch.sessionId);
		return;
	}
	/*
	 * NOWHERE TO LAND YET — the gate's gap, where the pane and its opener are
	 * both off screen. HOLD, bounded: the pane's return is itself a mutation,
	 * so this watcher sees it; past the bound it gives up rather than camping.
	 */
	if (watch.holdUntil === null) {
		watch.holdUntil = Date.now() + WAKE_LANDING_HOLD_MS;
		wakeLandingHoldTimer = setTimeout(
			endWakeLandingWatch,
			WAKE_LANDING_HOLD_MS,
		);
	}
};

/** Watch a landing's node from OUTSIDE the panel that just moved the keyboard. */
const holdWakeLanding = (
	id: string,
	node: HTMLElement,
	sessionId: string | null,
): void => {
	endWakeLandingWatch();
	wakeLandingWatch = { id, node, sessionId, holdUntil: null };
	wakeLandingObserver = new MutationObserver(checkWakeLandingWatch);
	wakeLandingObserver.observe(document.documentElement, {
		childList: true,
		subtree: true,
	});
};

/**
 * Re-arm the guard on the home a resolution just focused (U5). Its work — seeing
 * the resync's last wave through — is bounded like a hold's: the settle bound is
 * armed from the start, and a silent expiry moves nothing. A later gap keeps the
 * re-arm's remaining bound (the hold branch only starts one when it has none)
 * rather than extending it, so nothing camps.
 */
const rearmWakeLandingWatch = (
	id: string,
	node: HTMLElement,
	sessionId: string | null,
): void => {
	holdWakeLanding(id, node, sessionId);
	if (wakeLandingWatch === null) return;
	wakeLandingWatch.holdUntil = Date.now() + WAKE_LANDING_HOLD_MS;
	wakeLandingHoldTimer = setTimeout(endWakeLandingWatch, WAKE_LANDING_HOLD_MS);
};

/**
 * The session boundary: close a watch that belongs to ANOTHER conversation —
 * and keep one that belongs to this one, because the reset effect's other
 * caller is the panel's own MOUNT (round 5, measured live: the remount runs
 * this 4–11 ms before the pane's return is delivered, and an unconditional
 * clear disarmed the hold right there — 2/2 staged and 4/12 natural presses
 * settled on `<body>`, every one of them a churn sample). The remount IS the
 * pane's return, so its own conversation's landing must survive it.
 */
const endWakeLandingWatchUnless = (sessionId: string | null): void => {
	if (wakeLandingWatch !== null && wakeLandingWatch.sessionId === sessionId)
		return;
	endWakeLandingWatch();
};

/**
 * Unconditional close — the hard reset (and the test harness's per-case
 * cleanup).
 */
export const clearWakeLanding = (): void => endWakeLandingWatch();

/** The pressed control's viewport box, frozen at press time. */
export type WakeAnchorRect = {
	left: number;
	top: number;
	bottom: number;
	right: number;
};

/** How a press was classified by the section's model. */
export type WakeCancelIntent =
	/** Ordinary row: one press, one write, no question (see the header). */
	| { mode: "one-click" }
	/** The chief of staff's: open the confirmation instead of writing. */
	| { mode: "confirm"; named: boolean; anchor: WakeAnchorRect };

export type WakeRowCancelState = ScheduleCancelState;

/** What the section consumes from the pane body. */
export type WakeCancelSection = {
	busy: boolean;
	request: (row: WakeRow, intent: WakeCancelIntent) => void;
	/** The row's cancel state now, or `undefined` for the plain control. */
	stateFor: (row: WakeRow) => WakeRowCancelState | undefined;
};

/** The confirmation's props, spread onto `WakeCancelPopover`. */
export type WakeCancelPopoverProps = {
	open: boolean;
	bulk: boolean;
	named: boolean;
	name: string;
	/** The pressed wake's prompt head, by value (`“…” will not fire again.`). */
	head: string;
	anchor: WakeAnchorRect | null;
	refusal: string | null;
	refusalSeq: number;
	busy: boolean;
	onConfirm: () => void;
	/**
	 * `pressKeepsFocus` marks a dismissal whose press points at a focusable
	 * target: the default is landing the keyboard THERE, so the landing stands
	 * down (F15).
	 */
	onCancel: (options?: { pressKeepsFocus?: boolean }) => void;
};

export type WakeCancelInteraction = {
	section: WakeCancelSection;
	popover: WakeCancelPopoverProps;
	canClearAll: boolean;
	clearAll: (button: HTMLButtonElement) => void;
};

export const useWakeCancel = ({
	sessionId,
	controls,
	identity,
	wakes,
}: {
	sessionId: string | null;
	controls: WakeControls;
	identity: AidaWakeIdentity;
	wakes: readonly WakeRow[];
}): WakeCancelInteraction => {
	const { busy, stateFor, write, clearRefusal } = useScheduleCancel<WakeRow>(
		sessionId,
		controls,
		wakeRowKey,
	);
	const [pending, setPending] = useState<{
		rows: readonly WakeRow[];
		bulk: boolean;
		head: string;
		named: boolean;
	} | null>(null);
	const [anchor, setAnchor] = useState<WakeAnchorRect | null>(null);
	const [refusal, setRefusal] = useState<string | null>(null);
	/*
	 * A COUNTER rather than a boolean, because the confirmation takes the signal
	 * as a CHANGE: a second refusal has to move the keyboard back to Keep again,
	 * and a boolean already true would be no change at all.
	 */
	const [refusalSeq, setRefusalSeq] = useState(0);
	// Dismissing a bulk question should restore the header action, not a row.
	const bulkOpener = useRef<HTMLButtonElement | null>(null);
	const lastPressedIdRef = useRef<string | null>(null);

	/*
	 * The ONE-PRESS write's last settled attempt, as the trigger for the focus
	 * handoff below. A counter, not a boolean: a second attempt on the same row
	 * (a refused press, then another) has to be a second change, or the second
	 * landing never runs (the `refusalSeq` rule). Distinct from `pending`, which
	 * this path never sets.
	 */
	const [onePress, setOnePress] = useState<{
		id: string;
		sessionId: string | null;
		seq: number;
	} | null>(null);
	/** Focus a resolved landing, and hold it against every churn that can take it. */
	const landWake = useCallback((id: string, sessionId: string | null) => {
		const target = wakeCancelLanding(id);
		if (target === null) return;
		target.focus();
		holdWakeLanding(id, target, sessionId);
	}, []);

	/*
	 * THE PRESS'S OWN KEYBOARD, when the dismissing press points at something
	 * that can take focus (F15): the press default is landing there, so the
	 * landing stands down rather than stealing the keyboard first. Consumed by
	 * the fallback effect below — one dismissal, one read — and reset with the
	 * rest of the interaction on a session switch.
	 */
	const pressKeepsFocusRef = useRef(false);

	/*
	 * A session boundary closes everything this interaction holds — and, for the
	 * module watch, only a boundary does (`endWakeLandingWatchUnless`; round 5:
	 * this effect also runs on the panel's own remount, which is the pane's
	 * return, and the body now READS `sessionId`, so no dependency suppression
	 * is needed for it either). Declared before the fallback effect so a switch
	 * nulls the row id before the fallback can read it (effects run in
	 * declaration order).
	 */
	useLayoutEffect(() => {
		setPending(null);
		setAnchor(null);
		setRefusal(null);
		setOnePress(null);
		/*
		 * SESSION-BOUNDARY clear, not unconditional: this effect also runs on
		 * every MOUNT, and the panel's remount is the pane's return — clearing
		 * here disarmed the landing hold just before it (round 5). A watch for
		 * another conversation still goes.
		 */
		endWakeLandingWatchUnless(sessionId);
		pressKeepsFocusRef.current = false;
		lastPressedIdRef.current = null;
		bulkOpener.current = null;
	}, [sessionId]);

	/*
	 * FOCUS FALLS BACK TO THE RESOLVED LANDING STOP (the header's rules). The
	 * popover restores focus to the opener it captured while that opener is
	 * still connected; when it could not (the opener went away with its row, or
	 * the layer never held one), the landing resolution replaces it. Only when
	 * focus FELL THROUGH: a focus already restored, or moved somewhere real, is
	 * left exactly where it is.
	 */
	useEffect(() => {
		if (pending !== null) return;
		const id = lastPressedIdRef.current;
		const pressKeepsFocus = pressKeepsFocusRef.current;
		pressKeepsFocusRef.current = false;
		if (id === null) return;
		/*
		 * A PRESS THAT POINTS AT SOMETHING FOCUSABLE KEEPS ITS OWN KEYBOARD
		 * (F15): its default is landing there, so the landing stands down rather
		 * than stealing it first. Consumed above, before the guard, so a stale
		 * flag can never suppress a later landing.
		 */
		if (pressKeepsFocus) return;
		if (!wakeFocusFellThrough(document.activeElement, id)) return;
		if (bulkOpener.current?.isConnected) {
			bulkOpener.current.focus();
			return;
		}
		landWake(id, sessionId);
	}, [pending, landWake, sessionId]);

	const onePressWrite = (rows: readonly WakeRow[]) => {
		void write(rows, () =>
			setOnePress((prev) => ({
				id: rows[0].id,
				sessionId,
				seq: (prev?.seq ?? 0) + 1,
			})),
		);
	};

	const request = (row: WakeRow, intent: WakeCancelIntent) => {
		if (busy || pending) return;
		bulkOpener.current = null;
		lastPressedIdRef.current = row.id;
		setRefusal(null);
		if (intent.mode === "one-click") {
			onePressWrite([row]);
			return;
		}
		clearRefusal(row);
		setPending({
			rows: [row],
			bulk: false,
			head: wakePromptHead(row.message),
			named: intent.named,
		});
		setAnchor(intent.anchor);
	};

	// Classify against the whole list, including managed rows beyond the
	// disclosure cap. Those rows affect the guard but can never be targets.
	const context = {
		sessionId,
		wakeIds: wakes.map((row) => row.id),
		aida: identity,
	};
	const targets = wakes.filter(
		(row) =>
			wakeControlMode(row.id, context) !== "managed" &&
			stateFor(row)?.kind !== "cancelled",
	);
	const canClearAll = !!sessionId && targets.length > 1;
	const clearAll = (button: HTMLButtonElement) => {
		if (!canClearAll || busy || pending) return;
		if (
			!targets.some((row) => wakeControlMode(row.id, context) === "confirm")
		) {
			onePressWrite(targets);
			return;
		}
		lastPressedIdRef.current = targets[0].id;
		bulkOpener.current = button;
		setRefusal(null);
		setPending({ rows: targets, bulk: true, head: "", named: false });
		setAnchor(button.getBoundingClientRect());
	};

	const dismiss = useCallback(
		(options?: { pressKeepsFocus?: boolean }) => {
			/*
			 * Unreachable while a write is in flight — the confirmation disables both
			 * buttons and refuses Escape, an outside click and the corner X — and kept
			 * as the guard that makes that a rule rather than a coincidence.
			 */
			if (busy) return;
			pressKeepsFocusRef.current = options?.pressKeepsFocus === true;
			setPending(null);
			setAnchor(null);
			setRefusal(null);
		},
		[busy],
	);

	const confirm = () => {
		if (!pending || busy) return;
		// Never widen a pending bulk question to include newly armed wakes or
		// a replacement schedule that inherited one of the original handles.
		const currentKeys = new Set(targets.map(wakeRowKey));
		const rows = pending.bulk
			? pending.rows.filter((row) => currentKeys.has(wakeRowKey(row)))
			: pending.rows;
		if (!rows.length) {
			dismiss();
			return;
		}
		void write(rows, (detail) => {
			if (detail !== null && !pending.bulk) {
				// The single protected refusal already has a live region in the
				// question. Don't announce it again underneath the card.
				clearRefusal(rows[0]);
				setRefusal(detail);
				setRefusalSeq((seq) => seq + 1);
				return;
			}
			bulkOpener.current = null;
			setPending(null);
			setAnchor(null);
			setRefusal(null);
		});
	};

	/*
	 * THE ONE-PRESS WRITE'S OWN LANDING (U1). Its row may be marked and disabled,
	 * or already re-read away, by the time this runs — `wakeCancelLanding`
	 * resolves both to the successor, else the pane. A refused attempt's row is
	 * live again and its own control takes the keyboard back (U2).
	 */
	useEffect(() => {
		if (onePress === null || onePress.sessionId !== sessionId) return;
		if (!wakeFocusFellThrough(document.activeElement, onePress.id)) return;
		landWake(onePress.id, sessionId);
	}, [onePress, landWake, sessionId]);

	return {
		section: { request, stateFor, busy },
		canClearAll,
		clearAll,
		popover: {
			open: pending !== null && anchor !== null,
			bulk: pending?.bulk ?? false,
			named: pending?.named ?? false,
			name: identity.name,
			head: pending?.head ?? "",
			anchor,
			refusal,
			refusalSeq,
			busy,
			onConfirm: confirm,
			onCancel: dismiss,
		},
	};
};
