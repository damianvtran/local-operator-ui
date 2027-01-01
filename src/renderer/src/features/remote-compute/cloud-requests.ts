/** Project owner reads into the existing cards, never into a local action route. */
import { t } from "@shared/i18n";
import { z } from "zod";
import type { CloudAnswer } from "../../../../shared/desktop-contract";
import type { PendingDesktopGate } from "../../../../shared/desktop-session-contract";
import { askStatusWord, presentAsk } from "../chat/ask-queue";

// Match the BFF's ordinary gate family; specialized, personal and profile
// decisions have separate handlers, even when the action list says deny.
const ordinaryGateId = /^[0-9a-f]{16}$/;
const token = z.string().min(1);
const count = z.number().int().nonnegative().safe();
const option = z.object({ label: token, description: z.string().optional() });
const choices = {
	options: option.array().default([]),
	recommended: count.nullish(),
	recommended_all: count.array().nullish(),
	secret: z.boolean().default(false),
	persist: z.boolean().optional(),
};
const gate = z.object({
	request_id: token,
	kind: z.enum(["approval", "ask"]),
	title: z.string(),
	detail: z.string(),
	...choices,
	question_index: count.default(0),
	question_total: count.positive().default(1),
	approval_mode: z.enum(["ask", "auto", ""]).optional(),
	approval_provenance: z.enum(["global", "session", "pin", ""]).optional(),
	approval_global_mode: z.enum(["ask", "auto", ""]).optional(),
	approval_suspended: z.literal("bridge").optional(),
	bridge_latched: z.boolean().optional(),
	person_only: z.boolean().optional(),
	taint_raised: z.boolean().optional(),
	plain_text_detail: z.boolean().optional(),
	detail_review_required: z.boolean().optional(),
	bridge_notice: z.string().optional(),
	profile_proposal_ids: token.array().optional(),
	session_name: z.string().nullish(),
});
// No command, browser handoff, local profile review, answered_by or attachment
// payload from the network is passed to a local application control.
const ask = z.object({
	ask_id: token,
	status: token,
	urgent: z.boolean().optional(),
	created_at: count.optional(),
	expires_at: count.optional(),
	timeout_s: z.number().nonnegative().optional(),
	delivered: z.boolean().optional(),
	answered_at: count.nullish(),
	dismissed_at: count.nullish(),
	dismissed_reason: z.string().nullish(),
	questions: z
		.array(
			z.object({
				id: token,
				question: token,
				...choices,
				multi: z.boolean().optional(),
			}),
		)
		.min(1),
	answers: z.record(z.array(z.string())).nullish(),
});
const offer = z.object({ action: token, proof: token }).strict();
const item = z.object({
	id: token.max(256).regex(/^[A-Za-z0-9_-]+$/),
	kind: token,
	origin: token,
	revision: token,
	binding: token.optional(),
	state: token,
	detail_complete: z.boolean(),
	actions: offer.array(),
	reason: token.optional(),
	gate: z.unknown(),
	ask: z.unknown(),
	typed: z.unknown(),
});
export const requestScope = z.object({
	schema: z.literal("requests_v1"),
	session_id: token,
	generation: count.positive(),
	set_revision: token,
	trust_revision: token.nullable(),
	availability: z.enum(["live", "legacy", "sleeping", "unavailable"]),
});
export const requestSet = requestScope.extend({
	capabilities: token.array(),
	complete: z.boolean(),
	total: count.nullable(),
	pending_count: count.nullable(),
	asks_open: count.nullable(),
	next_cursor: token.optional(),
	items: item.array(),
});
export const requestDetail = requestScope.extend({
	item,
	receipt: z.unknown().optional(),
});
export type RequestSet = z.infer<typeof requestSet>;
export type CloudDecision = CloudAnswer extends infer T
	? T extends CloudAnswer
		? Pick<T, "action" | "input">
		: never
	: never;
export type CloudCard = {
	id: string;
	revision: string;
	binding?: string;
	kind: string;
	state: string;
	actions: CloudDecision["action"][];
	gate?: z.infer<typeof gate>;
	ask?: z.infer<typeof ask>;
	operation?: string;
	reason?: string;
	incomplete?: boolean;
};
export type CloudCards = {
	cards: CloudCard[];
	blocking: PendingDesktopGate | null;
	pending: number;
	open: number;
	partial: boolean;
	availability: RequestSet["availability"];
};
export const emptyCards: CloudCards = {
	cards: [],
	blocking: null,
	pending: 0,
	open: 0,
	partial: false,
	availability: "unavailable",
};

