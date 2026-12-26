import { windowAttention } from "@shared/lib/window-attention";
import {
	type ChatDraft,
	chatViewId,
	hasDraftWarmInput,
	needsDraftWarm,
	rearmActiveDraftWarm,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useCallback, useLayoutEffect, useRef } from "react";

/** Keep speculation out of both the edit and its React commit. The first rAF
 * still precedes paint; the second gives that frame a chance to present. Never
 * move the deadline on subsequent edits, even when typing continuously. */
export function useDraftWarmIntent(
	draft: ChatDraft | undefined,
	cwd: string,
	sessionId: string | undefined,
	warm: () => void,
) {
	const key = sessionId ? undefined : draft?.key;
	const selection = draft?.createRequestId;
	const enabled = useCanonicalSessionsStore(
		(state) => !!key && state.draftWarmable,
	);
	// A minted id may have opened while unattended. Only a fresh edit can
	// spend that missed opportunity; restoring the window is not intent.
	const deferredWarm = useRef<((id: string) => void) | null>(null);
	const frame = useRef<number | null>(null);
	const cancelWarm = useCallback(() => {
		if (frame.current !== null) cancelAnimationFrame(frame.current);
		frame.current = null;
	}, []);
	const onComposerInput = useCallback(() => {
		if (
			frame.current !== null ||
			document.hidden ||
			!windowAttention.attended()
		)
			return;
		if (
			!sessionId &&
			(!enabled || !key || (!deferredWarm.current && !needsDraftWarm(key)))
		)
			return;
		const run = () => {
			frame.current = null;
			if (document.hidden || !windowAttention.attended()) return;
			const state = useCanonicalSessionsStore.getState();
			if (sessionId) {
				const row =
					useConversationInputStore.getState().inputByConversation[sessionId];
				if (
					chatViewId(state) === sessionId &&
					!row?.inFlight &&
					hasDraftWarmInput(row)
				)
					warm();
			} else if (
				key &&
				state.cwd === cwd &&
				state.drafts[key]?.createRequestId === selection
			) {
				rearmActiveDraftWarm(key, deferredWarm.current);
			}
		};
		frame.current = requestAnimationFrame(() => {
			frame.current = requestAnimationFrame(run);
		});
	}, [key, selection, cwd, enabled, sessionId, warm]);

	// Electron can leave document.visibilityState visible while minimized,
	// and a suspended frame must not wake up as fresh intent on restore.
	useLayoutEffect(() => {
		const off = windowAttention.subscribe((attended) => {
			if (!attended) cancelWarm();
		});
		document.addEventListener("visibilitychange", cancelWarm);
		return () => {
			off();
			document.removeEventListener("visibilitychange", cancelWarm);
		};
	}, [cancelWarm]);

	useLayoutEffect(() => {
		if (!key || !enabled) return cancelWarm;
		// Dictation and pasted chips can arrive without a DOM edit. Observe the
		// box imperatively: publishing its first character must not render the
		// entire session panel. A picker or late capability can be the last edge.
		if (
			hasDraftWarmInput(
				useConversationInputStore.getState().inputByConversation[key],
			)
		)
			onComposerInput();
		const unsubscribe = useConversationInputStore.subscribe(
			(next, previous) => {
				const row = next.inputByConversation[key];
				const before = previous.inputByConversation[key];
				if (
					row?.currentInput !== before?.currentInput ||
					row?.attachments !== before?.attachments
				)
					onComposerInput();
			},
		);
		return () => {
			unsubscribe();
			cancelWarm();
		};
	}, [key, enabled, onComposerInput, cancelWarm]);

	// Send owns engagement as soon as it starts create. Keep the bridge for
	// adoption, but don't start a speculative warm on an open that lost to Send.
	const warmDraftId =
		draft?.pending || draft?.sessionId || draft?.peer
			? undefined
			: draft?.warmId;
	return { warmDraftId, onComposerInput, cancelWarm, deferredWarm };
}
