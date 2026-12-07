import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import { type AskQueueView, askPaintableAnswers } from "../ask-queue";
import { summaryFromArgs } from "../components/trace/tool-row-model";
import type { TranscriptRecord } from "./transcript-reducer";
import { paintsSomething } from "./transcript-rows";
import { isFinalResponse, isQuietTurnCall } from "./turn-segments";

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
	/** Relays point outside the session; their creation does not date the question. */
	relay?: boolean;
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

const inlineSlotKey = (target: InlineAskTarget): string =>
	`inline-ask:${inlineAskKey(target)}`; // i18n: ignore internal transcript slot key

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
		const relay = Boolean(ask.relay);
		if (canAnswer) return [{ target, questions, relay }];
		if (status !== "answered" && status !== "late") return [];
		return [
			{
				target,
				questions,
				relay,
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

type AskResponse = Extract<AskJournalRow, { kind: "ask_response" }>;
type Position = { id: string; index: number; replaceablePrompt?: string };

/** Keep the card's question branch and the trace's replacement test in sync. */
export function inlineAskQuestions(
	response: AskResponse | null | undefined,
	pending?: AskQuestions,
): AskQuestions {
	return response?.status === "dismissed"
		? []
		: (response?.questions ?? pending ?? []);
}

export type InlineAskCard = { key: string; replacesRequestId?: string } & (
	| { ask: InlineAsk }
	| { record: AskResponse }
);

type QueueCard = {
	target: InlineAskTarget;
	turn: string | null;
	relay?: boolean;
	recordId?: string;
};

export type InlineAskLayout = {
	after: ReadonlyMap<string, readonly InlineAskCard[]>;
	fallback: readonly InlineAskCard[];
	queueCards: ReadonlyMap<string, QueueCard>;
};

const EMPTY_LAYOUT: InlineAskLayout = {
	after: new Map(),
	fallback: [],
	queueCards: new Map(),
};

/** The live queue can arrive before the Ask tool result. `created_at` can date a
 * gap between loaded rows, but cannot identify a tool. Refuse ties, conflicting
 * journal/time order or a cut through a server-condensed span. An unbracketed
 * queue row has only the existing fallback; an answer time is never an anchor. */
function creationPosition(
	records: readonly TranscriptRecord[],
	createdAt: number | undefined,
): Position | undefined {
	if (createdAt === undefined || !Number.isFinite(createdAt) || createdAt <= 0)
		return;
	let before: Position | undefined;
	let bracketed = false;
	for (const [index, row] of records.entries()) {
		if (
			row.kind === "ask_response" ||
			row.kind === "ask_timeout" ||
			isQuietTurnCall(row) ||
			!paintsSomething(row) ||
			!Number.isFinite(row.ts) ||
			row.ts <= 0
		)
			continue;
		if (row.ts === createdAt) return;
		if (row.ts > createdAt) bracketed = true;
		else {
			if (bracketed) return;
			before =
				row.kind === "collapsed_segment" ? undefined : { id: row.id, index };
		}
	}
	return bracketed ? before : undefined;
}

/** Paint beside the request without changing the canonical journal. The commit
 * state is only for queue identity and legacy handoff: cold history can place a
 * receipt from its own call id or the Ask tool's exact enqueue result. */
export function projectInlineAsks(
	items: readonly InlineAsk[],
	records: readonly TranscriptRecord[],
	prior = EMPTY_LAYOUT.queueCards,
): InlineAskLayout {
	if (!items.length && !records.some((row) => row.kind === "ask_response"))
		return EMPTY_LAYOUT;
	// Loading a prefix doesn't dissolve a server-condensed span: it still owns
	// the whole-span summary, anchor, and load-more control. Keep cards in their
	// fallback or journal slot until the renderer can split that span safely.
	const hydratedPrefixIds = new Set<string>();
	for (const row of records) {
		if (row.kind !== "collapsed_segment") continue;
		for (const id of row.hydratedIds ?? []) hydratedPrefixIds.add(id);
	}
	let latestTurnIndex = -1;
	const journal = new Map<string, { row: AskJournalRow; index: number }[]>();
	type Request = Position & { askId?: string };
	const calls = new Map<string, Request>();
	const requests = new Map<string, Request | null>();
	const responses: { row: AskResponse; index: number }[] = [];
	for (const [index, row] of records.entries()) {
		if (row.kind === "user" || isFinalResponse(row)) latestTurnIndex = index;
		if (
			row.kind === "tool" &&
			row.toolName === "ask" &&
			row.phase === "done" &&
			!hydratedPrefixIds.has(row.id) &&
			!row.isError &&
			!row.neverSent &&
			row.queuedAskId !== null &&
			(row.queuedAskId !== undefined || !row.stopped)
		) {
			const request = {
				id: row.id,
				index,
				askId: row.queuedAskId,
				// An interrupted request can still anchor a card, but its trace also
				// conveys the interruption. Only a clean request can be replaced.
				replaceablePrompt:
					!row.stopped &&
					row.notRunReason == null &&
					row.notRunKind == null &&
					row.args
						? summaryFromArgs("ask", row.args)
						: undefined,
			};
			calls.set(row.toolCallId, request);
			if (row.queuedAskId)
				requests.set(
					row.queuedAskId,
					requests.has(row.queuedAskId) ? null : request,
				);
		}
		if (row.kind !== "ask_response" && row.kind !== "ask_timeout") continue;
		if (row.kind === "ask_response") responses.push({ row, index });
		const facts = journal.get(row.askId) ?? [];
		facts.push({ row, index });
		journal.set(row.askId, facts);
	}
	const turn = records[latestTurnIndex]?.id ?? null;
	const receiptPosition = (
		row: AskResponse,
		index: number,
	): Position | undefined => {
		// A late answer follows its timeout as an outcome, not a revived request.
		if (row.status === "late" || !row.askId) return;
		const request = row.toolCallId
			? calls.get(row.toolCallId)
			: requests.get(row.askId);
		if (
			request &&
			request.index < index &&
			(!request.askId || request.askId === row.askId)
		)
			return request;
	};
	// A fact that predates this creation cannot settle a reused queue identity.
	const factsFor = (target: InlineAskTarget) =>
		(journal.get(target.askId) ?? []).filter(
			({ row }) => target.createdAt === undefined || row.ts >= target.createdAt,
		);
	const queue = new Map(items.map((ask) => [inlineSlotKey(ask.target), ask]));
	const queueIds = new Set(items.map(({ target }) => target.askId));
	const queueCards = new Map<string, QueueCard>();
	const journalIds = new Set<string>();
	const after = new Map<string, InlineAskCard[]>();
	const fallback = new Map<string, InlineAskCard>();
	const place = (card: InlineAskCard, position?: Position) => {
		if (position === undefined) fallback.set(card.key, card);
		else {
			const cards = after.get(position.id) ?? [];
			// Placement alone proves neither linkage (a timestamp can name any
			// gap) nor duplication (some linked receipts do not paint the prompt).
			const questions =
				"record" in card
					? inlineAskQuestions(card.record)
					: inlineAskQuestions(card.ask.receipt, card.ask.questions);
			const prompt = position.replaceablePrompt;
			cards.push(
				prompt &&
					questions.some(
						({ question }) => summaryFromArgs("ask", { question }) === prompt,
					)
					? { ...card, replacesRequestId: position.id }
					: card,
			);
			after.set(position.id, cards);
		}
		if ("record" in card) journalIds.add(card.record.id);
	};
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
		const { createdAt, askId } = ask.target;
		let position: Position | undefined;
		if (ask.receipt?.status !== "late" && !ask.relay) {
			const request = requests.get(askId);
			const replaced =
				request &&
				createdAt !== undefined &&
				journal
					.get(askId)
					?.some(
						({ row, index }) => index > request.index && row.ts < createdAt,
					);
			position =
				request && !replaced ? request : creationPosition(records, createdAt);
			if (position && hydratedPrefixIds.has(position.id)) position = undefined;
		}
		place({ key, ask }, position);
		queueCards.set(key, {
			target: ask.target,
			relay: ask.relay,
			// An already visible fallback receipt cannot renew its tail placement
			// simply because delivery lagged into a different turn.
			turn: ask.receipt && committed ? committed.turn : turn,
		});
	}
	for (const [key, card] of prior) {
		if (!queue.has(key) && queueIds.has(card.target.askId)) continue;
		const matches = factsFor(card.target).filter(
			({ row }) => row.kind === "ask_response",
		);
		const match = matches.length === 1 ? matches[0] : undefined;
		if (
			!match ||
			match.row.kind !== "ask_response" ||
			(card.recordId && card.recordId !== match.row.id) ||
			journalIds.has(match.row.id)
		)
			continue;
		const position = receiptPosition(match.row, match.index);
		// A timestamp can provisionally place the queue card, not move a journal
		// fact. With no call evidence, retain the live mount only when the receipt
		// already ends the same turn; it must not cross any intervening journal row.
		if (
			!position &&
			(card.relay ||
				match.row.toolCallId ||
				card.turn !== turn ||
				match.index !== records.length - 1)
		)
			continue;
		place({ key, record: match.row }, position);
		queueCards.set(key, { ...card, recordId: match.row.id });
	}
	for (const { row, index } of responses) {
		if (journalIds.has(row.id)) continue;
		const position = receiptPosition(row, index);
		if (position)
			place({ key: `inline-ask:record:${row.id}`, record: row }, position);
	}
	// Same-gap asks follow creation order, even if acknowledgements arrived out
	// of order. With no anchor, preserve the prior handoff's sibling order.
	const createdAtOf = (card: InlineAskCard) =>
		queueCards.get(card.key)?.target.createdAt ?? 0;
	for (const cards of after.values())
		cards.sort((a, b) => createdAtOf(a) - createdAtOf(b));
	const unplaced: InlineAskCard[] = [];
	if ([...fallback.values()].some((card) => "record" in card)) {
		for (const key of prior.keys()) {
			const card = fallback.get(key);
			if (card) unplaced.push(card);
			fallback.delete(key);
		}
	}
	return { after, fallback: [...unplaced, ...fallback.values()], queueCards };
}