// A detail lookup is a current observation but never a capability set.
// Only complete owner lists can furnish a binding and enable a control.
export function projectRequest(
	row: RequestSet["items"][number],
	set?: RequestSet,
): CloudCard {
	const { id, kind, state, revision, binding, reason } = row;
	const card: CloudCard = {
		id,
		kind,
		state,
		revision,
		binding: set ? binding : undefined,
		reason,
		actions: [],
		incomplete: !row.detail_complete,
	};
	if (
		[row.ask, row.gate, row.typed].filter((x) => x !== undefined).length !== 1
	)
		return card;
	const writable =
		set?.availability === "live" &&
		set.complete &&
		set.capabilities.includes("read") &&
		binding &&
		row.origin === "self" &&
		(!reason ||
			reason === "authority_unavailable" ||
			reason === "detail_incomplete");
	const allow = (action: CloudDecision["action"]) => {
		const offers = row.actions.filter((a) => a.action === action);
		if (
			writable &&
			set?.capabilities.includes(action) &&
			offers.length === 1 &&
			offers[0].proof === "none"
		)
			card.actions.push(action);
	};
	if (kind === "approval" || kind === "blocking_ask") {
		const parsed = gate.safeParse(row.gate);
		if (
			!parsed.success ||
			parsed.data.kind !== (kind === "approval" ? "approval" : "ask")
		)
			return card;
		const g = parsed.data;
		card.gate = g;
		const source = row.gate as Record<string, unknown>;
		if (
			state !== "pending" ||
			g.secret ||
			source.secret !== false ||
			g.request_id.startsWith("prv_") ||
			g.profile_proposal_ids?.length ||
			g.persist ||
			g.request_id.startsWith("a-") ||
			g.question_index >= g.question_total
		)
			return card;
		if (kind === "approval") {
			if (!g.person_only && ordinaryGateId.test(g.request_id)) allow("deny");
		} else if (
			row.detail_complete &&
			source.question_index !== undefined &&
			source.question_total !== undefined &&
			!g.person_only &&
			!g.bridge_latched &&
			!g.taint_raised
		)
			allow("ask_answer");
	} else if (kind === "ask") {
		const parsed = ask.safeParse(row.ask);
		if (!parsed.success || parsed.data.status !== state) return card;
		const a = parsed.data;
		card.ask = a;
		const source = row.ask as Record<string, unknown>;
		const questions = source.questions as Record<string, unknown>[];
		if (
			!row.detail_complete ||
			(state !== "timed_out" && a.delivered !== false) ||
			(Array.isArray(source.draft_question_ids) &&
				source.draft_question_ids.length > 0) ||
			source.browser_handoff ||
			source.profile_proposal_ids ||
			source.images ||
			source.attachments ||
			source.relay ||
			source.decision ||
			source.protected ||
			questions.some(
				(q) =>
					q.secret === true ||
					q.bridge ||
					q.question_id ||
					q.human_required ||
					q.site ||
					q.persist ||
					q.command ||
					q.decision ||
					q.protected,
			) ||
			new Set(a.questions.map((q) => q.id)).size !== a.questions.length
		)
			return card;
		if (state === "open") {
			allow("ask_respond");
			allow("ask_decline");
			allow("ask_dismiss");
		} else if (state === "answered" && a.delivered === false)
			allow("ask_revise");
		else if (state === "timed_out") allow("ask_dismiss");
	} else if (kind === "typed") {
		const typed = z.object({ operation: token }).safeParse(row.typed);
		if (typed.success) card.operation = typed.data.operation;
	}
	return card;
}

// A partial page is evidence of a wait, never permission to answer. A count
// of zero retires that family even on a sparse frame; null means unknown.
export function projectRequests(
	set: RequestSet,
	previous = emptyCards,
): CloudCards {
	const cards = set.items.map((row) => projectRequest(row, set));
	if (!set.complete) {
		const seen = new Set(cards.map((card) => card.id));
		for (const card of previous.cards) {
			if (
				seen.has(card.id) ||
				(set.pending_count === 0 && card.gate) ||
				(set.asks_open === 0 && card.state === "open")
			)
				continue;
			cards.push({ ...card, actions: [] });
		}
	}
	const gates = cards.filter((card) => card.state === "pending");
	const known = set.complete ? emptyCards : previous;
	return {
		cards,
		blocking: gates.find((card) => card.gate)?.gate ?? null,
		pending: set.pending_count ?? Math.max(known.pending, gates.length),
		open:
			set.asks_open ??
			Math.max(known.open, cards.filter((c) => c.state === "open").length),
		partial: !set.complete,
		availability: set.availability,
	};
}

/** Legacy projection fields are sufficient for attention, never authorization.
 * A sparse update is not a replacement for either independently published list. */
