import { desktopResult } from "@shared/api/local-operator/desktop-api";
import type { RadientTranscriptionResponseData } from "@shared/api/local-operator/types";
import {
	useCredentials,
	type useRadientCredentialProbe,
} from "@shared/hooks/use-credentials";
import {
	paneDraftKey,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { draftDictation } from "./session-status/dictation-cost";

type Paths = { path?: string; rungs?: { path: string; available: boolean }[] };

/** Audio sidecar can carry audio on a send, but can't produce editable text.
 * Let the server choose among available transcription routes, never pin one. */
export function hasTranscriber(paths: Paths): boolean {
	const provider = (path: unknown) =>
		typeof path === "string" && path.startsWith("provider_stt_");
	return (
		provider(paths.path) ||
		(Array.isArray(paths.rungs) &&
			paths.rungs.some(
				(rung) => rung?.available === true && provider(rung.path),
			))
	);
}

/** A recording made while an earlier first Send is creating the session
 * belongs to the next message. The earlier prompt's claims are frozen and
 * its draft row will retire. Follow that create (never a warm ID) until it
 * publishes its actual ID, or fails and leaves an ordinary draft. */
export function pendingDictationSession(key: string, signal: AbortSignal) {
	const draft = useCanonicalSessionsStore.getState().drafts[key];
	if (!draft?.pending || draft.sessionId) return draft?.sessionId;
	return new Promise<string | undefined>((resolve) => {
		const finish = (id?: string) => {
			unsubscribe();
			signal.removeEventListener("abort", abort);
			resolve(id);
		};
		const abort = () => finish();
		const unsubscribe = useCanonicalSessionsStore.subscribe((state) => {
			const row = state.drafts[key];
			if (!row?.pending || row.sessionId) finish(row?.sessionId);
		});
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
}

/** The callback holds the origin, including for Send Recording after a switch.
 * A prewarmed id is not a session. Never create a row for a discarded draft. */
export function recordDictation(
	key: string,
	result: RadientTranscriptionResponseData,
) {
	const store = useCanonicalSessionsStore.getState();
	const draft = store.drafts[key];
	const item = draftDictation(result);
	// A take begun before paid confirmation can finish afterwards. Keep the
	// editable transcription, but never bind an unsupported audio receipt.
	if (!draft || draft.cloudPreparation || !item) return;
	const takes = draft.dictation ?? [];
	if (
		takes.some(
			(take) =>
				take.recordId === item.recordId ||
				(item.receiptId && take.receiptId === item.receiptId),
		)
	)
		return;
	store.updateDraft(key, { dictation: [...takes, item] });
}

export function useChatDictation(
	key: string,
	sessionId: string | undefined,
	advertised: boolean,
	probe: ReturnType<typeof useRadientCredentialProbe>,
) {
	// Credentials are already read by the legacy probe. Changes to either a
	// session or a BYOK key must invalidate the path read, not just Radient's.
	const { data } = useCredentials();
	const online = probe.speechBlock !== "offline";
	const paths = useQuery({
		queryKey: ["desktop", "stt.paths", probe.hasRadientSession, data?.keys],
		queryFn: () => desktopResult<Paths>({ op: "stt.paths" }),
		enabled: advertised && online,
		refetchOnWindowFocus: false,
	});
	// The panel starts using the session ID at create, but a refused first
	// message still belongs to its staged row. Edit and Send must agree on
	// that owner even when the pane was reopened through the sidebar.
	const owner = useCanonicalSessionsStore((state) =>
		sessionId ? paneDraftKey(null, sessionId, state.drafts) : key,
	);
	const takes = useCanonicalSessionsStore((state) =>
		owner ? state.drafts[owner]?.dictation : undefined,
	);
	const available =
		online &&
		(paths.data ? hasTranscriber(paths.data) : probe.canUseRadientSpeech);
	return useMemo(
		() =>
			advertised
				? {
						available,
						noProvider: online && paths.data !== undefined && !available,
						sessionId,
						pendingSession: sessionId
							? undefined
							: (signal: AbortSignal) => pendingDictationSession(key, signal),
						takes,
						record: sessionId
							? undefined
							: (result: RadientTranscriptionResponseData) =>
									recordDictation(key, result),
						clear: () => {
							const store = useCanonicalSessionsStore.getState();
							if (owner && store.drafts[owner]?.dictation)
								store.updateDraft(owner, { dictation: undefined });
						},
					}
				: undefined,
		[advertised, online, paths.data, available, sessionId, takes, key, owner],
	);
}

export type ChatDictation = ReturnType<typeof useChatDictation>;
