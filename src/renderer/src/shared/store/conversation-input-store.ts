/**
 * Conversation Input Store
 *
 * Manages the current input draft, a log of last submitted messages, and the current history navigation index per conversation.
 * Used to persist input state and provide robust up-arrow navigation for message input.
 */

import { create } from "zustand";
import { type PersistStorage, persist } from "zustand/middleware";
import {
	insertQuoteAt,
	nextQuoteIndex,
	remapConflictingQuoteIndices,
} from "../../features/chat/components/quote-composer";
import { registerFallbackQuoteInserter } from "../../features/chat/composer-field";
import {
	STAGED_IMAGE_REF_PREFIX,
	releaseStagedImagePreview,
} from "../../features/chat/utils/staged-image-meta";
import { writeWithQuotaFallback } from "./quota-safe-storage";

/**
 * Represents a reply to a message
 */
export type Reply = {
	id: string;
	text: string;
	/**
	 * 1-based composer-local index for inline quote chips (`[Quote #N: “…”]`).
	 * Absent on legacy/unindexed replies rendered via `<ReplyPreview>`.
	 */
	index?: number;
	/** Optional transcript record id the quote was captured from. */
	sourceRecordId?: string;
};

export type Attachment = {
	id: string;
	path: string;
	/** Resolved daemon attachment digest for pre-uploaded `image_refs` images. */
	digest?: string;
	/** MIME type recorded for staged/reloaded image references. */
	mimeType?: string;
	/** Byte size recorded for staged/reloaded image references. */
	bytes?: number;
	/** Original user-supplied filename for named image drops/picks. */
	name?: string;
};

/**
 * State for a single conversation's input
 */
export type ConversationInputState = {
	/**
	 * The current in-progress message in the input box
	 */
	currentInput: string;
	/**
	 * The log of last submitted messages (most recent last)
	 */
	submittedMessages: string[];
	/**
	 * The current index for up/down navigation in the submittedMessages log (null = not navigating)
	 */
	currentHistoryIndex: number | null;
	/**
	 * A list of replies to be sent with the next message
	 */
	replies: Reply[];
	/**
	 * A list of attachments to be sent with the next message
	 */
	attachments: Attachment[];
	/**
	 * True when `currentInput` contains dictated speech (so a >2,000-char draft
	 * renders the collapsible `LongTranscriptCard` even after switching
	 * conversations and returning; cleared automatically on submit/empty/clear).
	 */
	hasDictatedDraft?: boolean;
	/**
	 * How many characters of `currentInput` are characters an Esc unredacted back
	 * into the composer as PLAIN TEXT, or 0/absent when the draft holds none.
	 *
	 * §6 persists the Esc-restored characters deliberately — they are the
	 * operator's prose by then — and design round 2's D2 found the other half of
	 * that decision missing: the DISCLOSURE did not survive with them, so a reload
	 * brought back a composer holding a secret with no notice, no arm and no pill,
	 * and one Enter exposed it. §5 says that state must never be silent, so the
	 * count travels with the draft it describes and the composer re-raises the
	 * same sentence on restore.
	 *
	 * A count rather than a sentence, because every phrase the app says about this
	 * state is built by one authority (`unredactedNotice`) and a stored string
	 * would be a second copy of the words. A count is also all the disclosure
	 * needs: the notice says how many characters, never which.
	 */
	unredactedChars?: number;
	/**
	 * The message that left this composer and has not been confirmed yet.
	 *
	 * WHY IT EXISTS. The composer empties at the echo (the transcript shows the
	 * message from that moment), so between the echo and the settle the payload
	 * lives nowhere the user can edit it. A quit or a crash inside that window used
	 * to restore the text without its files (the chips had already left the row),
	 * and a failed send had to keep a second copy of the payload elsewhere to hand
	 * back. Written in the same store update that clears the box, so there is no
	 * instant at which the payload is in neither place.
	 *
	 * Removed on success (`settleInFlight`). On failure, and on the first hydrate
	 * after a restart (nothing is in flight in a fresh process), it is RETURNED to
	 * the composer (`returnInFlight`), which is the only way unsent content ever
	 * comes back.
	 */
	inFlight?: SentPayload;
	/**
	 * The last payload handed back to this composer, kept so the delivery
	 * reconciliation can tell whether the box still holds exactly that message
	 * (clear it silently) or the user has since edited it (say it was delivered and
	 * leave their text alone). Dropped by the next send, by Clear and by the
	 * reconciliation itself.
	 *
	 * A REFERENCE TO WHAT THE ROW HOLDS, not a second copy of it: see
	 * `ReturnedPayload`.
	 */
	returned?: ReturnedPayload;
	/**
	 * The revision of the box's TEXT as the STORE wrote it last, bumped by every
	 * store-side write to what the user sees in the textarea.
	 *
	 * WHY A REVISION RATHER THAN COMPARING STRINGS. The composer's text lives in
	 * two places - this row (persisted, and the copy the return path and the
	 * migration write) and the hook's own state (the copy being typed into) - and a
	 * store-side write used to reach the box only through one narrow channel
	 * (`pendingText`, adopted on mount and on arrival) or not at all. That is why
	 * `Clear` and the late-delivery clear emptied the row and left the words on
	 * screen to be sent again glued to the next message, and why a write from the
	 * store could not correct an already-mounted box. The counter says "the store
	 * wrote this box" in a way a value cannot: a keystroke writes the same string
	 * back, a capture declines to write at all, and the hook only ever re-seeds the
	 * textarea when the STORE is the author of the change.
	 */
	textRevision?: number;
	/**
	 * True when the merged `pendingText` was written while a masked credential
	 * capture was open: it may BE the credential, so it must never reach disk
	 * (`partialize` drops it - see `volatileText` on the payload for the rule).
	 */
	volatilePendingText?: boolean;
	/**
	 * Returned text the box has not taken in yet.
	 *
	 * WHY THE TEXT WAITS AND THE CHIPS DO NOT. Chips and quotes are read straight
	 * from this row, so merging them here is the whole of their return. The text
	 * also lives in the composer hook's own state, which is the copy the user is
	 * typing into; the hook takes this over (`adoptReturnedText`) as soon as it is
	 * mounted for this conversation and not inside a masked credential capture.
	 * Merging into `currentInput` at return time instead would merge against a
	 * copy that is stale during a capture (the capture does not persist its
	 * keystrokes), and the capture's own write at its end would then overwrite
	 * the returned message.
	 */
	pendingText?: string;
	/**
	 * Set when a message this composer gave back turned out to have been delivered
	 * after all, but the box had been edited since so it could not simply be
	 * cleared. Drives the muted "Your earlier message was delivered." line, and
	 * goes on the next edit, send or Clear.
	 */
	lateDelivered?: LateDeliveryBox;
	/**
	 * THE DELIVERED MESSAGE'S OWN TEXT, beside the flag that says it is still in the box
	 * (review round 5, U17).
	 *
	 * `returned` cannot be where the retirement rule reads it: every state that RAISES
	 * `lateDelivered` writes `returned: undefined` - the hand-back has been resolved by
	 * then - while `returned` is only non-null on the path that clears the flag. The
	 * rule therefore read an empty string and retired the sentence on the FIRST ordinary
	 * keystroke, while the delivered words were still in the box verbatim: the exact
	 * repeat the sentence exists to warn about, reached after it had already retired
	 * itself. Carrying the text here is what lets `overlapStillTrue` answer the question
	 * it is named for.
	 */
	lateDeliveredText?: string;
};

/**
 * The last payload handed back to a composer, as a REFERENCE to what the row
 * holds rather than a second copy of it.
 *
 * WHAT WENT WRONG WITH THE BY-VALUE VERSION (review round 1, B5). This record
 * kept `attachments` and `replies` by value, and the row it described keeps the
 * same lists for the user to see and edit - so every pasted screenshot (a `data:`
 * URL, megabytes of base64) was serialised into `localStorage` TWICE, once as a
 * chip and once as this record. On a large payload that crossed the store's
 * quota: the write threw `QuotaExceededError`, the persisted row was left
 * half-written, and every reload after it showed "Something went wrong" - on a
 * payload a pristine build persisted without trouble. Measured by QA (Q-6) as a
 * merge blocker.
 *
 * So the record names what it put there - the ids of the chips it restored, in its
 * own order, and the ids of the staged quotes - and `composerHoldsExactly` asks the
 * row whether those are still exactly the things it holds. The bytes live once,
 * the predicate is the same, and a user who removes a chip (or attaches another)
 * still reads as EDITED, which is the answer that matters.
 */
export type ReturnedPayload = {
	/** The normalised text the message carried, before reply wrapping. */
	text: string;
	/** The ids of the chips this return restored, in payload order. */
	chipIds: string[];
	/** The ids of the staged quotes this return restored, in payload order. */
	replyIds: string[];
	/** See `SentPayload.volatileText`: the text must not reach disk. */
	volatileText?: boolean;
};

/**
 * Which box a late-delivery note sits over, once a handed-back message turned out
 * to have been delivered after all.
 *
 * `draft-only` is the ordinary case and the one the sentence may speak about: the
 * delivered message has been TAKEN OUT of the box (see `stripDeliveredPayload`),
 * so what is left is only what the user wrote after pressing Send - "what's here
 * now hasn't been sent" is then a fact rather than a reassurance.
 *
 * `overlap` is the case that cannot be separated: the user edited INSIDE the
 * delivered words, so which half is theirs is not knowable, and guessing would be
 * worse than leaving the box alone. The note says only that the earlier message
 * arrived, which is true either way.
 */