export function legacyRequests(
	p: Record<string, unknown>,
	previous: CloudCards = emptyCards,
): CloudCards {
	const byId = new Map<string, CloudCard>();
	const publishesAsks = Array.isArray(p.asks);
	const hasGates =
		Array.isArray(p.pending_gates) ||
		"pending" in p ||
		"pending_gate" in p ||
		p.pending_count === 0 ||
		p.pending_gates_total === 0;
	for (const card of previous.cards) {
		if (
			card.ask
				? publishesAsks || (p.asks_open === 0 && card.state === "open")
				: card.operation === "location"
					? "location_prompt" in p
					: hasGates
		)
			continue;
		byId.set(card.id, card);
	}
	const gates = [
		p.pending_gate ?? p.pending,
		...(Array.isArray(p.pending_gates) ? p.pending_gates : []),
	];
	for (const raw of gates) {
		const g = gate.safeParse(raw);
		if (!g.success) continue;
		const id = `gate:${g.data.request_id}`; // i18n: ignore internal legacy gate key, never rendered
		byId.set(id, {
			id,
			kind: g.data.kind === "ask" ? "blocking_ask" : "approval",
			gate: g.data,
			revision: "legacy",
			state: "pending",
			actions: [],
		});
	}
	for (const raw of Array.isArray(p.asks) ? p.asks : []) {
		const a = ask.safeParse(raw);
		if (!a.success) continue;
		const id = `ask:${a.data.ask_id}`; // i18n: ignore internal legacy ask key, never rendered
		byId.set(id, {
			id,
			kind: "ask",
			revision: "legacy",
			ask: a.data,
			state: a.data.status,
			actions: [],
		});
	}
	const prompt = z
		.object({ request_id: token.optional(), id: token.optional() })
		.safeParse(p.location_prompt);
	if (prompt.success) {
		const id = `location:${prompt.data.request_id ?? prompt.data.id ?? "location"}`; // i18n: ignore opaque internal key
		byId.set(id, {
			id,
			kind: "typed",
			operation: "location",
			reason: "requires_paired_device",
			state: "pending",
			revision: "legacy",
			actions: [],
		});
	}
	// Core's mirror_request_id is <ask_id>.<question_index>. An unrelated
	// queued ask (or even an empty array) says nothing about a live picker.
	const cards = [...byId.values()].filter(({ gate }) => {
		if (!gate) return true;
		if (p.pending_count === 0 || p.pending_gates_total === 0) return false;
		if (gate.kind !== "ask" || !gate.request_id.startsWith("a-")) return true;
		const suffix = `.${gate.question_index}`;
		return (
			!gate.request_id.endsWith(suffix) ||
			!byId.has(`ask:${gate.request_id.slice(0, -suffix.length)}`)
		);
	});
	const visibleGates = cards.filter((c) => c.gate);
	const visibleAsks = cards.filter((c) => c.state === "open").length;
	const pending =
		count.safeParse(p.pending_gates_total ?? p.pending_count).data ??
		(hasGates ? visibleGates.length : previous.pending);
	const open =
		count.safeParse(p.asks_open).data ??
		(publishesAsks ? visibleAsks : previous.open);
	const partial =
		pending > visibleGates.length ||
		open > visibleAsks ||
		p.pending_gates_truncated === true ||
		p.asks_truncated === true;
	return {
		cards,
		blocking: visibleGates[0]?.gate ?? null,
		pending,
		open,
		partial,
		availability: "legacy",
	};
}

// An empty page, an expired ask and a recorded answer are three different
// facts. Only the correlated write receipt may claim a recorded response.
export function cloudRequestHeading(
	card: CloudCard | undefined,
	partial: boolean,
): string {
	if (!card)
		return partial
			? t("ui.chat.cloud_session.requests.empty")
			: t("ui.providers.provider_labels.unavailable");
	if (
		card.state === "open" ||
		(card.state === "pending" && card.kind === "blocking_ask")
	)
		return t("ui.chat.ask_answer.eyebrow_waiting");
	if (card.operation === "location")
		return t("ui.chat.cloud_session.requests.location");
	if (card.state === "pending")
		return t("ui.chat.cloud_session.requests.waiting");
	if (card.state === "answered")
		return t("ui.chat.cloud_session.requests.answered");
	if (card.state === "declined")
		return t("ui.chat.cloud_session.requests.declined");
	if (card.ask) {
		const status = presentAsk(card.ask).status;
		if (status !== "unknown") return askStatusWord(status);
	}
	switch (card.state) {
		case "denied":
			return t("ui.mesh.mesh_approvals.denied");
		case "approved":
			return t("ui.mesh.mesh_approvals.approved");
		case "expired":
			return t("ui.mesh.mesh_approvals.expired");
		case "cancelled":
			return t("ui.chat.remote_compute.card.status.cancelled");
		default:
			return t("ui.providers.provider_labels.unavailable");
	}
}

export function requestReadings(view: CloudCards) {
	const gates = view.cards.flatMap((c) =>
		c.gate && c.state === "pending" ? [c.gate] : [],
	);
	return {
		pending_gate: view.blocking,
		pending_gates: gates,
		pending_gates_total: view.pending,
		pending_gates_truncated: view.partial,
		asks: view.cards.flatMap((c) => (c.ask ? [c.ask] : [])),
		asks_open: view.open,
	};
}
