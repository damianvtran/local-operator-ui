import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import { type AskQueueView, askPaintableAnswers } from "../ask-queue";
import type { TranscriptRecord } from "./transcript-reducer";
import { isFinalResponse } from "./turn-segments";

export type InlineAskTarget = {
	sessionId: string;
	askId: string;
	createdAt?: number;
};

export type InlineAskReveal = {
	target: InlineAskTarget;
	origin: HTMLButtonElement;
};

type AskQuestions = ReadonlyArray<{
	id: string;
	question: string;
	secret?: boolean;
}>;

/** This is display data only; a transcript never receives the drawer's drafts. */
export type InlineAsk = {
	target: InlineAskTarget;
	questions: AskQuestions;
	receipt?: Extract<TranscriptRecord, { kind: "ask_response" }>;
	/** Appended in the journal, not necessarily painted by Desktop yet. */
	delivered?: boolean;
};

const inSession = (sessionId: string, ask: PendingAsk): boolean =>
	ask.session_id == null || ask.session_id === sessionId;

export const matchesInlineAsk = (
	target: InlineAskTarget,
	sessionId: string | null | undefined,
	ask: PendingAsk,
): boolean =>
	sessionId === target.sessionId &&
	inSession(target.sessionId, ask) &&
	ask.ask_id === target.askId &&
	ask.created_at === target.createdAt;

export const inlineAskKey = (target: InlineAskTarget): string =>
	JSON.stringify([target.sessionId, target.askId, target.createdAt ?? null]);

export const inlineAsks = (
	sessionId: string | null | undefined,
	rows: AskQueueView["rows"],
): InlineAsk[] => {
	if (!sessionId) return [];
	return rows.flatMap(({ ask, canAnswer, status }): InlineAsk[] => {
		if (!ask.ask_id || !inSession(sessionId, ask)) return [];
		const target = { sessionId, askId: ask.ask_id, createdAt: ask.created_at };
		const questions = ask.questions.map(({ id, question, secret }) => ({
			id,
			question,
			secret,
		}));
		if (canAnswer) return [{ target, questions }];
		if (status !== "answered" && status !== "late") return [];
		return [
			{
				target,
				questions,
				delivered: ask.delivered === true,
				receipt: {
					kind: "ask_response",
					id: inlineAskKey(target),
					ts: ask.answered_at ?? 0,
					askId: ask.ask_id,
					status,
					questions,
					answers: askPaintableAnswers(questions, ask.answers ?? {}),
					// Only the durable receipt reports loss of a stored credential.
					secretLost: false,
				},
			},
		];
	});
};

type AskJournalRow = Extract<
	TranscriptRecord,
	{ kind: "ask_response" | "ask_timeout" }
>;

type TailCard = { target: InlineAskTarget; turn: string | null } & (
	| { ask: InlineAsk }
	| { record: Extract<AskJournalRow, { kind: "ask_response" }> }
);

export type InlineAskTail = {
	cards: readonly TailCard[];
	/** Actual journal ids, not the queue identities used to keep cards mounted. */
	journalIds: ReadonlySet<string>;
};

const EMPTY_TAIL: InlineAskTail = { cards: [], journalIds: new Set() };

/** Only a committed card in this view can lend its place to the journal. The
 * journal supplies the entire receipt, even after the queue lets go of it.
 * Later conversation (a user message or final answer, not activity) returns it
 * to history, not to a new position at the tail. */
export function projectInlineAskTail(
	items: readonly InlineAsk[],
	records: readonly TranscriptRecord[],
	previous: InlineAskTail = EMPTY_TAIL,
): InlineAskTail {
	if (!items.length && !previous.cards.length) return EMPTY_TAIL;
	const prior = new Map(
		previous.cards.map((card) => [inlineAskKey(card.target), card]),
	);
	const queue = new Map(items.map((ask) => [inlineAskKey(ask.target), ask]));
	const queueIds = new Set(items.map(({ target }) => target.askId));
	let latestTurnIndex = -1;
	const journal = new Map<string, { row: AskJournalRow; index: number }[]>();
	for (const [index, row] of records.entries()) {
		if (row.kind === "user" || isFinalResponse(row)) latestTurnIndex = index;
		if (row.kind !== "ask_response" && row.kind !== "ask_timeout") continue;
		const facts = journal.get(row.askId) ?? [];
		facts.push({ row, index });
		journal.set(row.askId, facts);
	}
	const turn = records[latestTurnIndex]?.id ?? null;
	// Journal ids are per-session Ask ids, not queue incarnation keys. A fact
	// that predates this creation cannot settle (or time out) its reused id.
	const factsFor = (target: InlineAskTarget) =>
		(journal.get(target.askId) ?? []).filter(
			({ row }) => target.createdAt === undefined || row.ts >= target.createdAt,
		);
	const next = new Map<string, TailCard>();
	for (const [key, ask] of queue) {
		const committed = prior.get(key);
		if (ask.delivered && !committed) continue;
		const facts = factsFor(ask.target);
		if (facts.some(({ row }) => row.kind === "ask_response")) continue;
		if (
			ask.receipt?.status !== "late" &&
			facts.some(({ row }) => row.kind === "ask_timeout")
		)
			continue;
		next.set(key, {
			target: ask.target,
			// A still-open ask can be answered in the new turn. An already visible
			// receipt cannot renew its tail placement simply because delivery lagged.
			turn: ask.receipt && committed ? committed.turn : turn,
			ask,
		});
	}

	const journalIds = new Set<string>();
	for (const [key, card] of prior) {
		if (
			card.turn !== turn ||
			(!queue.has(key) && queueIds.has(card.target.askId))
		)
			continue;
		const responses = factsFor(card.target).filter(
			({ row }) => row.kind === "ask_response",
		);
		const match = responses.length === 1 ? responses[0] : undefined;
		if (
			!match ||
			match.row.kind !== "ask_response" ||
			match.index < latestTurnIndex ||
			("record" in card && card.record.id !== match.row.id) ||
			journalIds.has(match.row.id)
		)
			continue;
		journalIds.add(match.row.id);
		next.set(key, { target: card.target, turn, record: match.row });
	}

	if (!journalIds.size)
		return next.size
			? { cards: [...next.values()], journalIds: EMPTY_TAIL.journalIds }
			: EMPTY_TAIL;
	// A journal takeover is a data change, not an insertion above the queue.
	// Keep both the replaced card and its siblings in their committed order.
	const cards: TailCard[] = [];
	for (const key of prior.keys()) {
		const card = next.get(key);
		if (card) cards.push(card);
		next.delete(key);
	}
	return {
		cards: [...cards, ...next.values()],
		journalIds:
			journalIds.size === previous.journalIds.size &&
			[...journalIds].every((id) => previous.journalIds.has(id))
				? previous.journalIds
				: journalIds,
	};
}