/**
 * AND `delivered` IS THE ARM THAT CANNOT DESCRIBE THE BOX AT ALL (design round 9, D17).
 *
 * It is raised where the delivered text is UNKNOWN - `reconcileDelivered`'s arm with a
 * payload in flight and no `returned` message to compare against - so nothing here has read
 * `currentInput` and the app's deliberate text-loss rule may have left the delivered words
 * exactly where they were. Its sentence therefore says only what is known: the earlier
 * message arrived. The `draft-only` wording cannot be used there, because its second half
 * ("what's here now hasn't been sent") is a claim about a box this arm never looked at - and
 * on the shape it is false in, the claim hides the one repeat the copy exists to warn about.
 */
export type LateDeliveryBox = "delivered" | "draft-only" | "overlap";

/**
 * One message as the composer held it when it was sent: the box text before any
 * reply wrapping or credential substitution, the chip paths, and the staged
 * quotes. Everything needed to put the composer back exactly as it was.
 */
export type SentPayload = {
	text: string;
	attachments: string[];
	replies: Reply[];
	unredactedChars?: number;
	/**
	 * True when `text` was written while a masked credential capture was open, so
	 * it must never reach disk (`partialize` blanks it). Held in memory only; a
	 * restart in that window returns the files and quotes but not the text.
	 */
	volatileText?: boolean;
};

/**
 * Merge a returned message into what the composer holds now.
 *
 * The failed message came FIRST, so it goes first; anything typed during the
 * flight follows after a blank line and is never overwritten. Chips are a union
 * by path and quotes a union by id, returned first. Nothing is ever withheld, so
 * there is no "part of your message could not come back" state to explain.
 *
 * IDEMPOTENT: applying the same return twice (a hydrate after a crash that
 * happened after the return was written, for example) changes nothing the
 * second time. A merged box is by construction not byte-equal to the claim, so
 * its Send goes out as a new message - which it is.
 */
export function mergeReturnedText(current: string, returned: string): string {
	if (returned === "") return current;
	if (current === "") return returned;
	if (current === returned || current.startsWith(`${returned}\n\n`))
		return current;
	return `${returned}\n\n${current}`;
}

export function mergeReturnedPayload(
	current: {
		text: string;
		attachments: readonly string[];
		replies: readonly Reply[];
	},
	returned: {
		text: string;
		attachments: readonly string[];
		replies: readonly Reply[];
	},
): { text: string; attachments: string[]; replies: Reply[] } {
	const paths = [...returned.attachments];
	for (const path of current.attachments)
		if (!paths.includes(path)) paths.push(path);
	const replies = [...returned.replies];
	for (const reply of current.replies)
		if (!replies.some((kept) => kept.id === reply.id)) replies.push(reply);
	return {
		text: mergeReturnedText(current.text, returned.text),
		attachments: paths,
		replies,
	};
}

const EMPTY_ROW: ConversationInputState = {
	currentInput: "",
	submittedMessages: [],
	currentHistoryIndex: null,
	replies: [],
	attachments: [],
};

/**
 * Fold a payload back into a row: chips and quotes now, text through
 * `pendingText` (see that field for why the text waits).
 *
 * Chip ids are minted fresh for returned paths, because the chip the payload
 * left with was removed at the echo and a reused id could collide with a chip
 * attached since.
 */
function foldReturn(
	row: ConversationInputState,
	payload: SentPayload,
	mintId: () => string,
): ConversationInputState {
	const attachments = [...(row.attachments ?? [])];
	/*
	 * ONE CHIP PER SENT SLOT, AND THE REFERENCE IS THE CHIP ITSELF (review round 2's
	 * convergent blocker). This used to build the chips first and then name them by
	 * looking each payload path up with `chips.find(chip => chip.path === path)`,
	 * which is a lookup by PATH in a list that may hold the same path twice - the
	 * paste handler does not de-dupe, so the same screenshot pasted twice is two
	 * chips with one path. Both slots then named the FIRST chip, the row's own
	 * untouched payload did not match the record of it (`composerHoldsExactly`
	 * compares identities), the late-delivery arm was read as "edited", and the box
	 * kept the words that had just been delivered: the next Enter sent them again as
	 * a second row. So the mapping is built AS the chips are, positionally, and a
	 * path the row already holds names THAT chip - once, never twice.
	 */
	const returnedChips: Attachment[] = [];
	const returnedChipIds: string[] = [];
	const claimed = new Set<string>();
	for (const path of payload.attachments) {
		const kept = attachments.find(
			(chip) => chip.path === path && !claimed.has(chip.id),
		);
		if (kept) {
			claimed.add(kept.id);
			returnedChipIds.push(kept.id);
			continue;
		}
		// Edit can outlive the original claim. Its own persisted chip needs
		// the digest too, even though the live preview still uses the URL.
		const minted = { id: mintId(), path, ...draftPreviews.get(path) };
		returnedChips.push(minted);
		returnedChipIds.push(minted.id);
	}
	const replies = [...(row.replies ?? [])];
	const incomingNewReplies = payload.replies.filter(
		(reply) => !replies.some((kept) => kept.id === reply.id),
	);
	const existingCombinedText = mergeReturnedText(
		row.currentInput ?? "",
		row.pendingText ?? "",
	);
	// Remap any colliding `#N` inline quote indices in the returned payload
	// against newly staged inline quotes already living in `row`.
	const remapped = remapConflictingQuoteIndices(
		payload.text,
		incomingNewReplies,
		existingCombinedText,
		replies,
	);
	const returnedReplies = remapped.replies;
	const text = remapped.text;
	/*
	 * The chip and quote IDS the payload's paths and quotes now live under, read
	 * back off the row this fold has just built. A path already present keeps its
	 * existing chip (and therefore answers with that chip's id), which is what makes
	 * the reference equal to the payload it describes rather than to the ids this
	 * call happened to mint.
	 */
	const chips = [...returnedChips, ...attachments];
	const mergedReplies = [...returnedReplies, ...replies];
	return {
		...row,
		attachments: chips,
		replies: mergedReplies,
		textRevision: (row.textRevision ?? 0) + 1,
		/*
		 * Conservation, not precision: if ANY of the merged text was written inside a
		 * masked capture then the whole of it stays off disk. Losing a non-secret
		 * draft on restart is the cheap direction; writing a credential is not.
		 */
		volatilePendingText:
			row.volatilePendingText === true || payload.volatileText === true,
		pendingText:
			text === ""
				? row.pendingText
				: mergeReturnedText(row.pendingText ?? "", text),
		// The disclosure travels with the characters it describes (see
		// `unredactedChars`), so a returned draft re-raises it.
		unredactedChars: Math.max(
			row.unredactedChars ?? 0,
			payload.unredactedChars ?? 0,
		),
		returned: {
			text,
			chipIds: returnedChipIds,
			replyIds: payload.replies
				.map((reply) => mergedReplies.find((kept) => kept.id === reply.id)?.id)
				.filter((id): id is string => id !== undefined),
			volatileText: payload.volatileText,
		},
		inFlight: undefined,
		lateDelivered: undefined,
	};
}

/**
 * Whether the `overlap` note is still true of the box the user is now typing in.
 *
 * The sentence says the DELIVERED message's words are still in the composer, which
 * stops being true the moment the user deletes them - and a promise about a box
 * that no longer exists is worse than no sentence at all because the user can see
 * it is not there (UX round 4, U17). Only the `overlap` arm is asked: on
 * `draft-only` the delivered words have already left the box, so that note is about
 * the delivery rather than the contents and stays true however the box changes.
 */
function overlapStillTrue(row: ConversationInputState, next: string): boolean {
	/*
	 * `lateDeliveredText`, not `returned.text`: the two are never both set - see the
	 * field's own note for why reading `returned` here retired the sentence on the first
	 * keystroke. A row with neither cannot answer the question, so the note stays rather
	 * than retiring on an empty string.
	 */
	const delivered = row.lateDeliveredText ?? row.returned?.text;
	if (!delivered) return true;
	if (next.includes(delivered)) return true;
	/*
	 * AND A LONGER SHARE COUNTS, because the arm this rule exists for is the one where the
	 * user corrected a WORD inside the delivered text (UX round 5, U17): the sentence
	 * claims that message's words are still in the box, and a phrase of them being there
	 * is what makes that true - while a whole-string test reads a one-word correction as
	 * "gone" and retires the warning on the first keystroke, which is how the duplicate it
	 * exists to prevent was reached after the warning had already gone.
	 *
	 * A run rather than a similarity score: it is cheap, it needs no threshold to tune,
	 * and it answers the question the copy asks. The run is a THIRD of the delivered text,
	 * floored at 8 characters and capped at 24: a correction of one word inside a short
	 * message has to survive (that is the arm the round measured), while the cap keeps a
	 * long message from matching some ordinary phrase the user happens to type. The probe
	 * is bounded so a very long message costs a fixed number of substring searches rather
	 * than a quadratic one.
	 */
	const KEEP_RUN = Math.max(8, Math.min(24, Math.floor(delivered.length / 3)));
	/*
	 * EVERY OFFSET, AND THE WHOLE TEXT (review round 6, m6-1 = U19). The first version
	 * stepped by 8 over the first 400 characters, which has two holes the round measured:
	 * a run of exactly `KEEP_RUN` starting at an offset the step does not land on was read
	 * as absent (a 26-character delivered text: offset 0 kept, offset 4 retired), and a
	 * fragment that survived only in the TAIL of a long message was never tested at all.
	 * Both directions matter and only one is allowed to be wrong: a deletion removes every
	 * run, so the ending that retires the note is unchanged by closing them.
	 */
	for (let i = 0; i + KEEP_RUN <= delivered.length; i++)
		if (next.includes(delivered.slice(i, i + KEEP_RUN))) return true;
	return false;
}

