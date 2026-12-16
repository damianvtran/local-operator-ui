/**
 * Ambient composer context for interactive inline generative UI cards
 * (`actions` prompt tiles and `preferences` cards) rendered inside
 * `CanonicalTranscript`.
 *
 * Passed via context rather than threaded through every memoized markdown row
 * so streaming deltas never invalidate row memoization. Read-only panes
 * (library previews, child run readers, unavailable sessions) omit the
 * provider so reply controls render gracefully disabled.
 */

import { type ReactNode, createContext, useContext, useMemo } from "react";

import type { StoreApi } from "zustand";
import type {
	InlinePreferenceTextField,
	InlinePreferences,
} from "./inline-ui-parts";

export type AnswerSheet = {
	values: Record<string, string | string[]>;
	sending: boolean;
	sent: boolean;
};

// The card and the composer share one answer sheet, not a transcript-wide
// subscription. Typing in one answer must not re-render the whole conversation.
export type InlineReply =
	| {
			kind: "prompt";
			source: string;
			label: string;
			text: string;
			onAccepted: () => void;
	  }
	| {
			kind: "preferences";
			source: string;
			card: InlinePreferences;
			sheet: StoreApi<AnswerSheet>;
			field?: InlinePreferenceTextField;
	  };

/** True means staged, never sent. Only the composer can acknowledge admission. */
// Dismissing a different card is a no-op. False refuses dismissal while its
// send is in flight; cancellation never invokes an acceptance callback.
export type ComposeInlineReply = (
	reply: InlineReply | { kind: "cancel"; source: string },
) => boolean;
export type InlineUiContextValue = { onComposeReply?: ComposeInlineReply };

const InlineUiContext = createContext<InlineUiContextValue>({});

export function InlineUiProvider({
	onComposeReply,
	children,
}: InlineUiContextValue & { children: ReactNode }) {
	const value = useMemo(() => ({ onComposeReply }), [onComposeReply]);
	return (
		<InlineUiContext.Provider value={value}>
			{children}
		</InlineUiContext.Provider>
	);
}

export function useInlineUiContext(): InlineUiContextValue {
	return useContext(InlineUiContext);
}
