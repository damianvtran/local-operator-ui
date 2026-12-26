import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import { typedAskAnswer } from "../ask-public-answers";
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

// Acknowledgement and journal delivery are independent. Only this pane's
// accepted submit grants room, never a draft, a replay or another client's act.
export type SentAsk = InlineAskTarget & {
	viewEpoch: number;
	/** Only the newest send owns room, but answering another Ask must not
	 * demote an earlier same-text reply back to a receipt. No drafts here. */
	earlier?: ReadonlyMap<string, number>;
};

export function rememberSentAsk(previous: SentAsk | undefined, next: SentAsk) {
	if (
		!previous ||
		previous.sessionId !== next.sessionId ||
		previous.viewEpoch !== next.viewEpoch
	)
		return next;
	const earlier = new Map(previous.earlier);
	earlier.set(previous.askId, previous.createdAt ?? 0);
	return { ...next, earlier };
}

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
// Keep the journal intact (including the original Ask call). Only the reader
// sees a user row. Reuse its identity when a history refresh or another
// action leaves the original receipt untouched.
type ReplyRow = Extract<TranscriptRecord, { kind: "user" }>;
const replyRows = new WeakMap<AskResponse, ReplyRow>();
export function withAskReplies(records: TranscriptRecord[], sent?: SentAsk) {
	let shown: TranscriptRecord[] | undefined;
	let user = -1;
	const settledInChat = new Set<string>();
	for (const [index, row] of records.entries()) {
		if (row.kind === "user") user = index;
		// A withdrawal can cite an earlier message, not just the last one.
		// Its result can survive without arguments on a condensed page. Scope
		// this evidence to one Ask lifecycle, never to the words it recorded.
		if (row.kind === "tool") {
			if (row.toolName === "ask" && row.queuedAskId)
				settledInChat.delete(row.queuedAskId);
			if (
				row.toolName === "ask_withdraw" &&
				row.phase === "done" &&
				!row.isError &&
				!row.stopped &&
				!row.neverSent &&
				row.notRunReason == null &&
				row.notRunKind == null
			) {
				const fields = row.details?.ask_id ? row.details : row.args;
				if (
					fields?.reason === "answered_in_chat" &&
					typeof fields.ask_id === "string" &&
					fields.ask_id
				)
					settledInChat.add(fields.ask_id);
			}
			continue;
		}
		if (row.kind === "ask_timeout") settledInChat.delete(row.askId);
		if (
			row.kind !== "ask_response" ||
			settledInChat.delete(row.askId) ||
			row.status !== "answered" ||
			!row.askId ||
			row.secretLost ||
			row.clipped ||
			row.by?.surface === "chat"
		)
			continue;
		let reply = replyRows.get(row);
		if (!reply) {
			const text = typedAskAnswer(row.questions, row.answers);
			if (!text) continue;
			reply = {
				...row,
				kind: "user",
				text,
				images: [],
				askReply: { askId: row.askId, question: row.questions[0].question },
			};
			replyRows.set(row, reply);
		}
		// Legacy receipts can lack both attribution and the withdrawal. Only
		// fall back to the latest exact chat match when we have no positive
		// acknowledgement of a separate Other submission for this request.
		const acceptedFrom =
			sent?.askId === row.askId
				? (sent.createdAt ?? 0)
				: sent?.earlier?.get(row.askId);
		const prior = records[user];
		if (
			(acceptedFrom === undefined || row.ts < acceptedFrom) &&
			prior?.kind === "user" &&
			prior.text === reply.text &&
			records.some(
				(request, i) =>
					i < user &&
					request.kind === "tool" &&
					request.toolName === "ask" &&
					(!request.queuedAskId || request.queuedAskId === row.askId) &&
					(row.toolCallId
						? request.toolCallId === row.toolCallId
						: request.queuedAskId === row.askId),
			)
		)
			continue;
		shown ??= records.slice();
		shown[index] = reply;
		user = -1;
	}
	return shown ?? records;
}

type Position = {
	id: string;
	index: number;
	clipped?: boolean;
	replaceablePrompt?: string;
	/** Clean queued requests without prompt args (`ask(relay=...)`, condensed `ask`
	 * without tool_calls args, or `ask_relay` settlement notes) can be replaced by
	 * any linked card that renders non-empty questions. */
	replaceableWithoutPrompt?: boolean;
};

/** Keep the card's question branch and the trace's replacement test in sync. */
export function inlineAskQuestions(
	response: AskResponse | null | undefined,
	pending?: AskQuestions,
): AskQuestions {
	return response?.status === "dismissed"
		? []
		: (response?.questions ?? pending ?? []);
}