/**
 * What the composer row holds right now, as one comparable payload - the text
 * the box will show once any pending return is adopted.
 */
function effectivePayload(row: ConversationInputState) {
	return {
		text: mergeReturnedText(row.currentInput ?? "", row.pendingText ?? ""),
		attachments: (row.attachments ?? []).map((chip) => chip.path),
		replies: row.replies ?? [],
	};
}

/** Text waiting to be adopted is still unsent, even after its delivery claim settles. */
export function composerHasUnsentPayload(
	row: ConversationInputState | undefined,
) {
	if (!row) return false;
	const { text, attachments, replies } = effectivePayload(row);
	return !!(
		text ||
		attachments.length ||
		replies.length ||
		row.inFlight ||
		row.returned
	);
}

// File reads and the picker can finish after their composer leaves. Until the
// write, the draft row has no chip to keep its tab reachable. Track that gap
// outside persisted state: only the live renderer can still finish the work.
const pendingAttachmentIntakes = new Map<string, number>();

export function hasPendingAttachmentIntake(conversationId: string): boolean {
	return pendingAttachmentIntakes.has(conversationId);
}

export async function withAttachmentIntake(
	conversationId: string,
	intake: () => Promise<void>,
): Promise<void> {
	pendingAttachmentIntakes.set(
		conversationId,
		(pendingAttachmentIntakes.get(conversationId) ?? 0) + 1,
	);
	try {
		// Run immediately and keep the reservation through the store write, not
		// just the byte read. A concurrent intake can still own this same draft.
		await intake();
	} finally {
		const remaining = (pendingAttachmentIntakes.get(conversationId) ?? 1) - 1;
		if (remaining === 0) pendingAttachmentIntakes.delete(conversationId);
		else pendingAttachmentIntakes.set(conversationId, remaining);
	}
}

/**
 * Whether the composer row still holds exactly the message it was given back.
 *
 * The comparison is over IDENTITY and not over bytes: the record names the chips
 * and quotes it restored (see `ReturnedPayload`), and the row is asked whether
 * those are still the things it holds - all of them, in order, and nothing else.
 * A chip the user removed, a chip they added, a chip they removed and re-attached
 * (a new id) and any edit to the text all answer `false`, which is the "edited
 * since" arm the muted notice exists for.
 */
export function composerHoldsExactly(
	row: ConversationInputState | undefined,
	returned: ReturnedPayload | undefined,
): boolean {
	if (!row || !returned) return false;
	const now = effectivePayload(row);
	const chips = row.attachments ?? [];
	const replies = row.replies ?? [];
	return (
		now.text.trim() === returned.text.trim() &&
		chips.length === returned.chipIds.length &&
		chips.every((chip, i) => chip.id === returned.chipIds[i]) &&
		replies.length === returned.replyIds.length &&
		replies.every((reply, i) => reply.id === returned.replyIds[i])
	);
}

/**
 * The persisted rows as a fresh process should see them.
 *
 * Nothing is in flight in a new process, so every persisted `inFlight` is a
 * message whose send was interrupted by a quit or a crash: it goes back into
 * its composer. If it was in fact delivered, the conversation's reconciliation
 * clears it again the moment the transcript shows the message.
 *
 * Pure and exported so a test can run it over a captured serialized state.
 */
export function rehydrateInputRows(
	rows: Record<string, ConversationInputState> | undefined,
	mintId: () => string = () => crypto.randomUUID(),
): Record<string, ConversationInputState> {
	const out: Record<string, ConversationInputState> = {};
	for (const [id, row] of Object.entries(rows ?? {})) {
		out[id] = row.inFlight ? foldReturn(row, row.inFlight, mintId) : row;
	}
	return out;
}

/**
 * Store state interface
 */
type ConversationInputStoreState = {
	/**
	 * State by conversation ID
	 */
	inputByConversation: Record<string, ConversationInputState>;

	/**
	 * Adds a reply to the list of replies for a conversation
	 * @param conversationId - The ID of the conversation
	 * @param reply - The reply to add
	 */
	addReply: (conversationId: string, reply: Reply) => void;

	/**
	 * Removes a reply from the list of replies for a conversation
	 * @param conversationId - The ID of the conversation
	 * @param replyId - The ID of the reply to remove
	 */
	removeReply: (conversationId: string, replyId: string) => void;

	/**
	 * Clears all replies for a conversation
	 * @param conversationId - The ID of the conversation
	 */
	clearReplies: (conversationId: string) => void;

	/**
	 * Append an inline quote marker to `currentInput`, allocate its `#N` index,
	 * record its backing `Reply`, and bump `textRevision` so any mounted or
	 * later-mounted composer adopts the updated buffer. Used when no live
	 * cursor-aware `MessageInput` is registered for `conversationId`.
	 */
	insertInlineQuote: (
		conversationId: string,
		quote: { id?: string; text: string; sourceRecordId?: string },
	) => void;

	/**
	 * Replace `row.replies` explicitly from composer edit handlers (insertion,
	 * atomic delete, copy/paste, undo/redo, repair, or graveyard resurrection).
	 */
	syncInlineReplies: (conversationId: string, replies: Reply[]) => void;

	addAttachment: (conversationId: string, attachment: Attachment) => void;

	updateAttachment: (
		conversationId: string,
		attachmentId: string,
		patch: Partial<Omit<Attachment, "id">>,
	) => void;

	removeAttachment: (conversationId: string, attachmentId: string) => void;

	clearAttachments: (conversationId: string) => void;

	/**
	 * Set the current input value for a conversation
	 * @param conversationId - The ID of the conversation
	 * @param value - The input value to set
	 * @param unredactedChars - How many characters of `value` were unredacted by an
	 * Esc cancel; see {@link ConversationInputState.unredactedChars}. Defaulted to
	 * 0 by every caller that is not the composer's own capture write, so a plain
	 * draft write states "this draft discloses nothing" rather than leaving a
	 * previous disclosure pinned to text it no longer describes.
	 */
	setCurrentInput: (
		conversationId: string,
		value: string,
		unredactedChars?: number,
	) => void;
	/**
	 * Move the composer's TEXT, with the store as the author (bumps `textRevision`).
	 *
	 * Distinct from `setCurrentInput`, which is the keystroke path and deliberately
	 * silent. Use this when the APP moves the box - see the action's own note for the
	 * defect that shipped without it.
	 */
	setComposerText: (conversationId: string, value: string) => void;

	/**
	 * Mark whether a conversation's current draft includes dictated speech.
	 * Persisted per conversation so switching chats and returning keeps the
	 * collapsible `LongTranscriptCard` visible; cleared on empty/submit/clear.
	 */
	setHasDictatedDraft: (
		conversationId: string,
		hasDictatedDraft: boolean,
	) => void;

	/**
	 * How many characters of a conversation's draft are disclosed plain text.
	 * @returns 0 when the conversation holds no draft, or holds one that
	 * discloses nothing.
	 */
	getUnredactedChars: (conversationId: string) => number;

	/**
	 * Get the current input value for a conversation
	 * @param conversationId - The ID of the conversation
	 * @returns The current input value or empty string if none exists
	 */
	getCurrentInput: (conversationId: string) => string;

	/**
	 * Add a submitted message to the log for a conversation
	 * @param conversationId - The ID of the conversation
	 * @param message - The submitted message to add
	 */
	addSubmittedMessage: (conversationId: string, message: string) => void;

	/**
	 * Get the log of submitted messages for a conversation
	 * @param conversationId - The ID of the conversation
	 * @returns The array of submitted messages (most recent last)
	 */
	getSubmittedMessages: (conversationId: string) => string[];

	/**
	 * Clear the submitted message log for a conversation
	 * @param conversationId - The ID of the conversation
	 */
	clearSubmittedMessages: (conversationId: string) => void;

	/**
	 * Get the current history navigation index for a conversation
	 * @param conversationId - The ID of the conversation
	 * @returns The current history index or null if not navigating
	 */
	getCurrentHistoryIndex: (conversationId: string) => number | null;

	/**
	 * Set the current history navigation index for a conversation
	 * @param conversationId - The ID of the conversation
	 * @param index - The index to set (null = not navigating)
	 */
	setCurrentHistoryIndex: (
		conversationId: string,
		index: number | null,
	) => void;

	/**
	 * Reset the history navigation index for a conversation (set to null)
	 * @param conversationId - The ID of the conversation
	 */
	resetCurrentHistoryIndex: (conversationId: string) => void;

	/**
	 * Clear all input state for a conversation
	 * @param conversationId - The ID of the conversation
	 */
	clearAll: (conversationId: string) => void;

	/**
	 * Put a row back — the discard-undo's own door into this store — and announce it
	 * as a store write.
	 *
	 * WHY A METHOD RATHER THAN THE CANONICAL STORE WRITING THROUGH `setState`:
	 * the discard and its undo are the canonical store's, but the ROW's shape is
	 * this store's, and a second writer assigning `inputByConversation` directly
	 * is a second place the row's invariants would live. The row goes in whole,
	 * under the key it came from, and nothing else moves — no seeding, no clearing.
	 *
	 * THE REVISION BUMPS (agent review round 2's R9, UX round 2's U7): the
	 * composer adopts store text only on a revision change or a `pendingText`
	 * arrival, so a restore that left the revision alone was INVISIBLE to a box
	 * already mounted on that key — the exact case `restoreDraftsUndo`'s
	 * newer-state-wins guard exists for (a stable `draft:team:<name>` key that the
	 * reader re-staged inside the offer's window has a mounted box). A restore is a
	 * store write announcing new content for that key, which is the sentence every
	 * other writer here says with `textRevision` (`beginInFlight`'s own bump); the
	 * reader gets their words back IN the box, not behind one click.
	 */
	restoreRow: (conversationId: string, row: ConversationInputState) => void;

	/**
	 * Move the composer's payload into `inFlight` and empty the composer, in one
	 * update: text (only if the box still holds exactly what was sent), the chips
	 * and the quotes that went with it. `record: false` is the plain retire for a
	 * send that never echoes (a slash command, a gate answer): nothing is left in
	 * flight because nothing can fail back into the box.
	 *
	 * The write also ANNOUNCES an already-empty row: a row that no longer holds the
	 * text has had it taken by this send's own echo, and a composer remounted around
	 * that clear needs the revision to learn the box it seeded from the row is now
	 * empty (see the action's own note).
	 */
	beginInFlight: (
		conversationId: string,
		payload: {
			text: string;
			attachments: readonly Attachment[];
			replies: readonly Reply[];
			volatileText?: boolean;
		},
		record?: boolean,
	) => void;

	/** A completed attempt no longer holds its own copy of the payload. */
	settleInFlight: (conversationIds: readonly string[]) => void;

	/**
	 * Hand an unconfirmed message back to its composer.
	 *
	 * `from` is the identity the composer had when it sent, `to` the one the
	 * conversation lives under now - they differ after the New-chat identity flip
	 * (`draft:<uuid>` becomes the session id). Whatever the `from` row still holds
	 * moves across with the in-flight payload, so nothing is stranded under an
	 * identity no pane will show again.
	 */
	returnInFlight: (from: string, to: string) => void;

	/**
	 * Take any returned text into the box: merges it with the text the composer
	 * holds now, writes the result back, and returns it for the hook to show.
	 * `null` when nothing was waiting.
	 */
	adoptReturnedText: (conversationId: string) => string | null;

	/**
	 * Put a payload back into a composer that has no send in flight - the one-time
	 * migration of a message the previous release held outside the composer.
	 */
	returnPayload: (conversationId: string, payload: SentPayload) => void;

	/**
	 * A message that was handed back turned out to be delivered. When the
	 * composer still holds exactly that message it is emptied silently; otherwise
	 * the user's edits are kept and `lateDelivered` is raised.
	 */
	reconcileDelivered: (conversationId: string) => void;

	/** Clear: text, chips, quotes, any waiting return and the delivered note. */
	clearComposer: (conversationId: string) => void;

	/**
	 * Drop the late-delivery note. It is a statement about one message, so it
	 * goes on the first thing the user does with the composer (an edit, a send, a
	 * clear) rather than on a timer.
	 */
	dismissLateDelivery: (conversationId: string) => void;
};

