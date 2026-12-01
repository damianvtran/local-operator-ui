import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import { type AskQueueView, askPaintableAnswers } from "../ask-queue";
import type { TranscriptRecord } from "./transcript-reducer";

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

/** The queue and history belong to the same explicit session. The durable row
 * owns placement as soon as it is paintable. A delivered queue row can only
 * bridge a card already visible on this pane; don't pull old decisions from
 * a settled queue to the tail. A timeout retires an old open frame, but must
 * not hide a subsequently accepted late answer. */
export const asksWithoutReceipts = (
	items: readonly InlineAsk[],
	records: readonly TranscriptRecord[],
	visibleKeys: ReadonlySet<string>,
): InlineAsk[] => {
	if (!items.length) return [];
	const responseIds = new Set<string>();
	const timeoutIds = new Set<string>();
	for (const record of records) {
		if (record.kind === "ask_response") responseIds.add(record.askId);
		if (record.kind === "ask_timeout") timeoutIds.add(record.askId);
	}
	return items.filter(
		({ target, receipt, delivered }) =>
			(!delivered || visibleKeys.has(inlineAskKey(target))) &&
			!responseIds.has(target.askId) &&
			(!timeoutIds.has(target.askId) || receipt?.status === "late"),
	);
};