export type InlineAskCard = {
	key: string;
	replacesRequestId?: string;
	/** Durable `ask_relay` note row superseded when a settled relay mounts at its tool call. */
	suppressedNoteId?: string;
} & ({ ask: InlineAsk } | { record: AskResponse });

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
	/**
	 * The caller's already-known answer to
	 * `records.some(row => row.kind === "ask_response")` (the transcript
	 * projection carries it across a streaming token); absent asks the scan.
	 * Only consulted for the empty-feed shortcut — a pending item still walks
	 * the records to place its card.
	 */
	hasAskResponse?: boolean,
): InlineAskLayout {
	if (
		!items.length &&
		!(hasAskResponse ?? records.some((row) => row.kind === "ask_response"))
	)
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
	let maxRecordTs = 0;
	const journal = new Map<string, { row: AskJournalRow; index: number }[]>();
	const replies = new Map<string, number>();
	type Request = Position & { askId?: string };
	const calls = new Map<string, Request>();
	const requests = new Map<string, Request | null>();
	const relayRequests = new Map<string, Request | null>();
	const relayNotes = new Map<string, Position | null>();
	const responses: { row: AskResponse; index: number }[] = [];
	for (const [index, row] of records.entries()) {
		if (Number.isFinite(row.ts) && row.ts > maxRecordTs) maxRecordTs = row.ts;
		if (row.kind === "user" || isFinalResponse(row)) latestTurnIndex = index;
		if (row.kind === "user" && row.askReply)
			replies.set(row.askReply.askId, row.ts);
		if (
			row.kind === "tool" &&
			row.toolName === "ask" &&
			row.phase === "done" &&
			!hydratedPrefixIds.has(row.id) &&
			!row.isError &&
			!row.neverSent
		) {
			const clean =
				!row.stopped && row.notRunReason == null && row.notRunKind == null;
			if (
				row.queuedAskId !== null &&
				(row.queuedAskId !== undefined || !row.stopped)
			) {
				const prompt =
					clean && row.args ? summaryFromArgs("ask", row.args) : undefined;
				const request: Request = {
					id: row.id,
					index,
					clipped: !!row.clipped,
					askId: row.queuedAskId,
					// An interrupted request can still anchor a card, but its trace also
					// conveys the interruption. Only a clean request can be replaced;
					// when server condensation dropped the empty assistant `tool_calls`
					// args from an explicitly queued request, the bare trace has no
					// prompt to preserve either.
					replaceablePrompt: prompt || undefined,
					replaceableWithoutPrompt:
						clean && Boolean(row.queuedAskId) && !row.args,
				};
				calls.set(row.toolCallId, request);
				if (row.queuedAskId)
					requests.set(
						row.queuedAskId,
						requests.has(row.queuedAskId) ? null : request,
					);
			} else if (
				typeof row.relayedAskId === "string" &&
				row.relayedAskId.length > 0
			) {
				const relayRequest: Request = {
					id: row.id,
					index,
					clipped: !!row.clipped,
					askId: row.relayedAskId,
					// Relayed `ask(relay=...)` args carry only the target reference,
					// never question text; the relayed card carries the questions.
					replaceableWithoutPrompt: clean,
				};
				relayRequests.set(
					row.relayedAskId,
					relayRequests.has(row.relayedAskId) ? null : relayRequest,
				);
			}
		}
		if (
			row.kind === "custom" &&
			row.customType === "ask_relay" &&
			!hydratedPrefixIds.has(row.id)
		) {
			const relayAskId =
				row.relayAskId ||
				(row.id.startsWith("ask-relay-")
					? row.id.slice("ask-relay-".length)
					: "");
			if (relayAskId) {
				const notePos: Position = {
					id: row.id,
					index,
					clipped: !!row.clipped,
					replaceableWithoutPrompt: true,
				};
				relayNotes.set(relayAskId, relayNotes.has(relayAskId) ? null : notePos);
			}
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
			// An Ask card can replace duplicate prompt ink, not the only door to
			// the full journal row. The card still anchors at the clipped trace.
			const replaces =
				!position.clipped &&
				(prompt
					? questions.some(
							({ question }) => summaryFromArgs("ask", { question }) === prompt,
						)
					: Boolean(
							position.replaceableWithoutPrompt &&
								questions.some(
									({ question }) =>
										summaryFromArgs("ask", { question }).length > 0,
								),
						));
			cards.push(replaces ? { ...card, replacesRequestId: position.id } : card);
			after.set(position.id, cards);
		}
		if ("record" in card) journalIds.add(card.record.id);
	};
	for (const [key, ask] of queue) {
		const committed = prior.get(key);
		const { createdAt, askId } = ask.target;
		// The owner can publish the receipt before retiring the queue card.
		const repliedAt = replies.get(askId);
		if (
			!ask.relay &&
			repliedAt !== undefined &&
			(createdAt === undefined || repliedAt >= createdAt)
		)
			continue;
		if (ask.relay) {
			const relayRequest = relayRequests.get(askId) ?? undefined;
			const relayNote = relayNotes.get(askId) ?? undefined;
			let position: Position | undefined;
			let suppressedNoteId: string | undefined;
			if (relayRequest) {
				position = relayRequest;
				if (relayNote && !relayNote.clipped && relayNote.id !== relayRequest.id)
					suppressedNoteId = relayNote.id;
			} else if (ask.receipt && relayNote) {
				position = relayNote;
			}
			if (position && hydratedPrefixIds.has(position.id)) {
				position = undefined;
				suppressedNoteId = undefined;
			}
			if (!position && ask.receipt) {
				// Settled relays whose tool row and `ask_relay` note are scrolled above
				// the loaded window (or inside an unhydrated condensed span) must not
				// pile up in tail fallback — including on older cores that leave
				// `delivered: false` on settled relay records.
				if (ask.delivered && !committed) continue;
				if (committed && committed.turn !== turn) continue;
				if (!committed && maxRecordTs > 0) {
					const relayTs =
						ask.receipt.ts > 0 ? ask.receipt.ts : (createdAt ?? 0);
					if (relayTs > 0 && relayTs <= maxRecordTs) continue;
				}
			}
			place(
				suppressedNoteId ? { key, ask, suppressedNoteId } : { key, ask },
				position,
			);
			queueCards.set(key, {
				target: ask.target,
				relay: true,
				turn: ask.receipt && committed ? committed.turn : turn,
			});
			continue;
		}
		if (ask.delivered && !committed) continue;
		const facts = factsFor(ask.target);
		if (facts.some(({ row }) => row.kind === "ask_response")) continue;
		if (
			ask.receipt?.status !== "late" &&
			facts.some(({ row }) => row.kind === "ask_timeout")
		)
			continue;
		let position: Position | undefined;
		if (ask.receipt?.status !== "late") {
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
