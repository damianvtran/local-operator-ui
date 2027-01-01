import { desktopRequest } from "@shared/api/local-operator/desktop-api";
import { z } from "zod";
import { createStore } from "zustand";
import type { CloudAnswer } from "../../../../shared/desktop-contract";
import {
	type CloudCard,
	type CloudCards,
	type CloudDecision,
	type RequestSet,
	emptyCards,
	legacyRequests,
	projectRequests,
	requestDetail,
	requestSet,
} from "./cloud-requests";

const receipt = z.object({
	id: z.string(),
	attempt_id: z.string(),
	action: z.string(),
	status: z.enum(["settled", "accepted"]),
	state: z.string().min(1),
	revision: z.string().min(1),
	delivered: z.boolean().optional(),
	answer_proof: z
		.object({
			counted: z.literal(false),
			surface: z.literal("remote"),
			reason: z.string(),
		})
		.optional(),
});
type Result =
	| "accepted"
	| "recorded"
	| "delivered"
	| "pending_delivery"
	| "refused"
	| "unconfirmed";
type State = CloudCards & {
	stale: boolean;
	busy: boolean;
	result: Result | null;
};
const initial: State = {
	...emptyCards,
	stale: false,
	busy: false,
	result: null,
};
export type CloudRequests = State & {
	refresh: () => void;
	send: (card: CloudCard, decision: CloudDecision) => Promise<void>;
	clearResult: () => void;
};

function recorded(raw: unknown, id: string, body: CloudAnswer): Result {
	const parsed = receipt.safeParse(raw);
	if (!parsed.success) return "unconfirmed";
	const r = parsed.data;
	if (
		r.id !== id ||
		r.attempt_id !== body.attempt_id ||
		r.action !== body.action
	)
		return "unconfirmed";
	if (r.status === "accepted") return "accepted";
	const expected = {
		deny: "denied",
		ask_respond: "answered",
		ask_answer: "answered",
		ask_revise: "answered",
		ask_decline: "declined",
		ask_dismiss: "dismissed",
	}[body.action];
	if (r.state !== expected) return "unconfirmed";
	if (
		body.action === "ask_respond" ||
		body.action === "ask_revise" ||
		body.action === "ask_decline"
	) {
		if (!r.answer_proof || r.delivered === undefined) return "unconfirmed";
		return r.delivered ? "delivered" : "pending_delivery";
	}
	return "recorded";
}

function validInput(card: CloudCard, d: CloudDecision) {
	if (!card.actions.includes(d.action)) return false;
	if (d.action === "ask_answer")
		return (
			d.input.question_index === card.gate?.question_index &&
			!!d.input.value.trim()
		);
	if (!card.ask) return d.action === "deny";
	if (
		card.state === "open" &&
		card.ask.expires_at != null &&
		card.ask.expires_at <= Date.now()
	)
		return false;
	if (d.action === "ask_dismiss")
		return card.state === "timed_out"
			? d.input.reason === undefined
			: !!d.input.reason;
	if (d.action === "ask_decline") return true;
	if (d.action !== "ask_respond" && d.action !== "ask_revise") return false;
	const { answers } = d.input;
	return (
		Object.keys(answers).length === card.ask.questions.length &&
		card.ask.questions.every(
			(q) =>
				Object.prototype.hasOwnProperty.call(answers, q.id) &&
				(q.multi || answers[q.id].length <= 1) &&
				answers[q.id].every((s) => s.trim().length > 0),
		)
	);
}

/** One ephemeral owner/session subscription. A fresh set can supersede any read;
 * no cursor, decision, draft or binding lives in the transcript or query cache. */
