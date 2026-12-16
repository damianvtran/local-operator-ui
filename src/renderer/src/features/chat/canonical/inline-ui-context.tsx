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

import {
	type ReactNode,
	createContext,
	useContext,
	useMemo,
	useState,
} from "react";

import { type StoreApi, createStore } from "zustand";
import type {
	InlineActions,
	InlinePreferenceTextField,
	InlinePreferences,
} from "./inline-ui-parts";

export type AnswerSheet = {
	values: Record<string, string | string[]>;
	sending: boolean;
	sent: boolean;
	dismissed?: boolean;
	sentIndices?: ReadonlySet<number>;
};

// The card and the composer share one answer sheet, not a transcript-wide
// subscription. Typing in one answer must not re-render the whole conversation.
export type InlineReply =
	| {
			kind: "prompt";
			sheet?: StoreApi<AnswerSheet>;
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
type ReplyCard = InlineActions | InlinePreferences;

// Ordinal rather than offset or heading: several widgets may share either one.
export function inlineCardSlot(recordId: string, ordinal: number) {
	return JSON.stringify([recordId, ordinal]);
}

function createSheet(card: ReplyCard) {
	const values: AnswerSheet["values"] = Object.create(null);
	if (card.type === "preferences") {
		for (const field of card.fields) {
			values[field.id] =
				field.kind === "multi"
					? [...(field.default ?? [])]
					: (field.default ?? "");
		}
	}
	return createStore<AnswerSheet>(() => ({
		values,
		sending: false,
		sent: false,
	}));
}

// The provider outlives virtual rows and conversation switches. No answers in
// global or persisted state, and a corrected payload never inherits old answers.
function createRegistry() {
	const entries = new Map<
		string,
		{ card: ReplyCard; source: string; sheet: StoreApi<AnswerSheet> }
	>();
	return (conversation: string | null, slot: string, card: ReplyCard) => {
		const key = JSON.stringify([conversation, slot]);
		const previous = entries.get(key);
		// Steady-state streaming retains immutable payload references. Only
		// compare content for a replay/replacement; never expose it as an ID.
		if (
			previous &&
			(previous.card === card ||
				JSON.stringify(previous.card) === JSON.stringify(card))
		)
			return previous;
		const entry = {
			card,
			source: crypto.randomUUID(),
			sheet: createSheet(card),
		};
		entries.set(key, entry);
		return entry;
	};
}

export type InlineUiContextValue = {
	onComposeReply?: ComposeInlineReply;
	conversation?: string | null;
	registry?: ReturnType<typeof createRegistry>;
};

const InlineUiContext = createContext<InlineUiContextValue>({});

export function InlineUiProvider({
	onComposeReply,
	conversation = null,
	children,
}: InlineUiContextValue & { children: ReactNode }) {
	const [registry] = useState(createRegistry);
	const value = useMemo(
		() => ({ onComposeReply, conversation, registry }),
		[onComposeReply, conversation, registry],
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

export function useInlineAnswer(
	value: ReplyCard,
	slot: string | undefined,
	id: string,
) {
	const { onComposeReply, conversation, registry } = useInlineUiContext();
	const entry = useMemo(
		() =>
			slot && registry
				? registry(conversation ?? null, slot, value)
				: { source: id, sheet: createSheet(value) },
		[conversation, slot, registry, value, id],
	);
	return { onComposeReply, ...entry };
}
