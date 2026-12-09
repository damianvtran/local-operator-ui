import {
	type AskBarMode,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	askBarMinimized,
	askOpenAnnouncement,
	askSettledAnnouncement,
	decideAskBarAutoExpand,
} from "./ask-open-policy";
import type { AskQueueView } from "./ask-queue";
import { openAskIds, openAskSetKey } from "./components/asks/ask-bar-model";

/**
 * Drives the per-conversation expanded/minimized state and screen-reader
 * announcements for the above-composer Session `<AskBar>` (`redesign-spec.md` §5.5).
 *
 * Rules:
 * 1. Auto-expands whenever a conversation has open answerable asks — UNLESS the
 *    user explicitly minimized that exact set of ask IDs (or a superset of it).
 * 2. When a NEW open ask ID arrives (not present in the minimized set), forgets
 *    the old minimized record and re-expands automatically.
 * 3. NEVER steals keyboard focus from the composer (holds zero `.focus()` calls).
 * 4. Works at every window width (`>= 800px`) with no overlay suppression because
 *    the Ask Bar sits in-flow above the composer and never inerts the chat.
 * 5. Returns the polite `<output aria-live="polite">` sentence (`announcement`)
 *    spoken once per policy auto-expand and on the waiting -> settled edge.
 */
export const useAskOpenPolicy = ({
	sessionId,
	view,
}: {
	sessionId: string | undefined;
	/** Accepted for caller symmetry; the in-flow Ask Bar never yields to composer text. */
	composerId?: string | undefined;
	view: AskQueueView;
}): {
	mode: AskBarMode;
	setMode: (next: AskBarMode) => void;
	announcement: string;
} => {
	const [announcement, setAnnouncement] = useState("");
	const storedMode = useUiPreferencesStore((state) =>
		sessionId ? state.askBarModeBySession[sessionId] : undefined,
	);
	const setAskBarMode = useUiPreferencesStore((state) => state.setAskBarMode);

	const openIds = useMemo(() => openAskIds(view.rows), [view.rows]);
	const setKey = useMemo(() => openAskSetKey(view.rows), [view.rows]);

	const openIdsRef = useRef<readonly string[]>(openIds);
	openIdsRef.current = openIds;
	const setKeyRef = useRef(setKey);
	setKeyRef.current = setKey;

	const lastObservedSessionRef = useRef<string | undefined>(sessionId);
	const lastObservedSetKeyRef = useRef<string>(setKey);
	const prevStoredModeRef = useRef<AskBarMode | undefined | null>(null);
	const lastAnnouncedSetKeyRef = useRef<string | null>(null);
	const userExpandedSetKeyRef = useRef<string | null>(null);

	if (lastObservedSessionRef.current !== sessionId) {
		lastObservedSessionRef.current = sessionId;
		lastObservedSetKeyRef.current = setKey;
		prevStoredModeRef.current = null;
		lastAnnouncedSetKeyRef.current = null;
		userExpandedSetKeyRef.current = null;
	}

	const decision = decideAskBarAutoExpand({
		sessionId,
		published: view.published,
		openAskIds: openIds,
		minimized: askBarMinimized,
	});

	// An external minimizer (e.g., `panel.ask` toggle while mounted) transitions
	// `storedMode` from `"expanded"` to `"minimized"` for the current ask set
	// before our effect runs; honor it immediately while letting fresh mounts or
	// returning visits decide strictly from `askBarMinimized` so a new ask ID
	// that arrived while unmounted always re-expands.
	const minimizedExternallyForSameSet =
		prevStoredModeRef.current === "expanded" &&
		storedMode === "minimized" &&
		setKey !== "" &&
		setKey === lastObservedSetKeyRef.current;

	const mode: AskBarMode =
		decision.action === "stay-minimized" || minimizedExternallyForSameSet
			? "minimized"
			: "expanded";

	const setMode = useCallback(
		(next: AskBarMode) => {
			if (!sessionId) return;
			if (next === "minimized") {
				if (openIdsRef.current.length > 0) {
					askBarMinimized.record(sessionId, openIdsRef.current);
				}
				setAskBarMode(sessionId, "minimized");
				setAnnouncement("");
				return;
			}
			askBarMinimized.forget(sessionId);
			userExpandedSetKeyRef.current = setKeyRef.current;
			setAskBarMode(sessionId, "expanded");
		},
		[sessionId, setAskBarMode],
	);

	const prevModeRef = useRef<AskBarMode>(mode);
	const wasWaitingRef = useRef<boolean>(openIds.length > 0);

	useEffect(() => {
		if (!sessionId) {
			setAnnouncement("");
			wasWaitingRef.current = false;
			prevStoredModeRef.current = null;
			return;
		}

		const prevSetKey = lastObservedSetKeyRef.current;
		const prevStoredMode = prevStoredModeRef.current;
		lastObservedSetKeyRef.current = setKey;
		prevStoredModeRef.current = storedMode;

		// Catch an external writer that transitioned expanded -> minimized for this exact set.
		if (
			prevStoredMode === "expanded" &&
			storedMode === "minimized" &&
			openIds.length > 0 &&
			prevSetKey === setKey &&
			!askBarMinimized.isMinimizedFor(sessionId, openIds)
		) {
			askBarMinimized.record(sessionId, openIds);
			setAnnouncement("");
			prevModeRef.current = "minimized";
			wasWaitingRef.current = true;
			return;
		}

		if (decision.action === "idle") {
			// Clear minimized memory once the queue is genuinely empty (not an unread
			// or rowless tally-only frame).
			if (view.published && view.open === 0 && openIds.length === 0) {
				askBarMinimized.forget(sessionId);
			}
			if (
				wasWaitingRef.current &&
				prevModeRef.current === "expanded" &&
				view.published &&
				view.waiting === 0 &&
				view.open === 0 &&
				view.delivering === 0
			) {
				setAnnouncement(askSettledAnnouncement(view));
			} else if (view.waiting === 0 && view.open === 0) {
				setAnnouncement("");
			}
			wasWaitingRef.current = false;
			prevModeRef.current = storedMode ?? "expanded";
			return;
		}

		if (decision.action === "stay-minimized") {
			if (storedMode !== "minimized") {
				setAskBarMode(sessionId, "minimized");
			}
			if (prevModeRef.current === "expanded") {
				setAnnouncement("");
			}
			prevModeRef.current = "minimized";
			wasWaitingRef.current = true;
			return;
		}

		// decision.action === "expand": a new or un-minimized open ask set is live.
		askBarMinimized.forget(sessionId);
		if (storedMode !== "expanded") {
			setAskBarMode(sessionId, "expanded");
		}
		if (
			lastAnnouncedSetKeyRef.current !== setKey &&
			userExpandedSetKeyRef.current !== setKey
		) {
			lastAnnouncedSetKeyRef.current = setKey;
			setAnnouncement(askOpenAnnouncement(view));
		}
		prevModeRef.current = "expanded";
		wasWaitingRef.current = true;
	}, [
		sessionId,
		view,
		openIds,
		setKey,
		decision.action,
		storedMode,
		setAskBarMode,
	]);

	return { mode, setMode, announcement };
};