/**
 * Take the delivered message OUT of a box that is not exactly it.
 *
 * THE RULE THE SECONG DUPLICATE SURVIVED ON (review round 2, R2/U1, one defect the
 * reviewer and the UX round found from two directions). A handed-back message that
 * turns out to have been delivered leaves the box holding the message that has
 * just gone - the merge wrote it first - plus whatever the user typed after it.
 * Keeping both is what made the next press a SECOND row carrying the delivered
 * words, and the only way to send the user's own line was to send the whole box.
 * So the delivered text, and the chips and quotes it restored, come back OUT - by
 * IDENTITY, so a chip the user attached afterwards is untouched - and what is left
 * is the user's own draft.
 *
 * The text is only removable while it is still the block the merge wrote: a user
 * who edited inside the delivered words has made a new message of them, and
 * guessing which half is which would be worse than leaving it (see
 * `LateDeliveryBox`). On that arm the delivered WORDS stay in the box and the
 * delivered CHIPS AND QUOTES still come out - their ids are known, so they are not
 * unknowable - and the note says which box the user is looking at
 * (`lateDeliveryOverlap`), because a next Send there repeats the sentence they
 * already sent and only the copy can warn about it (review round 3, m1 + D8).
 */
function stripDeliveredPayload(
	row: ConversationInputState,
	returned: ReturnedPayload,
): { row: ConversationInputState; box: LateDeliveryBox } {
	const placed = returned.text;
	const boxed = mergeReturnedText(
		row.currentInput ?? "",
		row.pendingText ?? "",
	);
	let text = boxed;
	let box: LateDeliveryBox = "overlap";
	if (placed === "") {
		box = "draft-only";
	} else if (boxed.startsWith(placed)) {
		/*
		 * A PREFIX IS THE WHOLE TEST, and no separator is assumed. The user types
		 * after the returned message wherever their caret is - straight on, or after
		 * one Enter, or after two - and `mergeReturnedText` only writes the blank line
		 * when IT composed the merge. Requiring that exact separator made the ordinary
		 * case (the caret at the end of the returned text, typing straight on) read as
		 * "edited", which is the arm the duplicate survives in. What is left after the
		 * delivered text is the user's own draft, however they spaced it, so only the
		 * line breaks IMMEDIATELY after it are dropped - never their indentation.
		 *
		 * A CHOSEN LIMIT, and it is the user's own overwrite that meets it (review
		 * round 3, m2): a user who selects all and retypes a line whose opening happens
		 * to be the delivered message's opening loses that opening here, because a
		 * prefix match cannot tell "typed after" from "typed the same thing again".
		 * Nothing untrue follows - what remains really is unsent - so this is a boundary
		 * worth knowing rather than a case worth guessing at, and the alternative
		 * (byte-comparing spacing the user may have moved) fails the ordinary arm this
		 * test exists for.
		 */
		text = boxed.slice(placed.length).replace(/^\n+/, "");
		box = "draft-only";
	}
	const chipIds = new Set(returned.chipIds);
	const replyIds = new Set(returned.replyIds);
	return {
		row: {
			...row,
			currentInput: text,
			pendingText: undefined,
			attachments: (row.attachments ?? []).filter(
				(chip) => !chipIds.has(chip.id),
			),
			replies: (row.replies ?? []).filter((reply) => !replyIds.has(reply.id)),
			/*
			 * The disclosure rides the characters it describes: the characters that
			 * carried it are the ones being taken out.
			 */
			unredactedChars: placed === "" ? (row.unredactedChars ?? 0) : 0,
		},
		box,
	};
}

/**
 * Maximum number of submitted messages to keep in the log per conversation
 */
const MAX_SUBMITTED_MESSAGES = 20;

/*
 * THE DRAFT'S WRITE WINDOW, AND WHY IT IS NOT THE BOX'S OWN LATENCY.
 *
 * Every `set()` on this store is a keystroke's store write (`use-message-input`'s
 * `handleChange` makes two of them per character), and the persist middleware
 * runs `partialize` over EVERY conversation's row and hands the whole thing to
 * `localStorage` SYNCHRONOUSLY on each one. With a pasted screenshot staged, that
 * row's `attachments[].path` is a `data:` URL megabytes long, so one keystroke
 * serialised and wrote ~3 MB with one image and ~18 MB with six - measured, twice
 * per keystroke, on the renderer's main thread (`scripts/composer-typing-perf.test.mjs`,
 * B1). Nothing about a keystroke needs the DISK to be current: the in-memory row is
 * what the box and every reader of this store read, so the persisted copy only has
 * to be right before the process goes away.
 *
 * So the write is COALESCED here rather than the state being deferred: `set()`
 * stays synchronous, readers never see a stale row, and only the serialise + the
 * `localStorage` write move onto a trailing timer. The trade-off is stated where
 * the user feels it: a draft typed in the last `COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS`
 * before a hard process death is lost, and every seam that retires or hands over a
 * draft flushes instead of waiting (see `flushComposerDraftPersist`'s call sites in
 * `use-message-input.ts`, plus the page-hide listeners below).
 *
 * NOTHING SECRET RIDES THE TIMER. `partialize` - the credential gate - runs at
 * SCHEDULE time, not at fire time, so a queued payload has already been through it;
 * and the capture's own text never enters `currentInput` while `draftHeld` is set
 * (the hook's keystroke gate), which is the only field this seam does not redact.
 * The bench's B4 asserts exactly that against a real queued write.
 */
export const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 300;

/** The shape `partialize` hands to storage - the same rows, minus volatile text. */
type PersistedDraftRows = {
	inputByConversation: Record<string, ConversationInputState>;
};

const DRAFT_PERSIST_KEY = "conversation-input-store";

type CachedSanitizedRow = {
	inFlight: SentPayload | undefined;
	inFlightVolatile: boolean | undefined;
	inFlightAttachments: string[] | undefined;
	returned: ReturnedPayload | undefined;
	returnedVolatile: boolean | undefined;
	volatilePendingText: boolean | undefined;
	attachments: Attachment[] | undefined;
	result: ConversationInputState;
};

// Incremental per-row cache for `partialize`: typing one keystroke in one
// conversation replaces only that row's identity, so the other N-1 rows hit
// this WeakMap in O(1) without rescanning attachment arrays or cloning objects.
// Sub-field guards protect against hypothetical in-place mutation in tests.
const sanitizedRowCache = new WeakMap<
	ConversationInputState,
	CachedSanitizedRow
