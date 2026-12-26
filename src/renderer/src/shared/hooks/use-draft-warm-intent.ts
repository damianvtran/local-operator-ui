import {
	type ChatDraft,
	hasDraftWarmInput,
	rearmActiveDraftWarm,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useConversationInputStore } from "@shared/store/conversation-input-store";
import { useEffect } from "react";

/** Dictation writes the box without a DOM edit, and a picker can invalidate an
 * already warm draft without changing the box. Observe those two edges, not
 * every character or a warm receipt (a stream 404 rotates the mint key too). */
export function useDraftWarmIntent(draft: ChatDraft | undefined, cwd: string) {
	const key = draft?.key;
	const selection = draft?.createRequestId;
	const entered = useConversationInputStore((state) =>
		key ? hasDraftWarmInput(state.inputByConversation[key]) : false,
	);
	useEffect(() => {
		if (!key || !entered) return;
		// Target, model and device picks rotate the create key. The directory
		// is shared, so check it separately. Never act on a superseded render.
		const state = useCanonicalSessionsStore.getState();
		if (state.cwd === cwd && state.drafts[key]?.createRequestId === selection)
			rearmActiveDraftWarm(key);
	}, [key, entered, selection, cwd]);
	// Send owns engagement as soon as it starts create. Keep the bridge for
	// adoption, but don't start a speculative warm on an open that lost to Send.
	return draft?.pending || draft?.sessionId || draft?.peer
		? undefined
		: draft?.warmId;
}
