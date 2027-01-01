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
	projectRequest,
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
type Attempt = Pick<CloudAnswer, "action" | "attempt_id" | "revision"> & {
	observation: number;
	id: string;
	generation: number;
};
type State = CloudCards & {
	localApi: "unknown" | "supported" | "unsupported";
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
	localApi: "unknown",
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

const noResult = { result: null, resultId: null, denied: false };
const version = ({ id, revision }: Pick<CloudCard, "id" | "revision">) =>
	JSON.stringify([id, revision]);
const gateIdentity = (gate: NonNullable<CloudCard["gate"]>) =>
	JSON.stringify([gate.kind, gate.request_id, gate.question_index]);
function contradicts(card: CloudCard, revision: string, result: Result | null) {
	return (
		card.revision !== revision ||
		(result === "pending_delivery" && card.ask?.delivered === true) ||
		(result === "delivered" && card.ask?.delivered === false)
	);
}

// Aggregate counts may include invisible siblings. Adjust only the target's
// contribution, keeping the blocking gate and visible siblings in sync.
function replaceRequest(view: CloudCards, card: CloudCard, next?: CloudCard) {
	const cards = next
		? view.cards.map((c) => (c === card ? next : c))
		: view.cards.filter((c) => c !== card);
	const count = (state: string, total: number) =>
		Math.max(
			cards.filter((c) => c.state === state).length,
			total - Number(card.state === state) + Number(next?.state === state),
		);
	return {
		cards,
		blocking: cards.find((c) => c.state === "pending" && c.gate)?.gate ?? null,
		pending: count("pending", view.pending),
		open: count("open", view.open),
	};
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
	// The stream can be relayed verbatim by a desktop daemon with no request
	// routes. A list read proves the local hop, never the card's authority.
	// Keep its lifetime separate from the display ticket: an SSE frame can
	// supersede a GET's rows while the local route is still being negotiated.
	let probe = 0;
	// The core can reject a list overtaken by SSE with request_stale.
	// Join the two arrivals in either order, with one automatic fresh GET
	// per connection. Further failures require an explicit Check again.
	let discovery: "deferred" | "pending" | "retry" | "manual" | null = null;
	let localApi: State["localApi"] = "unknown";
	const offers = new Map<string, CloudCard["actions"]>();
	// A read-only or older local API can expose a strict subset of the
	// stream's actions. A live row may narrow this set, never broaden it.
	let capabilities: readonly string[] = [];
	const supported = (action: CloudDecision["action"]) =>
		capabilities.includes(action);
	const rememberApi = (page?: RequestSet) => {
		discovery = null;
		localApi = page ? "supported" : "unsupported";
		capabilities = page?.availability === "live" ? page.capabilities : [];
	};
	let legacy = emptyCards;
	// A Stop invalidates the reviewed turn even when the runner stays up.
	// Do not revive an old binding from a lagging owner read after the POST.
	const interrupted = new Set<string>();
	const spent = new Set<string>();
	// Companion frames lack the public revision. Match their exact gate and
	// question only; an unknown count or a sibling is still evidence of a wait.
	const retiredGates = new Set<string>();
	const withoutRetiredGates = (view: CloudCards) => {
		for (const card of view.cards) {
			if (card.gate && retiredGates.has(gateIdentity(card.gate)))
				Object.assign(view, replaceRequest(view, card));
		}
		return view;
	};
	let attempt: Attempt | null = null;
	let settledRevision: string | null = null;
	const clearResult = () => {
		attempt = null;
		settledRevision = null;
		store.setState(noResult);
	};
	const invalidate = () => {
		ticket++;
		offers.clear();
		const state = store.getState();
		store.setState({
			stale: !!state.cards.length || state.partial || !!state.resultId,
			cards: state.cards.map((card) => ({ ...card, actions: [] })),
		});
	};
	const settleApi = (page?: RequestSet) => {
		rememberApi(page);
		const state = store.getState();
		store.setState({
			localApi,
			cards: state.cards.map((card) => ({
				...card,
				actions: state.stale
					? []
					: (offers.get(card.id) ?? []).filter(supported),
			})),
		});
		offers.clear();
	};
	const publish = (next: RequestSet, fromList = false) => {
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
			retiredGates.clear();
			spent.clear();
			interrupted.clear();
			legacy = emptyCards;
			clearResult();
		}
		// Treat an echo of a consumed version like any other conflicting
		// revision. It cannot withdraw siblings or grant *any* live controls.
		// Nothing from this frame can overrule a newer owner observation.
		if (next.items.some((row) => spent.has(version(row)))) {
			invalidate();
			return false;
		}
		// A partial read cannot withdraw known siblings, but it can never
		// carry a sibling, a receipt or authority across a generation boundary.
		const view = projectRequests(
			next,
			sameGeneration && authoritative ? previous : emptyCards,
		);
		if (fromList && next.complete) rememberApi(next);
		offers.clear();
		for (const card of view.cards) {
			if (card.binding && interrupted.has(card.binding)) card.actions = [];
			if (localApi === "unknown" && card.actions.length)
				offers.set(card.id, card.actions);
			card.actions = card.actions.filter(supported);
		}
		const observed = new Set(next.items.map((row) => row.id));
		authoritative = true;
		// A page prefix can retain pre-write siblings. Only a row actually
		// observed in this read can supersede a correlated receipt or detail.
		if (attempt && (next.complete || observed.has(attempt.id)))
			attempt.observation++;
		if (
			settledRevision &&
			previous.resultId &&
			observed.has(previous.resultId)
		) {
			const card = view.cards.find((c) => c.id === previous.resultId);
			if (card && contradicts(card, settledRevision, previous.result)) {
				if (card.revision !== settledRevision)
					spent.add(version({ id: card.id, revision: settledRevision }));
				clearResult();
			}
		}
		store.setState({
			...view,
			localApi,
			generation,
			stale: !next.complete || (discovery === "manual" && offers.size > 0),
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
				const companion = legacyRequests(projection);
				const evidence =
					page.generation === generation
						? withoutRetiredGates(companion)
						: companion;
				if (evidence.pending > 0 && !page.next_cursor)
					page = { ...page, pending_count: evidence.pending };
			}
			if (!publish(page) || !page.next_cursor) return;
		}
		const route = ++probe;
		const discovering = localApi === "unknown";
		const mayRetry = discovery === null || discovery === "deferred";
		if (discovering) discovery = "pending";
		let transient = false;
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
				if (!owned() || !live || route !== probe) return;
				if (response.status === 401) {
					logout();
					return;
				}
				if (
					[404, 405, 501].includes(response.status) ||
					(response.status === 422 &&
						(response.body as { error?: { code?: string } } | null)?.error
							?.code === "request_unsupported")
				) {
					// A missing local route says nothing about whether the displayed
					// requests are still pending. Keep newer stream rows visible.
					settleApi();
					if (valid() && !cursor) {
						authoritative = false;
						if (legacy !== emptyCards)
							store.setState({ ...legacy, stale: false });
					}
					return;
				}
				if (response.status !== 200) {
					transient = response.status === 409 || response.status >= 500;
					return;
				}
				// A success status alone is not evidence of a compatible owner API.
				const parsed = requestSet.safeParse(response.body);
				if (!parsed.success) return;
				const next: RequestSet = parsed.data;
				if (
					next.session_id !== sessionId ||
					!next.capabilities.includes("read")
				)
					return;
				if (!valid()) {
					// Late list data must not replace a newer stream projection. The
					// only actions released are from that current, complete projection.
					if (
						!cursor &&
						localApi === "unknown" &&
						next.complete &&
						!next.next_cursor &&
						next.generation === generation &&
						(next.total === null || next.total === next.items.length) &&
						new Set(next.items.map((row) => row.id)).size === next.items.length
					)
						settleApi(next);
					return;
				}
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
				if (!publish(page, true) || page.complete) return;
			}
		} catch {
			transient = true;
		} finally {
			// A fresh frame supersedes rows (ticket), not route discovery (probe).
			if (
				discovering &&
				route === probe &&
				owned() &&
				live &&
				localApi === "unknown"
			) {
				discovery = mayRetry && transient ? "retry" : "manual";
				if (offers.size) {
					if (discovery === "retry") void readSet();
					else store.setState({ stale: true });
				}
			}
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
			legacy = withoutRetiredGates(legacyRequests(projection, legacy));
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
				// A prefix remains visible without assuming this daemon can page it.
				void readSet(set, projection);
				return;
			}
			ticket++;
			if (!publish(set)) invalidate();
			else if (
				(discovery === "deferred" || discovery === "retry") &&
				offers.size
			)
				void readSet();
		}
	};
	// Receipts describe a gesture, not necessarily the latest version of its
	// target. Only replace the reviewed version; a newer stream observation
	// or the current item alongside a historical receipt takes precedence.
	const report = (
		a: Attempt,
		result: Result,
		raw?: unknown,
		detail?: CloudCard,
	) => {
		const unsettled = result === "unconfirmed" || result === "accepted";
		if (!unsettled) attempt = null;
		const proof =
			!unsettled && result !== "refused"
				? receipt.safeParse(raw).data
				: undefined;
		settledRevision = proof?.revision ?? null;
		const outcome = {
			result,
			resultId: a.id,
			denied: a.action === "deny" && result === "recorded",
		};
		if (!proof) {
			store.setState(outcome);
			return;
		}
		// Closing a notice must not make a spent control actionable again.
		// Revisions are opaque: compare for equality, never order their text.
		spent.add(version(a));
		const state = store.getState();
		const card = state.cards.find((c) => c.id === a.id);
		if (!card) {
			// A full replacement or zero count already withdrew the target.
			store.setState(outcome);
			return;
		}
		// A detail reply may itself still describe the receipt version when
		// the stream already moved on. Never go back to either known old version.
		const streamed = card.revision !== a.revision ? card : undefined;
		const current =
			detail &&
			!spent.has(version(detail)) &&
			(!streamed || detail.revision !== proof.revision)
				? detail
				: streamed;
		const superseded = current && contradicts(current, proof.revision, result);
		if (current && superseded) {
			settledRevision = null;
			if (current.revision !== proof.revision) spent.add(version(proof));
		}
		if (!superseded && card.gate) {
			retiredGates.add(gateIdentity(card.gate));
			withoutRetiredGates(legacy);
		}
		let replacement: CloudCard | undefined;
		if (current && (superseded || current.ask?.delivered !== undefined)) {
			// Never upgrade an observation into a grant, even on exact-detail recovery.
			replacement = { ...current, binding: undefined, actions: [] };
		} else if (
			card.ask &&
			(result === "delivered" || result === "pending_delivery")
		) {
			// An exact queued answer can project its outcome, never the previous
			// answer, submitted text or authorization to change it.
			replacement = {
				...card,
				revision: proof.revision,
				state: proof.state,
				binding: undefined,
				actions: [],
				ask: {
					...card.ask,
					status: proof.state,
					answers: undefined,
					delivered: result === "delivered",
				},
			};
		}
		// Denials, blocking answers and dismissals retire the row. Recompute
		// attention in the same notification; retain unrelated/unknown waits.
		store.setState({
			...replaceRequest(state, card, replacement),
			...(superseded ? noResult : outcome),
		});
	};
	const reconcile = async (a: Attempt) => {
		const same = connection;
		const observed = a.observation;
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
					report(
						a,
						result,
						detail.receipt,
						observed === a.observation
							? projectRequest(detail.item)
							: undefined,
					);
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
		if (!live || !owned() || store.getState().busy || discovery === "pending")
			return;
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
			localApi !== "supported" ||
			!supported(decision.action) ||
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
			revision: card.revision,
			observation: 0,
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
			if ([404, 405, 501].includes(response.status)) settleApi();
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
		probe++;
		discovery = null;
		localApi = "unknown";
		capabilities = [];
		invalidate();
		if (attempt) report(attempt, "unconfirmed");
		store.setState({ connected: false, busy: false, localApi });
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
			else discovery = "deferred";
		},
		dispose: () => {
			disconnect();
			attempt = null;
			settledRevision = null;
			legacy = emptyCards;
			generation = 0;
			retiredGates.clear();
			spent.clear();
			interrupted.clear();
			authoritative = false;
			store.setState(initial, true);
		},
	};
}