>();
let lastPartializedSource: Record<string, ConversationInputState> | null = null;
let lastPartializedOutput: PersistedDraftRows | null = null;

function sanitizeInputRow(row: ConversationInputState): ConversationInputState {
	const cached = sanitizedRowCache.get(row);
	if (
		cached &&
		cached.inFlight === row.inFlight &&
		cached.inFlightVolatile === row.inFlight?.volatileText &&
		cached.inFlightAttachments === row.inFlight?.attachments &&
		cached.returned === row.returned &&
		cached.returnedVolatile === row.returned?.volatileText &&
		cached.volatilePendingText === row.volatilePendingText &&
		cached.attachments === row.attachments
	) {
		return cached.result;
	}
	let next = row;
	/*
	 * A CREDENTIAL IS NEVER WRITTEN, on any of the three paths a payload's
	 * text can be on: in flight, handed back, or waiting to be adopted.
	 * The capture's own text can BE the secret the user was mid-way
	 * through entering, so all three are blanked rather than left to the
	 * one gate the keystroke path has (review round 1, m1).
	 */
	if (next.inFlight?.volatileText)
		next = { ...next, inFlight: { ...next.inFlight, text: "" } };
	if (next.returned?.volatileText)
		next = { ...next, returned: { ...next.returned, text: "" } };
	if (next.volatilePendingText)
		next = {
			...next,
			pendingText: undefined,
			lateDeliveredText: undefined,
		};
	/*
	 * Strip inline `data:` URLs, `data_b64` blobs, and ephemeral `blob:`
	 * object URLs BEFORE `quotaSafePersistStorage` calls `JSON.stringify`,
	 * keeping disk file paths and uploaded `digest` references intact
	 * (rewriting a resolved `digest` chip's ephemeral `blob:`/`data:` path
	 * to `artifact:<digest>` so it survives reload in ~120 B with zero
	 * base64). Legacy failed-send returned payloads (`next.returned`) with
	 * no resolved `digest` retain their single inline copy under quota so
	 * an unsent image returned after send failure survives reload (B5/Q-6).
	 * In-memory state stays untouched.
	 */
	const preserveReturnedInline = next.returned !== undefined;
	if (
		next.attachments?.some((chip) => {
			const rec = chip as unknown as {
				path?: unknown;
				digest?: unknown;
				data_b64?: unknown;
			};
			const hasDigest = typeof rec.digest === "string" && rec.digest.length > 0;
			if (hasDigest) {
				return (
					typeof rec.data_b64 === "string" ||
					(typeof rec.path === "string" &&
						(rec.path.startsWith("data:") || rec.path.startsWith("blob:")))
				);
			}
			if (typeof rec.path !== "string") return false;
			if (rec.path.startsWith("blob:")) return true;
			return rec.path.startsWith("data:") && !preserveReturnedInline;
		})
	) {
		const stripped: Attachment[] = [];
		for (const chip of next.attachments) {
			const rec = chip as unknown as {
				path?: unknown;
				digest?: unknown;
				data_b64?: unknown;
			};
			if (typeof rec.digest === "string" && rec.digest.length > 0) {
				const { data_b64: _drop, ...kept } = rec;
				const rawPath = typeof rec.path === "string" ? rec.path : "";
				const persistedPath =
					rawPath.startsWith("data:") || rawPath.startsWith("blob:")
						? `${STAGED_IMAGE_REF_PREFIX}${rec.digest}`
						: rawPath;
				stripped.push({
					...kept,
					path: persistedPath,
				} as unknown as Attachment);
				continue;
			}
			if (typeof rec.path === "string") {
				if (rec.path.startsWith("blob:")) continue;
				if (rec.path.startsWith("data:") && !preserveReturnedInline) continue;
			}
			stripped.push(chip);
		}
		next = { ...next, attachments: stripped };
	}
	if (
		next.inFlight?.attachments?.some(
			(item) =>
				typeof item === "string" &&
				(item.startsWith("data:") || item.startsWith("blob:")),
		)
	) {
		next = {
			...next,
			inFlight: {
				...next.inFlight,
				attachments: next.inFlight.attachments.filter(
					(item) =>
						!(
							typeof item === "string" &&
							(item.startsWith("data:") || item.startsWith("blob:"))
						),
				),
			},
		};
	}
	sanitizedRowCache.set(row, {
		inFlight: row.inFlight,
		inFlightVolatile: row.inFlight?.volatileText,
		inFlightAttachments: row.inFlight?.attachments,
		returned: row.returned,
		returnedVolatile: row.returned?.volatileText,
		volatilePendingText: row.volatilePendingText,
		attachments: row.attachments,
		result: next,
	});
	return next;
}

function partializeConversationInputs(
	state: ConversationInputStoreState,
): PersistedDraftRows {
	const source = state.inputByConversation;
	if (source === lastPartializedSource && lastPartializedOutput !== null) {
		return lastPartializedOutput;
	}
	const out: Record<string, ConversationInputState> = {};
	for (const id in source) {
		if (!Object.prototype.hasOwnProperty.call(source, id)) continue;
		// Transient unstarted side-conversation drafts are never persisted across restarts.
		if (id.startsWith("side:draft:")) continue;
		out[id] = sanitizeInputRow(source[id]);
	}
	const result: PersistedDraftRows = { inputByConversation: out };
	lastPartializedSource = source;
	lastPartializedOutput = result;
	return result;
}

/**
 * Step 3 of the quota fallback for drafts: keep only rows that still hold
 * typed text. An empty row persists nothing a reload needs.
 */
const keepRowsWithText = (value: PersistedDraftValue): PersistedDraftValue => ({
	...value,
	state: {
		...value.state,
		inputByConversation: Object.fromEntries(
			Object.entries(value.state.inputByConversation).filter(
				([, row]) => (row.currentInput ?? "").trim().length > 0,
			),
		),
	},
});

/** The `{ state, version }` envelope `persist` hands to storage, and reads back. */
type PersistedDraftValue = { state: PersistedDraftRows; version?: number };

let pendingDraft: PersistedDraftValue | null = null;
let pendingDraftKey = DRAFT_PERSIST_KEY;
let pendingDraftTimer: ReturnType<typeof setTimeout> | null = null;
let draftQuotaWarned = false;

/**
 * The renderer's `localStorage`, or null when it cannot be reached.
 *
 * ACCESS is the failure mode, not use: a renderer whose storage is denied throws
 * on the property read itself, so the read is what is guarded.
 */
const resolveLocalStorage = (): Storage | null => {
	try {
		const storage = globalThis.localStorage as Storage | undefined;
		return storage ?? null;
	} catch {
		return null;
	}
};

/**
 * Write the queued draft NOW, and drop the timer.
 *
 * The serialise happens here rather than at schedule time, so a burst of typing
 * pays for one `JSON.stringify` of the largest payload instead of one per
 * keystroke. A quota failure is REPORTED once and swallowed: it used to be thrown
 * by the persist middleware straight out of the store write, i.e. into the
 * keystroke that caused it, and a draft the browser will not store must not take
 * the typing surface down with it.
 *
 * THE CLIFF IS REAL AND STATED HERE (agent review round 1, R1-4): Chromium's
 * per-origin quota is ~10 MB and a pasted screenshot is ~1.5 MB of base64, so the
 * six-image row in the operator's own report is ~9-18 MB - at or over the quota,
 * where this write refuses and the row survives in memory only. That is a limit on
 * what STORAGE can hold, not on what a keystroke costs, and the fix cannot move it;
 * it is stated because the warning below is the only place the user meets it.
 *
 * THE PAYLOAD IS DROPPED ONLY ONCE IT HAS LANDED (agent review round 1, R1-5). It
 * used to be nulled before the write was attempted, so a refused `localStorage`
 * (`resolveLocalStorage` returning null - a permission the user or the platform can
 * change mid-session) silently threw the queued draft away and left a stale copy on
 * disk that every later read treats as the truth. Keeping it costs nothing - the
 * next `setItem` replaces it and the next flush retries - and losing it costs the
 * draft.
 */
const writePendingDraft = (): void => {
	if (pendingDraftTimer !== null) {
		clearTimeout(pendingDraftTimer);
		pendingDraftTimer = null;
	}
	const value = pendingDraft;
	if (!value) return;
	const key = pendingDraftKey;
	const storage = resolveLocalStorage();
	if (!storage) return;
	try {
		/*
		 * A refused write degrades rather than stops (`quota-safe-storage.ts`):
		 * inline images are dropped from the DISK copy, then rows with no text,
		 * so the typed draft keeps surviving a reload; the store in memory is
		 * never touched. Before this, one over-quota row stopped every later
		 * write of every draft for the session.
		 */
		const outcome = writeWithQuotaFallback(
			storage,
			key,
			value,
			keepRowsWithText,
		);
		if (outcome === "skipped")
			throw new DOMException("quota", "QuotaExceededError");
	} catch (error) {
		/*
		 * THE FLAG IS THE STREAK, NOT THE PROCESS (agent review round 1, R1-4). It is
		 * re-armed by the success below, so one transient refusal cannot silence the
		 * warning for the life of the process - and staying set through a run of
		 * failures is what stops a permanently over-quota row from warning on every
		 * keystroke.
		 */
		if (!draftQuotaWarned) {
			draftQuotaWarned = true;
			console.warn(
				"[composer] the draft could not be persisted; it stays in memory for this session",
				error,
			);
		}
		return;
	}
	pendingDraft = null;
	draftQuotaWarned = false;
};