export function cloudRequestChannel(
	sessionId: string,
	owned: () => boolean,
	logout: () => void,
) {
	const store = createStore<State>(() => initial);
	let ticket = 0;
	let connection = 0;
	let live = false;
	let current: RequestSet | null = null;
	const invalidate = () => {
		ticket++;
		const state = store.getState();
		store.setState({
			stale: !!state.cards.length || state.partial,
			cards: state.cards.map((card) => ({ ...card, actions: [] })),
		});
	};
	const publish = (next: RequestSet) => {
		if (
			next.session_id !== sessionId ||
			!next.capabilities.includes("read") ||
			new Set(next.items.map((row) => row.id)).size !== next.items.length ||
			(next.complete &&
				(next.next_cursor ||
					(next.total != null && next.items.length !== next.total)))
		)
			return false;
		if (!next.complete) {
			// Never discard an omitted sibling on a truncated read. No partial card is actionable.
			const seen = new Set(next.items.map((r) => r.id));
			const view = projectRequests(next);
			view.cards.push(
				...store
					.getState()
					.cards.filter((c) => !seen.has(c.id))
					.map((c) => ({ ...c, actions: [] })),
			);
			store.setState({ ...view, stale: true });
			return false;
		}
		current = next;
		store.setState({ ...projectRequests(next), stale: false });
		return true;
	};
	const refresh = async (first?: RequestSet) => {
		if (!live || !owned()) return;
		invalidate();
		const read = ticket;
		const valid = () => read === ticket && owned() && live;
		const cursors = new Set<string>();
		let page = first;
		try {
			while (valid()) {
				if (page && !page.next_cursor) {
					publish(page);
					return;
				}
				const cursor = page?.next_cursor;
				if (cursor) {
					if (cursors.has(cursor) || !page?.items.length) return;
					cursors.add(cursor);
				}
				const response = await desktopRequest({
					op: "cloud_sessions.requests",
					sessionId,
					...(cursor ? { cursor } : {}),
				});
				if (!valid()) return;
				if (response.status === 401) {
					logout();
					return;
				}
				if (response.status !== 200) return;
				const parsed = requestSet.safeParse(response.body);
				if (!parsed.success) return;
				const next: RequestSet = parsed.data;
				if (
					next.session_id !== sessionId ||
					!next.capabilities.includes("read")
				)
					return;
				if (page) {
					if (
						next.generation !== page.generation ||
						next.set_revision !== page.set_revision ||
						next.trust_revision !== page.trust_revision ||
						next.availability !== page.availability ||
						next.total !== page.total ||
						(next.complete && next.next_cursor)
					)
						return;
					next.items = [...page.items, ...next.items];
					next.capabilities = next.capabilities.filter((c) =>
						page?.capabilities.includes(c),
					);
				}
				page = next;
				if (page.complete) {
					publish(page);
					return;
				}
				publish(page);
			}
		} catch {
			/* Keep the previous, now read-only view. Never expose transport prose. */
		}
	};
	const frame = (
		raw: unknown,
		projection: Record<string, unknown> | null,
		gap: boolean,
	) => {
		if (!owned() || !live) return;
		if (gap) {
			void refresh();
			return;
		}
		if (raw !== undefined) {
			const parsed = requestSet.safeParse(raw);
			if (!parsed.success || parsed.data.session_id !== sessionId) {
				void refresh();
				return;
			}
			const set = parsed.data;
			if (!set.complete) {
				void refresh(set);
				return;
			}
			ticket++;
			if (!publish(set)) invalidate();
		} else if (projection && !current) {
			const legacy = legacyRequests(projection, store.getState());
			store.setState({ ...legacy, stale: false });
		}
	};
	const send = async (card: CloudCard, decision: CloudDecision) => {
		const state = store.getState();
		// Compare the displayed object, not a local ask ID. The same ID can recur in
		// a different origin, generation or login after a reconnect.
		if (
			!owned() ||
			!live ||
			state.busy ||
			state.stale ||
			!state.cards.includes(card) ||
			!card.binding ||
			!current ||
			!validInput(card, decision)
		)
			return;
		const scope = current;
		const body: CloudAnswer = {
			...decision,
			attempt_id: crypto.randomUUID(),
			revision: card.revision,
			binding: card.binding,
		};
		const same = connection;
		const valid = () => same === connection && owned() && live;
		store.setState({ busy: true, result: null });
		let result: Result = "unconfirmed";
		try {
			const response = await desktopRequest({
				op: "cloud_sessions.request_answer",
				sessionId,
				id: card.id,
				body,
			});
			if (!valid()) return;
			if (response.status === 401) {
				logout();
				return;
			}
			if (response.status === 200 || response.status === 202) {
				result = recorded(response.body, card.id, body);
				if (response.status === 202 && result !== "accepted")
					result = "unconfirmed";
			} else if ([400, 403, 404, 409, 413, 422, 429].includes(response.status))
				result = "refused";
		} catch {
			/* An interrupted write may already have committed. */
		}
		if (!valid()) return;
		invalidate();
		store.setState({ result });
		if (result === "accepted" || result === "unconfirmed") {
			try {
				const response = await desktopRequest({
					op: "cloud_sessions.request_detail",
					sessionId,
					id: card.id,
					attemptId: body.attempt_id,
				});
				if (!valid()) return;
				if (response.status === 401) {
					logout();
					return;
				}
				const detail = requestDetail.safeParse(response.body);
				if (
					response.status === 200 &&
					detail.success &&
					detail.data.session_id === sessionId &&
					detail.data.generation === scope.generation &&
					detail.data.item.id === card.id
				)
					result = recorded(detail.data.receipt, card.id, body);
			} catch {
				/* Refresh below is a read, never a replay. */
			}
		}
		if (!valid()) return;
		store.setState({
			result: result === "accepted" ? "unconfirmed" : result,
			busy: false,
		});
		await refresh();
	};
	const disconnect = () => {
		live = false;
		connection++;
		invalidate();
		if (store.getState().busy)
			store.setState({ result: "unconfirmed", busy: false });
	};
	return {
		store,
		frame,
		send,
		refresh,
		clearResult: () => store.setState({ result: null }),
		disconnect,
		open: () => {
			disconnect();
			live = true;
			void refresh();
		},
		dispose: () => {
			disconnect();
			current = null;
			store.setState(initial, true);
		},
	};
}
