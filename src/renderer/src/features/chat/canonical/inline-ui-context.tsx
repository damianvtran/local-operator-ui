/**
 * Ambient composer context for interactive inline generative UI cards
 * (`actions` prompt tiles, `preferences` cards, and provider-login adapters)
 * rendered inside `CanonicalTranscript`.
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

import {
	isInlineCardDismissed,
	writeInlineCardDismissed,
} from "@shared/store/inline-card-dismissals";
import { type StoreApi, createStore } from "zustand";
import type {
	InlineActions,
	InlinePreferenceTextField,
	InlinePreferences,
} from "./inline-ui-parts";

export type PromptDraft = { text: string; typed: boolean; dictated: boolean };

export type AnswerSheet = {
	// Prompt labels and generated text need not be unique. A sheet belongs to
	// one card payload in one conversation; the index identifies its action.
	promptDrafts?: ReadonlyMap<number, PromptDraft>;
	values: Record<string, string | string[]>;
	sending: boolean;
	sent: boolean;
	dismissed?: boolean;
	// A failed optimistic send has a remedy on the transcript, not a second
	// Send on the card. This is neither in-flight nor confirmed delivery.
	rowOwned?: boolean;
	sentIndices?: ReadonlySet<number>;
};

// The card and the composer share one answer sheet, not a transcript-wide
// subscription. Typing in one answer must not re-render the whole conversation.
export type InlineReply =
	| {
			kind: "prompt";
			sheet: StoreApi<AnswerSheet>;
			index: number;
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

export type ChatSendOptions = {
	originBound?: boolean;
	inlineReply?: true;
	inlineSource?: InlineReply;
};

/** True means staged, never sent. Only admission can acknowledge delivery. */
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

function createSheet(card: ReplyCard, dismissed = false) {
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
		...(dismissed ? { dismissed: true } : {}),
	}));
}

// The provider outlives virtual rows and conversation switches. Answer drafts
// stay in memory only (never in global or persisted state), while non-sensitive
// dismissal state persists per conversation and payload fingerprint across
// conversation switches and reloads. A corrected payload never inherits old
// answers or a stale dismissal.
function createRegistry() {
	const entries = new Map<
		string,
		{ card: ReplyCard; source: string; sheet: StoreApi<AnswerSheet> }
	>();
	const unsubscribes = new Map<string, () => void>();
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
		if (previous) {
			unsubscribes.get(key)?.();
			unsubscribes.delete(key);
			writeInlineCardDismissed(conversation, slot, previous.card, false);
		}
		const dismissed = isInlineCardDismissed(conversation, slot, card);
		const sheet = createSheet(card, dismissed);
		// Keep persisted dismissal state in sync for every `true -> false`
		// transition (`toggle()` reopen, `useInlineReplyRows.edit()`, and
		// `acceptInlineReply()`), while keeping `dismissAll()`'s batched write
		// on the `false -> true` direction.
		const unsubscribe = sheet.subscribe((state, prev) => {
			if (prev.dismissed && !state.dismissed) {
				writeInlineCardDismissed(conversation, slot, card, false);
			}
		});
		const entry = {
			card,
			source: crypto.randomUUID(),
			sheet,
		};
		entries.set(key, entry);
		unsubscribes.set(key, unsubscribe);
		return entry;
	};
}

export type InlineUiContextValue = {
	onComposeReply?: ComposeInlineReply;
	conversation?: string | null;
	registry?: ReturnType<typeof createRegistry>;
	/**
	 * Desktop-only provider actions are opt-in. Keep this ambient so enabling the
	 * capability does not invalidate every memoized transcript row; negotiation
	 * supplies the value in a later slice, and its absence always means false.
	 */
	providerLoginEnabled?: boolean;
};

const InlineUiContext = createContext<InlineUiContextValue>({});

export function InlineUiProvider({
	onComposeReply,
	conversation = null,
	providerLoginEnabled = false,
	children,
}: InlineUiContextValue & { children: ReactNode }) {
	const [registry] = useState(createRegistry);
	const value = useMemo(
		() => ({
			onComposeReply,
			conversation,
			registry,
			providerLoginEnabled,
		}),
		[onComposeReply, conversation, registry, providerLoginEnabled],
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
	const {
		onComposeReply,
		conversation = null,
		registry,
	} = useInlineUiContext();
	const entry = useMemo(
		() =>
			slot && registry
				? registry(conversation, slot, value)
				: { source: id, sheet: createSheet(value) },
		[conversation, slot, registry, value, id],
	);
	return { onComposeReply, conversation, ...entry };
}