/**
 * Land any queued draft write immediately.
 *
 * The seam every edge that retires or hands over a draft calls: a send, a
 * conversation switch, and the page being hidden or closed (`pagehide`,
 * `beforeunload`, `visibilitychange`) are all moments where "the timer will get
 * to it" is not good enough. Synchronous by design - the caller is about to lose
 * the process or the row.
 */
export const flushComposerDraftPersist = (): void => {
	writePendingDraft();
};

/**
 * Drop the queued write WITHOUT writing it.
 *
 * The other half of R1-1 (`getItem`, below): a document that adopts another
 * document's write replaces its whole row map with the disk's, so a payload still
 * queued here describes a state this document no longer holds - landing it 300 ms
 * later would revert the newer foreign draft for the FIRST document too. Called by
 * the storage-event adoption, which is the only place a document learns that its
 * own copy is the older one.
 */
export const discardQueuedComposerDraftWrite = (): void => {
	pendingDraft = null;
	if (pendingDraftTimer !== null) {
		clearTimeout(pendingDraftTimer);
		pendingDraftTimer = null;
	}
};

/**
 * The persist storage, debounced: `setItem` queues, everything else is immediate.
 *
 * A READ DOES NOT WRITE, and that is a fix rather than an omission (agent review
 * round 1, R1-1). `getItem` used to flush the queue first, on the theory that a
 * pending payload is NEWER than the disk. That theory holds for exactly one caller
 * and is inverted for the other:
 *
 *  - boot (persist's own hydrate at store creation): the queue is empty by
 *    construction - nothing has called `setItem` yet - so the flush was a no-op;
 *  - the cross-window adoption (`conversation-input-sync.ts`), the ONLY runtime
 *    `rehydrate()` caller: it exists because the DISK is the newer copy, and the
 *    queue it would land holds this document's stale rows. Because a document
 *    writes the same key it is about to read, the flush wrote its own copy over the
 *    other document's newer draft and then hydrated it back, so the adopting window
 *    adopted nothing and reverted the other document's rows on disk.
 *
 * So the ordering is named where it belongs: the queue is the newest copy only for
 * a document that has not been told otherwise, and `getItem` is never told. The
 * adoption drops its own queue (`discardQueuedComposerDraftWrite`) and reads.
 */
const composerDraftPersistStorage: PersistStorage<PersistedDraftRows> = {
	getItem: (name) => {
		const storage = resolveLocalStorage();
		if (!storage) return null;
		const raw = storage.getItem(name);
		if (raw === null) return null;
		try {
			return JSON.parse(raw) as PersistedDraftValue;
		} catch {
			// A payload an older build could not finish writing is not a draft.
			return null;
		}
	},
	setItem: (name, value) => {
		/*
		 * THE WHOLE VALUE, wrapper included: persist's `getItem` contract is
		 * `{ state, version }`, and a payload written without it hydrates as nothing
		 * - the draft would appear to survive in memory and vanish on the next boot.
		 */
		pendingDraft = value;
		pendingDraftKey = name;
		if (pendingDraftTimer !== null) clearTimeout(pendingDraftTimer);
		pendingDraftTimer = setTimeout(() => {
			pendingDraftTimer = null;
			writePendingDraft();
		}, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS);
	},
	removeItem: (name) => {
		pendingDraft = null;
		if (pendingDraftTimer !== null) {
			clearTimeout(pendingDraftTimer);
			pendingDraftTimer = null;
		}
		resolveLocalStorage()?.removeItem(name);
	},
};

/*
 * THE LAST RESORT, and the reason a 300 ms window is safe to offer: the process
 * tells the renderer before it goes away, and a hidden document is one whose
 * timers may be throttled to the point of never firing. Both listeners are
 * best-effort by nature - a SIGKILL reaches neither - which is why the seams that
 * retire a draft flush eagerly rather than relying on them.
 */
if (
	typeof window !== "undefined" &&
	typeof window.addEventListener === "function"
) {
	window.addEventListener("pagehide", writePendingDraft);
	window.addEventListener("beforeunload", writePendingDraft);
	window.document?.addEventListener("visibilitychange", () => {
		if (window.document.visibilityState === "hidden") writePendingDraft();
	});
}

/** Discard hands even unsent chips to the undo snapshot until it expires. */
export function composerPreviewPaths(row: ConversationInputState): string[] {
	return [
		...(row.attachments ?? []).map((chip) => chip.path),
		...(row.inFlight?.attachments ?? []),
	];
}

// Edit can put a claim's URL in a second row (even under a different identity).
// Release only after the write, when both stores' remaining owners are visible.
export type DraftPreviews = Map<
	string,
	Pick<Attachment, "digest" | "mimeType" | "bytes"> | undefined
>;
let draftPreviews: DraftPreviews = new Map();

function releaseUnusedPreviews(paths: Iterable<string>): void {
	const candidates = new Set<string>();
	for (const path of paths) {
		if (path.startsWith("blob:") && !draftPreviews.has(path))
			candidates.add(path);
	}
	if (!candidates.size) return;
	for (const row of Object.values(
		useConversationInputStore.getState().inputByConversation,
	)) {
		for (const path of composerPreviewPaths(row)) candidates.delete(path);
		if (!candidates.size) return;
	}
	for (const path of candidates) releaseStagedImagePreview(path);
}

/** The composer sees no session state, just preview URLs and their durable refs. */
export function setDraftPreviewOwners(next: DraftPreviews): void {
	const previous = draftPreviews;
	draftPreviews = next;
	releaseUnusedPreviews(previous.keys());
}

