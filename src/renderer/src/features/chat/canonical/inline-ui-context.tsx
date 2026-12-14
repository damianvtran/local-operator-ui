/**
 * Ambient prompt-send context for interactive inline generative UI cards
 * (`actions` prompt tiles and `preferences` cards) rendered inside
 * `CanonicalTranscript`.
 *
 * Passed via context rather than threaded through every memoized markdown row
 * so streaming deltas never invalidate row memoization. Read-only panes
 * (library previews, child run readers, unavailable sessions) omit the
 * provider so interactive send controls render gracefully disabled.
 */

import { type ReactNode, createContext, useContext, useMemo } from "react";

export type InlineUiContextValue = {
	onSendPrompt?: (
		text: string,
	) => Promise<boolean | undefined> | Promise<void> | boolean | void;
};

const InlineUiContext = createContext<InlineUiContextValue>({});

export function InlineUiProvider({
	onSendPrompt,
	children,
}: {
	onSendPrompt?: (
		text: string,
	) => Promise<boolean | undefined> | Promise<void> | boolean | void;
	children: ReactNode;
}) {
	const value = useMemo<InlineUiContextValue>(
		() => ({ onSendPrompt }),
		[onSendPrompt],
	);
	return (
		<InlineUiContext.Provider value={value}>
			{children}
		</InlineUiContext.Provider>
	);
}

export function useInlineUiContext(): InlineUiContextValue {
	return useContext(InlineUiContext);
}
