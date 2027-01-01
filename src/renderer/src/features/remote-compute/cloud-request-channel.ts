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
// The only write data allowed to survive a broken stream. In particular,
// never retain the answer, binding, proof, or a digest of the input.
type Attempt = Pick<CloudAnswer, "action" | "attempt_id"> & {
	id: string;
	generation: number;
};
type State = CloudCards & {
	connected: boolean;
	generation: number;
	resultId: string | null;
	denied: boolean;
	stale: boolean;
	busy: boolean;
	result: Result | null;
};
const initial: State = {
	...emptyCards,
	connected: false,
	generation: 0,
	resultId: null,
	denied: false,
	stale: false,
	busy: false,
	result: null,
};
export type CloudRequests = State & {
	workspaceRunning: boolean;
	refresh: () => void;
	send: (card: CloudCard, decision: CloudDecision) => Promise<void>;
	clearResult: () => void;
};

function recorded(raw: unknown, body: Attempt): Result {
	const parsed = receipt.safeParse(raw);
	if (!parsed.success) return "unconfirmed";
	const r = parsed.data;
	if (
		r.id !== body.id ||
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
	eligible: () => boolean = () => true,
) {
	const store = createStore<State>(() => initial);
	let ticket = 0;
	let connection = 0;
	let live = false;
	let generation = 0;
	let authoritative = false;
	let legacy = emptyCards;
	// A Stop invalidates the reviewed turn even when the runner stays up.
	// Do not revive an old binding from a lagging owner read after the POST.
	const interrupted = new Set<string>();
	let attempt: Attempt | null = null;
	let settledRevision: string | null = null;
	const clearResult = () => {
		attempt = null;
		settledRevision = null;
		store.setState({ result: null, resultId: null, denied: false });
	};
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
			next.generation < generation ||
			!next.capabilities.includes("read") ||
			new Set(next.items.map((row) => row.id)).size !== next.items.length ||
			(next.complete &&
				(next.next_cursor ||
					(next.total != null && next.items.length !== next.total)))
		)
			return false;
		const previous = store.getState();
		const sameGeneration = next.generation === generation;
		if (!sameGeneration) {
			generation = next.generation;
			interrupted.clear();
			legacy = emptyCards;
			clearResult();
		}
		// A partial read cannot withdraw known siblings, but it can never
		// carry a sibling, a receipt or authority across a generation boundary.
		const view = projectRequests(
			next,
			sameGeneration && authoritative ? previous : emptyCards,
		);
		for (const card of view.cards) {
			if (card.binding && interrupted.has(card.binding)) card.actions = [];
		}
		authoritative = true;
		// A partial view also contains retained siblings. Only an observation
		// in this read can supersede a receipt, never a retained pre-write row.
		if (
			settledRevision &&
			previous.resultId &&
			next.items.some((row) => row.id === previous.resultId)
		) {
			const card = view.cards.find((c) => c.id === previous.resultId);
			if (
				card &&
				(card.revision !== settledRevision ||
					(previous.result === "pending_delivery" &&
						card.ask?.delivered === true) ||
					(previous.result === "delivered" && card.ask?.delivered === false))
			)
				clearResult();
		}
		store.setState({
			...view,
			generation,
			stale: !next.complete,
			...(!sameGeneration ? { busy: false } : {}),
		});
		return true;
	};
	const readSet = async (
		first?: RequestSet,
		projection?: Record<string, unknown> | null,
	) => {
		if (!live || !owned()) return;
		invalidate();
		const read = ticket;
		const valid = () => read === ticket && owned() && live;
		const cursors = new Set<string>();
		let page = first;
		// Publish the known SSE prefix *before* requesting its continuation.
		if (page) {
			// A first incomplete public index can arrive before any successful
			// list read. Its companion projection can attest to waiting, never
			// supply a binding or override an explicit owner count (including 0).
			if (
				projection &&
				(!projection.session_id || projection.session_id === sessionId) &&
				page.pending_count === null &&
				!page.items.some((row) => row.state === "pending")
			) {
				const evidence = legacyRequests(projection);
				if (evidence.pending > 0 && !page.next_cursor)
					page = { ...page, pending_count: evidence.pending };
			}
			if (!publish(page)) return;
		}
		try {
			while (valid()) {
				if (page && !page.next_cursor) return;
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
				if (response.status === 404 && !cursor) {
					// The connection can now be on an older BFF. Do not resurrect
					// the prior connection's controls or throw away fresh legacy data.
					authoritative = false;
					if (legacy !== emptyCards)
						store.setState({ ...legacy, stale: false });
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
						next.pending_count !== page.pending_count ||
						next.asks_open !== page.asks_open ||
						(next.complete && next.next_cursor)
					)
						return;
					next.items = [...page.items, ...next.items];
					next.capabilities = next.capabilities.filter((c) =>
						page?.capabilities.includes(c),
					);
				}
				page = next;
				if (!publish(page) || page.complete) return;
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
		if (
			projection &&
			raw === undefined &&
			(!projection.session_id || projection.session_id === sessionId)
		) {
			legacy = legacyRequests(projection, legacy);
			if (!authoritative) store.setState({ ...legacy, stale: false });
		}
		if (gap) {
			void readSet();
			return;
		}
		if (raw !== undefined) {
			const parsed = requestSet.safeParse(raw);
			if (!parsed.success || parsed.data.session_id !== sessionId) {
				void readSet();
				return;
			}
			const set = parsed.data;
			if (!set.complete) {
				void readSet(set, projection);
				return;
			}
			ticket++;
			if (!publish(set)) invalidate();
		}
	};
	// An outcome belongs to a precise gesture, never to whichever card is
	// now visible. A later authoritative read may have advanced its revision.
	const report = (a: Attempt, result: Result, raw?: unknown) => {
		const unsettled = result === "unconfirmed" || result === "accepted";
		if (!unsettled) attempt = null;
		settledRevision =
			!unsettled && result !== "refused"
				? (receipt.safeParse(raw).data?.revision ?? null)
				: null;
		// A validated reply is newer than the retained ask even when the next
		// list read fails. Project only its public outcome, never the submitted
		// text, the previous answer or a new grant to revise it.
		const revision = settledRevision;
		const state = store.getState();
		const card = state.cards.find((c) => c.id === a.id);
		const status = a.action === "ask_decline" ? "declined" : "answered";
		const settledAsk =
			revision &&
			card?.ask &&
			(result === "delivered" || result === "pending_delivery")
				? {
						...card,
						revision,
						state: status,
						binding: undefined,
						actions: [],
						ask: {
							...card.ask,
							status,
							answers: undefined,
							delivered: result === "delivered",
						},
					}
				: null;
		store.setState({
			result,
			resultId: a.id,
			denied: a.action === "deny" && result === "recorded",
			...(settledAsk
				? {
						cards: state.cards.map((c) => (c === card ? settledAsk : c)),
						open:
							card?.state === "open" ? Math.max(0, state.open - 1) : state.open,
					}
				: {}),
		});
	};
	const reconcile = async (a: Attempt) => {
		const same = connection;
		const valid = () =>
			same === connection &&
			owned() &&
			live &&
			attempt === a &&
			generation === a.generation;
		if (!valid()) return;
		store.setState({ busy: true });
		try {
			const response = await desktopRequest({
				op: "cloud_sessions.request_detail",
				sessionId,
				id: a.id,
				attemptId: a.attempt_id,
			});
			if (!valid()) return;
			if (response.status === 401) {
				logout();
				return;
			}
			const detail = requestDetail.safeParse(response.body).data;
			if (
				response.status === 200 &&
				detail &&
				detail.session_id === sessionId &&
				detail.generation === a.generation &&
				detail.item.id === a.id
			) {
				const result = recorded(detail.receipt, a);
				if (result !== "accepted" && result !== "unconfirmed") {
					report(a, result, detail.receipt);
					store.setState({ busy: false });
					return;
				}
			}
		} catch {
			// A missing receipt is not proof of failure, or permission to replay.
		}
		if (valid()) {
			report(a, "unconfirmed");
			store.setState({ busy: false });
		}
	};
	const refresh = async () => {
		if (!live || !owned() || store.getState().busy) return;
		invalidate();
		if (attempt) await reconcile(attempt);
		await readSet();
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
			!authoritative ||
			!eligible() ||
			!validInput(card, decision)
		)
			return;
		clearResult();
		const body: CloudAnswer = {
			...decision,
			attempt_id: crypto.randomUUID(),
			revision: card.revision,
			binding: card.binding,
		};
		const same = connection;
		const a: Attempt = {
			id: card.id,
			generation,
			action: body.action,
			attempt_id: body.attempt_id,
		};
		attempt = a;
		const valid = () =>
			same === connection &&
			owned() &&
			live &&
			attempt === a &&
			generation === a.generation;
		store.setState({ busy: true });
		let result: Result = "unconfirmed";
		let reply: unknown;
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
				reply = response.body;
				result = recorded(reply, a);
				if ((response.status === 202) !== (result === "accepted"))
					result = "unconfirmed";
			} else if ([400, 403, 404, 409, 413, 422, 429].includes(response.status))
				result = "refused";
		} catch {
			/* An interrupted write may already have committed. */
		}
		if (!valid()) return;
		invalidate();
		report(a, result, reply);
		if (result === "accepted" || result === "unconfirmed") await reconcile(a);
		else store.setState({ busy: false });
		if (same === connection && generation === a.generation) await readSet();
	};
	const disconnect = () => {
		live = false;
		connection++;
		invalidate();
		if (attempt) report(attempt, "unconfirmed");
		store.setState({ connected: false, busy: false });
	};
	return {
		store,
		frame,
		send,
		refresh,
		clearResult: () => {
			if (!store.getState().busy) clearResult();
		},
		disconnect,
		interrupt: () => {
			for (const card of store.getState().cards) {
				if (card.binding && card.state === "pending")
					interrupted.add(card.binding);
			}
			disconnect();
		},
		open: (read = true) => {
			disconnect();
			live = true;
			legacy = emptyCards;
			store.setState({ connected: true });
			if (read) void refresh();
		},
		dispose: () => {
			disconnect();
			attempt = null;
			settledRevision = null;
			legacy = emptyCards;
			generation = 0;
			interrupted.clear();
			authoritative = false;
			store.setState(initial, true);
		},
	};
}