export const useConversationInputStore = create<ConversationInputStoreState>()(
	persist(
		(set, get) => ({
			inputByConversation: {},

			addReply: (conversationId, reply) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				const existingReplies = Array.isArray(existing.replies)
					? existing.replies
					: [];
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							replies: [...existingReplies, reply],
						},
					},
				});
			},

			removeReply: (conversationId, replyId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							replies: existing.replies.filter((r) => r.id !== replyId),
						},
					},
				});
			},

			clearReplies: (conversationId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							replies: [],
						},
					},
				});
			},

			insertInlineQuote: (conversationId, quote) => {
				if (!quote.text) return;
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				const existingReplies = Array.isArray(existing.replies)
					? existing.replies
					: [];
				const currentInput = existing.currentInput ?? "";
				const index = nextQuoteIndex(currentInput, existingReplies);
				const reply: Reply & { index: number } = {
					id: quote.id ?? crypto.randomUUID(),
					text: quote.text,
					index,
					...(quote.sourceRecordId !== undefined
						? { sourceRecordId: quote.sourceRecordId }
						: {}),
				};
				const { nextBuffer } = insertQuoteAt(currentInput, null, reply);
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							currentInput: nextBuffer,
							replies: [...existingReplies, reply],
							textRevision: (existing.textRevision ?? 0) + 1,
							lateDelivered:
								existing.lateDelivered === "overlap" &&
								!overlapStillTrue(existing, nextBuffer)
									? undefined
									: existing.lateDelivered,
						},
					},
				});
			},

			syncInlineReplies: (conversationId, replies) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) {
					if (replies.length === 0) return;
					set({
						inputByConversation: {
							...get().inputByConversation,
							[conversationId]: {
								currentInput: "",
								submittedMessages: [],
								currentHistoryIndex: null,
								replies,
								attachments: [],
							},
						},
					});
					return;
				}
				if (existing.replies === replies) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							replies,
						},
					},
				});
			},

			addAttachment: (conversationId, attachment) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				const existingAttachments = Array.isArray(existing.attachments)
					? existing.attachments
					: [];
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							attachments: [...existingAttachments, attachment],
						},
					},
				});
			},

			updateAttachment: (conversationId, attachmentId, patch) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				let changed = false;
				const nextAttachments = existing.attachments.map((a) => {
					if (a.id !== attachmentId) return a;
					changed = true;
					return { ...a, ...patch };
				});
				if (!changed) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							attachments: nextAttachments,
						},
					},
				});
			},

			removeAttachment: (conversationId, attachmentId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				const removed = existing.attachments.filter(
					(a) => a.id === attachmentId,
				);
				const remaining = existing.attachments.filter(
					(a) => a.id !== attachmentId,
				);
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							attachments: remaining,
						},
					},
				});
				releaseUnusedPreviews(removed.map((chip) => chip.path));
			},

			clearAttachments: (conversationId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				const removed = existing.attachments;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							attachments: [],
						},
					},
				});
				releaseUnusedPreviews(removed.map((chip) => chip.path));
			},

			setCurrentInput: (
				conversationId: string,
				value: string,
				unredactedChars = 0,
			) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							/*
							 * THE `overlap` SENTENCE RETIRES WITH THE WORDS IT DESCRIBES (UX round 4,
							 * U17). It says the delivered message's words are still in the box,
							 * which stops being true the moment the user deletes them - and a
							 * sentence about a box that no longer exists is the app describing a
							 * state the user can see is not there. Only the `overlap` arm clears
							 * this way: on `draft-only` the delivered words are already out, so the
							 * note is about the DELIVERY and stays true however the box changes.
							 */
							lateDelivered:
								existing.lateDelivered === "overlap" &&
								!overlapStillTrue(existing, value)
									? undefined
									: existing.lateDelivered,
							currentInput: value,
							hasDictatedDraft: value ? existing.hasDictatedDraft : undefined,
							/*
							 * AN EMPTY DRAFT DISCLOSES NOTHING, enforced here rather than at each
							 * writer so it cannot be forgotten by one of them: the sentence says
							 * "N characters are now PLAIN TEXT in the composer", and a box holding
							 * no characters cannot be holding N of them. That is reachable
							 * through the ordinary edit path — the operator selects all and
							 * deletes, which writes the empty draft with the disclosure still in
							 * hand — and a restored notice over an empty box is a claim about
							 * nothing.
							 */
							unredactedChars: value ? unredactedChars : 0,
						},
					},
				});
			},

			setHasDictatedDraft: (conversationId, hasDictatedDraft) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				const nextFlag = hasDictatedDraft ? true : undefined;
				if (existing.hasDictatedDraft === nextFlag) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							hasDictatedDraft: nextFlag,
						},
					},
				});
			},

			getUnredactedChars: (conversationId) =>
				get().inputByConversation[conversationId]?.unredactedChars || 0,

			getCurrentInput: (conversationId) => {
				return get().inputByConversation[conversationId]?.currentInput || "";
			},

			addSubmittedMessage: (conversationId, message) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				// Avoid duplicate consecutive entries
				const last =
					existing.submittedMessages[existing.submittedMessages.length - 1];
				const newMessages =
					message && message !== last
						? [
								...existing.submittedMessages.slice(
									-MAX_SUBMITTED_MESSAGES + 1,
								),
								message,
							]
						: existing.submittedMessages;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							submittedMessages: newMessages,
						},
					},
				});
			},

			getSubmittedMessages: (conversationId) => {
				return (
					get().inputByConversation[conversationId]?.submittedMessages || []
				);
			},

			clearSubmittedMessages: (conversationId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							submittedMessages: [],
						},
					},
				});
			},

			getCurrentHistoryIndex: (conversationId) => {
				return (
					get().inputByConversation[conversationId]?.currentHistoryIndex ?? null
				);
			},

			/**
			 * Set the current history navigation index for a conversation, clamped to valid range.
			 * @param conversationId - The ID of the conversation
			 * @param index - The index to set (null = not navigating)
			 */
			setCurrentHistoryIndex: (conversationId, index) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				const messages = existing.submittedMessages;
				let clampedIndex: number | null = null;
				if (typeof index === "number" && messages.length > 0) {
					clampedIndex = Math.max(0, Math.min(index, messages.length - 1));
				}
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							currentHistoryIndex: clampedIndex,
						},
					},
				});
			},

			resetCurrentHistoryIndex: (conversationId) => {
				const existing = get().inputByConversation[conversationId];
				if (!existing) return;
				/*
				 * ALREADY AT REST IS NOT A WRITE. Every keystroke calls this to abandon a
				 * history walk it was not doing: `currentHistoryIndex` is `null` in the
				 * ordinary case, so the old unconditional `set()` allocated a new state
				 * object, notified every subscriber and ran a whole persist pass for a
				 * change that was not a change - the second of the two writes measured on
				 * the typing path (B1). The value written below is identical by
				 * construction, so skipping it is not observable in the state.
				 */
				if ((existing.currentHistoryIndex ?? null) === null) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							currentHistoryIndex: null,
						},
					},
				});
			},

			clearAll: (conversationId) => {
				const current = get().inputByConversation;
				if (!(conversationId in current)) return;
				const { [conversationId]: _, ...rest } = current;
				set({
					inputByConversation: rest,
				});
			},

			restoreRow: (conversationId, row) => {
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...row,
							/* The write announcement; the declaration above carries the why (R9/U7b). */
							textRevision: (row.textRevision ?? 0) + 1,
						},
					},
				});
			},

			beginInFlight: (conversationId, payload, record = true) => {
				const row = get().inputByConversation[conversationId] ?? EMPTY_ROW;
				const chipIds = new Set(payload.attachments.map((chip) => chip.id));
				const replyIds = new Set(payload.replies.map((reply) => reply.id));
				const textLeaves = row.currentInput === payload.text;
				/*
				 * AN ALREADY-EMPTY ROW IS STILL A BOX WRITE (agent review round 2's F1,
				 * measured on the built app): a mounted composer that was REMOUNTED while
				 * this send was landing seeds its box from the row's text - then the echo's
				 * own clear empties the row and bumps the revision in the same commit, and
				 * the mount read swallows that bump (`use-message-input`'s first read is
				 * not an adoption). The acceptance-time clear then found nothing left to
				 * take, returned silently, and the box kept words the app had already sent
				 * - Enter over them posted a second copy. So the write announces the box
				 * whenever the row holds nothing of the user's any more, not only when THIS
				 * call takes the text out: the revision is the only channel that reaches a
				 * mounted box, and "the sent text is gone" is exactly what it has to say.
				 *
				 * The `textLeaves` arm keeps its own limit: a row holding something ELSE is
				 * newer typed text, and that is never wiped by a send that is already over.
				 */
				const announcesBox = textLeaves || row.currentInput === "";
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...row,
							currentInput: textLeaves ? "" : row.currentInput,
							hasDictatedDraft: textLeaves ? undefined : row.hasDictatedDraft,
							unredactedChars: textLeaves ? 0 : row.unredactedChars,
							/*
							 * The echo took the text out of the box, so the store is the author of a
							 * box write and says so - the composer that pressed clears itself on the
							 * echo's paint (see `onEchoPainted`), and this is what reaches a composer
							 * that was remounted under the press, where nothing else would.
							 */
							textRevision: announcesBox
								? (row.textRevision ?? 0) + 1
								: row.textRevision,
							attachments: (row.attachments ?? []).filter(
								(chip) => !chipIds.has(chip.id),
							),
							replies: (row.replies ?? []).filter(
								(reply) => !replyIds.has(reply.id),
							),
							inFlight: record
								? {
										text: payload.text,
										attachments: payload.attachments.map((chip) => chip.path),
										replies: [...payload.replies],
										unredactedChars: textLeaves ? row.unredactedChars : 0,
										volatileText: payload.volatileText,
									}
								: row.inFlight,
							// A new send supersedes the last returned message and its note.
							returned: undefined,
							lateDelivered: undefined,
						},
					},
				});
			},

			settleInFlight: (conversationIds) => {
				const rows = { ...get().inputByConversation };
				const toRelease: string[] = [];
				let changed = false;
				for (const id of conversationIds) {
					const row = rows[id];
					if (!row || (!row.inFlight && !row.returned)) continue;
					toRelease.push(...(row.inFlight?.attachments ?? []));
					rows[id] = { ...row, inFlight: undefined, returned: undefined };
					changed = true;
				}
				if (changed) set({ inputByConversation: rows });
				releaseUnusedPreviews(toRelease);
			},

			returnInFlight: (from, to) => {
				const rows = { ...get().inputByConversation };
				const source = rows[from];
				const payload = source?.inFlight ?? rows[to]?.inFlight;
				let target = rows[to] ?? EMPTY_ROW;
				if (from !== to && source) {
					/*
					 * The identity flip: the pane that sent is gone, and anything its row
					 * still holds (text that never reached the echo, chips attached during
					 * the create hop) belongs to the conversation that now exists.
					 */
					target = foldReturn(
						target,
						{
							text: source.currentInput ?? "",
							attachments: (source.attachments ?? []).map((chip) => chip.path),
							replies: source.replies ?? [],
							unredactedChars: source.unredactedChars,
						},
						() => crypto.randomUUID(),
					);
					target = { ...target, returned: rows[to]?.returned };
					delete rows[from];
				}
				if (payload)
					target = foldReturn(target, payload, () => crypto.randomUUID());
				if (!payload && from === to) return;
				rows[to] = target;
				set({ inputByConversation: rows });
			},

			adoptReturnedText: (conversationId) => {
				const row = get().inputByConversation[conversationId];
				if (row?.pendingText === undefined) return null;
				// Against the persisted text rather than the hook's state: the hook's
				// state is one render behind on a fresh mount (its initialiser has
				// only just asked for the persisted value), and outside a capture the
				// two are the same text because every keystroke writes it here.
				const merged = mergeReturnedText(
					row.currentInput ?? "",
					row.pendingText,
				);
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...row,
							currentInput: merged,
							pendingText: undefined,
							/*
							 * A store-side write of the box, so the revision moves: the hook
							 * mirrors it, which is what makes the adopted text the textarea's
							 * text rather than a value held in one place and shown in another.
							 */
							textRevision: (row.textRevision ?? 0) + 1,
						},
					},
				});
				return merged;
			},

			returnPayload: (conversationId, payload) => {
				const row = get().inputByConversation[conversationId] ?? EMPTY_ROW;
				if (row.inFlight) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: foldReturn(row, payload, () =>
							crypto.randomUUID(),
						),
					},
				});
			},

			reconcileDelivered: (conversationId) => {
				const row = get().inputByConversation[conversationId];
				if (!row) return;
				/** Nothing of anybody's on screen: no chips, no quotes, no text. */
				const empty = (candidate: ConversationInputState) =>
					(candidate.currentInput ?? "") === "" &&
					(candidate.attachments ?? []).length === 0 &&
					(candidate.replies ?? []).length === 0;
				const hadPayload =
					row.returned !== undefined || row.inFlight !== undefined;
				/*
				 * TWO ARMS, and both are about what is ON SCREEN. A row handed the payload
				 * back compares against the record of it (`composerHoldsExactly`); a row
				 * with nothing handed back - the send never came home, or the user cleared
				 * it - is silent when the composer holds nothing of anybody's, which is the
				 * same "nothing to clear, nothing to say" answer without a payload to
				 * compare against.
				 *
				 * AND A THIRD THAT IS NOW SEPARATED FROM BOTH (review round 2, R2/U1). A
				 * row that is NOT the delivered payload is not necessarily "edited": it is
				 * usually the delivered message PLUS the user's own next line, because the
				 * merge wrote the message first and the user kept typing. Clearing that box
				 * would take their words away; keeping it whole gave the next press the
				 * delivered words to send a second time, and the round reproduced exactly
				 * that (row a9cbe9bf, then c47f3028). So the delivered payload comes OUT -
				 * see `stripDeliveredPayload` - and the note says which of the two boxes it
				 * is over, because only one of them can be told "what's here now hasn't
				 * been sent".
				 */
				const exact = row.returned
					? composerHoldsExactly(row, row.returned)
					: empty(row);
				const stripped = row.returned
					? stripDeliveredPayload(row, row.returned)
					: null;
				const cleared: ConversationInputState = {
					...row,
					currentInput: "",
					unredactedChars: 0,
					attachments: [],
					replies: [],
					pendingText: undefined,
					returned: undefined,
					inFlight: undefined,
					lateDelivered: undefined,
					/*
					 * AND ITS TEXT WITH IT (review round 7, R7-1). The gate in `partialize` keys
					 * on `volatilePendingText`, which this row RESETS, so a copy left here
					 * outlives the flag that guarded it: the masked-capture secret was measured
					 * landing in localStorage and staying there through every later write, with
					 * the note gone. `dismissLateDelivery` already drops the pair; this is the
					 * same shape on the two paths that clear a row without dismissing a note.
					 */
					lateDeliveredText: undefined,
					volatilePendingText: undefined,
					textRevision: (row.textRevision ?? 0) + 1,
				};
				/*
				 * One term, two fields: the flag below turns OFF when the box is empty, and the
				 * delivered-text copy is gated on the same fact rather than on `stripped.box`
				 * alone (review round 8, R8-1).
				 */
				const boxIsEmpty = (stripped?.row.currentInput ?? "") === "";
				const kept: ConversationInputState =
					stripped && !empty(stripped.row)
						? {
								...stripped.row,
								returned: undefined,
								inFlight: undefined,
								// Conservation, not precision: any text still in the box that was
								// written inside a masked capture keeps the whole row off disk.
								volatilePendingText: boxIsEmpty
									? undefined
									: row.volatilePendingText,
								/*
								 * THE COPY GOES WITH THE FLAG THAT GATES IT (review round 8, R8-1). This
								 * arm resets `volatilePendingText` when the box is empty and kept the
								 * delivered text in the same object literal, so exactly where the flag
								 * became `undefined` the `partialize` gate stopped applying - reachable
								 * through public actions alone (a volatile return, the user deletes the
								 * text, a chip or quote of their own stays), after which the
								 * masked-capture secret stayed on disk through every later write,
								 * including the notice's own dismissal. Same term, both fields.
								 *
								 * AND THE NOTE IS ROUTED LIKE THE EMPTIED ARM'S: `stripped.box` is
								 * "overlap" even when the box is EMPTY, and that copy claims the delivered
								 * message's words are still in the box. A box with nothing in it cannot
								 * make that claim, so it gets the muted delivered sentence instead -
								 * Q7-1's reasoning, one arm over.
								 */
								lateDelivered:
									stripped.box === "overlap" && boxIsEmpty
										? "draft-only"
										: stripped.box,
								/*
								 * The words this arm is ABOUT, carried so the note can be retired
								 * when the user deletes them and only then (U17).
								 */
								lateDeliveredText:
									stripped.box === "overlap" && !boxIsEmpty
										? row.returned?.text
										: undefined,
								// The box itself moved, so the hook has to be told - the same
								// revision channel every other store-side write uses.
								textRevision: (row.textRevision ?? 0) + 1,
							}
						: {
								...row,
								returned: undefined,
								inFlight: undefined,
								// Only worth saying when something of that message is still on
								// screen for the user to wonder about.
								/*
								 * AND THE SENTENCE THAT CLAIMS NOTHING ABOUT THE BOX (review round 7
								 * Q7-1, re-routed by design round 9's D17). This arm is reached with
								 * `hadPayload` true and no `returned` payload - the in-flight shape -
								 * so the delivered text is UNKNOWN and nothing here has read
								 * `currentInput` at all. Neither of the box-describing sentences can
								 * be used: `overlap`'s says the delivered words are still in the box,
								 * and `draft-only`'s says what is here now has not been sent - false
								 * wherever the text-loss rule left those words in place, and false in
								 * the direction that hides a repeat. `delivered` says only what is
								 * known: the earlier message arrived.
								 */
								lateDelivered:
									hadPayload && row.returned?.text
										? "overlap"
										: hadPayload
											? "delivered"
											: undefined,
								lateDeliveredText: hadPayload ? row.returned?.text : undefined,
							};
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]:
							exact || (stripped !== null && empty(stripped.row))
								? cleared
								: kept,
					},
				});
				releaseUnusedPreviews(composerPreviewPaths(row));
			},

			dismissLateDelivery: (conversationId) => {
				const row = get().inputByConversation[conversationId];
				if (!row?.lateDelivered) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...row,
							lateDelivered: undefined,
							lateDeliveredText: undefined,
						},
					},
				});
			},

			clearComposer: (conversationId) => {
				const row = get().inputByConversation[conversationId];
				if (!row) return;
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...row,
							currentInput: "",
							hasDictatedDraft: undefined,
							unredactedChars: 0,
							attachments: [],
							replies: [],
							pendingText: undefined,
							volatilePendingText: undefined,
							returned: undefined,
							inFlight: undefined,
							lateDelivered: undefined,
							// Cleared for the same reason as the reconciled row: the flag this
							// copy was gated on is reset here, so the copy goes with it (R7-1).
							lateDeliveredText: undefined,
							/*
							 * THE BOX ITSELF, not only the row: the press promises the composer
							 * empties, and the words are in the textarea the hook owns. Without
							 * this the text stayed on screen with the chips and the notice gone,
							 * and the next press sent it glued to whatever was typed after it
							 * (review round 1, B2/Q-1/U3).
							 */
							textRevision: (row.textRevision ?? 0) + 1,
						},
					},
				});
				releaseUnusedPreviews(composerPreviewPaths(row));
			},

			/*
			 * THE STORE WROTE THE BOX, for a writer that is not the box.
			 *
			 * `setCurrentInput` is the KEYSTROKE writer: the composer calls it on every
			 * change, so it deliberately does not bump `textRevision` - bumping there
			 * would make the composer mirror its own keystrokes back at itself. But that
			 * leaves no way for the app to move the box's text, and the hook mirrors
			 * store text only when the revision says the store is the author.
			 *
			 * ITS CALLERS TODAY are the agent-config box (`config-composer.tsx` seeds it
			 * with a starting request and clears it) and a draft restage that consumes
			 * a slash command without changing the draft's key. Measured
			 * consequence before this action existed, from its FIRST caller - the asks
			 * drawer's draft swap, which no longer exists (design 5.0's R7, retired on
			 * 2026-10-07 when the main composer stopped answering asks): it wrote
			 * `currentInput` and the textarea did not move, so a chat draft was still in
			 * the box after the swap and went out as the ANSWER to the agent's question
			 * (agent review F1 / QA Q-1 / UX U1 - all three streams, same defect). The
			 * caller is gone and the defect is the reason the action exists: any
			 * app-side writer of the box needs the revision bump.
			 *
			 * The row is created when absent, because the first write a conversation
			 * ever sees can be an app-side one (a restage into a fresh key), and an empty
			 * `value` is a real instruction here rather than "no change": a restage that
			 * moves a draft out of a row must leave that box EMPTY.
			 */
			setComposerText: (conversationId, value) => {
				const existing = get().inputByConversation[conversationId] || {
					currentInput: "",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [],
				};
				set({
					inputByConversation: {
						...get().inputByConversation,
						[conversationId]: {
							...existing,
							currentInput: value,
							hasDictatedDraft: value ? existing.hasDictatedDraft : undefined,
							/*
							 * KEPT, NOT ZEROED (agent review round 2, N-3): the store's own
							 * convention, set by `beginInFlight`, is that a disclosure survives
							 * a box write that does not CONSUME the text it measured
							 * (`textLeaves ? 0 : row.unredactedChars`). An app-side edit need
							 * not send the disclosed text, so the row keeps that count.
							 */
							unredactedChars: existing.unredactedChars ?? 0,
							textRevision: (existing.textRevision ?? 0) + 1,
						},
					},
				});
			},
		}),
		{
			name: DRAFT_PERSIST_KEY,
			storage: composerDraftPersistStorage,
			/*
			 * NEVER A CREDENTIAL ON DISK. A payload written while a masked capture was
			 * open keeps its text in memory only - the same rule the keystroke path
			 * follows (`draftHeld`). `pendingText` is derived from a payload that
			 * already passed this gate, so it needs no second one.
			 */
			partialize: partializeConversationInputs,
			// Every hydrate is a fresh process: see `rehydrateInputRows`.
			merge: (persisted, current) => ({
				...current,
				inputByConversation: rehydrateInputRows(
					(persisted as Partial<ConversationInputStoreState> | undefined)
						?.inputByConversation,
				),
			}),
		},
	),
);

registerFallbackQuoteInserter((conversationId, quote) => {
	useConversationInputStore.getState().insertInlineQuote(conversationId, quote);
});
