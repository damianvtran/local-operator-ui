/**
 * Pure Radient Cloud transcript + canonical SSE (cross-lane v1 §3.2, §4.2) adapters.
 *
 * No React, no store, no network: unit-testable in Node against literal P3/P4 wire
 * bytes, and reused by `use-cloud-canonical-session.ts` for live rendering.
 *
 * History: P3/P4 emit normalized `{id, role, text, content, created_at}` messages
 * (or `entries` / `messages_tail`), whereas `applyHistoryPage` reduces only canonical
 * `DesktopHistoryEntry` rows (`{id, ts, type: "message", payload: {role, content:
 * [{type: "text", text}]}}`). Mapping into that exact shape makes `applyHistoryPage`
 * produce non-empty chat records and dedupe by stable server message `id`.
 */

import type { DesktopHistoryEntry } from "../../../../shared/desktop-session-contract";
import {
	cloudTimestampSeconds,
	unwrapCloudBody,
} from "../../shared/cloud-types";
import {
	EMPTY_TRANSCRIPT,
	type TranscriptState,
	applyHistoryPage,
} from "../chat/canonical/transcript-reducer";

export type CloudMessageRole = "user" | "assistant" | "system" | "tool";

export type CloudTranscriptMessage = {
	id: string;
	role: CloudMessageRole;
	text: string;
	createdAtSec: number;
	/** Runner rows are mutable until the model/tool completes. */
	streaming?: boolean;
	stopReason?: string;
	callsTools?: boolean;
	tool?: {
		id: string;
		name: string;
		state: string;
		duration?: number;
	};
};

export type CloudStreamAction =
	| "applied"
	| "ignored"
	| "gap-resync"
	| "refetch"
	| "reconnect";

export type CloudTranscriptState = {
	transcript: TranscriptState;
	messages: CloudTranscriptMessage[];
	/** A preflight parked for permission is not evidence that a tool ran. */
	parked?: ReadonlySet<string>;
	nextCursor: string | null;
	hasMore: boolean;
	epoch: string | null;
	lastVersion: number;
	hydrated: boolean;
	/** Latest session summary fields observed from stream/history frames. */
	sessionSummary: Record<string, unknown> | null;
	/** Runner-owned turn and usage facts, separate from the VM lifecycle. */
	projection: Record<string, unknown> | null;
	status: string | null;
	turnRunning: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Extract plain text from `text` or string/block-array `content`. */
export function cloudMessagePlainText(item: Record<string, unknown>): string {
	const text = item.text;
	if (typeof text === "string" && text.length > 0) return text;
	const content = item.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		let out = "";
		for (const block of content) {
			if (typeof block === "string") out += block;
			else {
				const b = asRecord(block);
				if (
					b &&
					typeof b.text === "string" &&
					(b.type === undefined || b.type === "text")
				) {
					out += b.text;
				}
			}
		}
		return out;
	}
	return "";
}

function normalizeRole(value: unknown): CloudMessageRole {
	if (
		value === "user" ||
		value === "assistant" ||
		value === "system" ||
		value === "tool"
	)
		return value;
	return "assistant";
}

/**
 * Normalize one cloud wire message (or canonical history entry, or a daemon
 * `{message: {...}}` / `{data: {...}}` wrapper) into a transcript message.
 * Returns `null` for non-message envelopes with no visible transcript text.
 */
export function normalizeCloudTranscriptMessage(
	raw: unknown,
	fallbackIndex = 0,
	nowSec = Date.now() / 1000,
): CloudTranscriptMessage | null {
	let item = asRecord(raw);
	if (!item) return null;
	// Canonical history entry `{type: "message", ts, payload: {role, content}}`.
	const nestedPayload = asRecord(item.payload);
	if (
		nestedPayload &&
		(nestedPayload.role !== undefined || nestedPayload.content !== undefined) &&
		item.text === undefined &&
		item.content === undefined &&
		item.role === undefined
	) {
		item = {
			...nestedPayload,
			id: item.id ?? nestedPayload.id,
			ts: item.ts ?? nestedPayload.ts,
		};
	} else {
		const wrappedMsg = asRecord(item.message);
		if (
			wrappedMsg &&
			(wrappedMsg.role !== undefined || wrappedMsg.content !== undefined)
		) {
			item = {
				...wrappedMsg,
				id: item.id ?? wrappedMsg.id,
				ts: item.ts ?? wrappedMsg.ts,
			};
		}
	}
	// Mobile SessionProjection.transcript uses kind, while mirrored history
	// uses role. A transient reasoning row is never an assistant message.
	if (item.kind === "reasoning") return null;
	const roleRaw = item.kind === "steer" ? "user" : (item.role ?? item.kind);
	const text = cloudMessagePlainText(item);
	// Skip pure status/error/tool envelopes without transcript prose (§4.1).
	if (!text.trim() && !Array.isArray(item.tool_calls)) {
		if (roleRaw !== "tool" || !nonEmptyString(item.tool_name)) return null;
	}
	const id =
		nonEmptyString(item.id) ??
		(nonEmptyString(item.message_id)
			? (item.message_id as string)
			: `cloud-m-${fallbackIndex}`);
	const createdAtSec =
		cloudTimestampSeconds(item.created_at ?? item.ts ?? item.createdAt) ??
		nowSec;
	return {
		id,
		role: normalizeRole(roleRaw),
		text,
		createdAtSec,
		...(item.final === false ? { streaming: true } : {}),
		...(typeof item.stop_reason === "string"
			? { stopReason: item.stop_reason }
			: {}),
		...(item.calls_tools === true ? { callsTools: true } : {}),
		...(roleRaw === "tool"
			? {
					tool: {
						id: nonEmptyString(item.tool_call_id) ?? id,
						name: nonEmptyString(item.tool_name) ?? "",
						state: nonEmptyString(item.tool_state) ?? "done",
						...(typeof item.elapsed_s === "number"
							? { duration: item.elapsed_s }
							: {}),
					},
				}
			: {}),
	};
}

/** Upsert messages by `id` preserving first-appearance slot and first timestamp. */
export function mergeCloudMessagesById(
	base: readonly CloudTranscriptMessage[],
	incoming: readonly CloudTranscriptMessage[],
): CloudTranscriptMessage[] {
	const byId = new Map<string, CloudTranscriptMessage>();
	for (const m of base) byId.set(m.id, m);
	for (const m of incoming) {
		const prev = byId.get(m.id);
		byId.set(m.id, prev ? { ...m, createdAtSec: prev.createdAtSec } : m);
	}
	return [...byId.values()];
}

function messagesToHistoryEntries(
	messages: readonly CloudTranscriptMessage[],
): DesktopHistoryEntry[] {
	return messages.map((m) => ({
		id: m.id,
		ts: m.createdAtSec,
		type: "message",
		payload: {
			// `durableRecordBody` paints `user`, `assistant`, `tool`; surface system
			// prose as an assistant record rather than dropping it silently.
			role: m.role === "system" ? "assistant" : m.role,
			content: [{ type: "text", text: m.text }],
			...(m.stopReason ? { stop_reason: m.stopReason } : {}),
			...(m.tool
				? {
						tool_call_id: m.tool.id,
						tool_name: m.tool.name,
						is_error: m.tool.state === "failed",
						provider_payload: {
							duration_s: m.tool.duration,
							...(m.tool.state === "interrupted"
								? { details: { __fault: "aborted" } }
								: {}),
						},
					}
				: {}),
		},
	}));
}

function rebuildTranscript(
	messages: readonly CloudTranscriptMessage[],
	hasMore: boolean,
	previous: TranscriptState,
): TranscriptState {
	const transcript = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			entries: messagesToHistoryEntries(messages),
			has_more: hasMore,
			cursor_missing: false,
		},
		{ replace: true, keepPaging: true },
	);
	// The canonical history reducer deliberately treats every journal entry
	// as complete. Restore live-only facts from the runner for the normal
	// streaming renderer and grouped tool trace.
	const records = transcript.records.slice();
	for (const m of messages) {
		const at = transcript.index.get(m.tool ? `tool:${m.tool.id}` : m.id);
		if (at === undefined) continue;
		const row = records[at];
		if (row.kind === "user") {
			// Cloud user entries carry text and a timestamp. Keep the matching
			// prompt's existing view identity across deltas and history refreshes
			// without another transcript pass or a permanent id registry.
			const prior = previous.records[previous.index.get(row.id) ?? -1];
			if (prior?.kind === "user" && prior.mountKey)
				records[at] =
					prior.text === row.text && prior.ts === row.ts
						? prior
						: { ...row, mountKey: prior.mountKey };
			continue;
		}
		if (row.kind === "assistant" && (m.streaming || m.callsTools)) {
			records[at] = {
				...row,
				streaming: !!m.streaming,
				complete: !m.streaming,
				callsTools: !!m.callsTools,
			};
		}
		const phase = m.tool?.state;
		if (
			row.kind === "tool" &&
			(phase === "running" || phase === "queued" || phase === "composing")
		) {
			records[at] = { ...row, phase };
		}
	}
	return { ...transcript, records };
}

// Older projections don't correlate a gate with a call. Remember just the
// outstanding starts at the wait boundary, not the whole turn. An empty
// pending list, interrupt, or sparse idle delta is NOT a command result.
const startingTool = (phase: string) =>
	["running", "composing", "queued"].includes(phase);
export function parkCloudPreflights(state: CloudTranscriptState) {
	let parked: Set<string> | undefined;
	for (const { tool } of state.messages) {
		if (!tool || !startingTool(tool.state) || state.parked?.has(tool.id))
			continue;
		parked ??= new Set(state.parked);
		parked.add(tool.id);
	}
	return parked ? { ...state, parked } : state;
}

export function cloudVisibleTranscript(
	state: CloudTranscriptState,
	blocked: boolean,
) {
	if (!blocked && !state.parked?.size) return state.transcript;
	const messages = state.messages.filter(({ tool }) => {
		if (!tool) return true;
		const parked = state.parked?.has(tool.id);
		if (startingTool(tool.state)) return !blocked && !parked;
		return !parked || tool.state !== "interrupted";
	});
	return messages.length === state.messages.length
		? state.transcript
		: rebuildTranscript(messages, state.hasMore, state.transcript);
}

function extractHistoryRawList(body: Record<string, unknown>): unknown[] {
	// §4.2 binding read order for P7 desktop:
	const primary = body.messages ?? body.entries ?? body.messages_tail;
	if (Array.isArray(primary)) return primary;
	if (Array.isArray(body.events)) {
		const out: unknown[] = [];
		for (const ev of body.events) {
			const e = asRecord(ev);
			if (!e) continue;
			const data = asRecord(e.data);
			if (data && Array.isArray(data.messages_tail))
				out.push(...data.messages_tail);
			else if (
				e.role !== undefined ||
				e.text !== undefined ||
				e.content !== undefined
			)
				out.push(e);
		}
		return out;
	}
	return [];
}

export type CloudHistoryPage = {
	messages: CloudTranscriptMessage[];
	entries: DesktopHistoryEntry[];
	nextCursor: string | null;
	hasMore: boolean;
};

/**
 * Parse `cloud_sessions.history` BFF response into deduped messages + canonical
 * entries + normalized paging. `next_cursor` `""`/null/undefined becomes `null`
 * (end of history), and `hasMore` is true ONLY with a non-null cursor (never
 * re-query with `cursor=""`).
 */
export function parseCloudHistoryPage(body: unknown): CloudHistoryPage {
	const unwrapped = unwrapCloudBody(body);
	const record = Array.isArray(unwrapped)
		? { messages: unwrapped }
		: asRecord(unwrapped);
	if (!record) {
		return { messages: [], entries: [], nextCursor: null, hasMore: false };
	}
	const payloadRecord = asRecord(record.payload);
	const source =
		record.messages !== undefined ||
		record.entries !== undefined ||
		record.messages_tail !== undefined ||
		!payloadRecord
			? record
			: payloadRecord;
	const rawList = extractHistoryRawList(source);
	const nowSec = Date.now() / 1000;
	const messages: CloudTranscriptMessage[] = [];
	const seen = new Map<string, number>();
	for (let i = 0; i < rawList.length; i++) {
		const m = normalizeCloudTranscriptMessage(rawList[i], i, nowSec);
		if (!m) continue;
		const at = seen.get(m.id);
		if (at !== undefined)
			messages[at] = {
				...messages[at],
				...m,
				createdAtSec: messages[at].createdAtSec,
			};
		else {
			seen.set(m.id, messages.length);
			messages.push(m);
		}
	}
	const rawCursor = source.next_cursor ?? source.nextCursor;
	const nextCursor =
		typeof rawCursor === "string" && rawCursor.trim() !== "" ? rawCursor : null;
	const hasMore = source.has_more === false ? false : nextCursor !== null;
	return {
		messages,
		entries: messagesToHistoryEntries(messages),
		nextCursor,
		hasMore,
	};
}

export function createCloudTranscriptState(): CloudTranscriptState {
	return {
		transcript: EMPTY_TRANSCRIPT,
		messages: [],
		nextCursor: null,
		hasMore: false,
		epoch: null,
		lastVersion: 0,
		hydrated: false,
		sessionSummary: null,
		projection: null,
		status: null,
		turnRunning: false,
	};
}

/** Merge a `/history` page into state (initial/tail merge or `loadOlder` prepend). */
export function applyCloudHistoryPageToState(
	state: CloudTranscriptState,
	body: unknown,
	opts: { older?: boolean } = {},
): CloudTranscriptState {
	const page = parseCloudHistoryPage(body);
	const merged = opts.older
		? mergeCloudMessagesById(page.messages, state.messages)
		: state.projection || state.epoch
			? // A live tail may be newer and richer than the mirror. Fill in
				// missing history before it, never roll back a streaming response.
				mergeCloudMessagesById(page.messages, state.messages)
			: mergeCloudMessagesById(state.messages, page.messages);
	return {
		...state,
		messages: merged,
		transcript: rebuildTranscript(
			merged,
			page.hasMore || (opts.older ? false : state.hasMore),
			state.transcript,
		),
		nextCursor: page.nextCursor,
		hasMore: page.hasMore,
		hydrated: true,
	};
}

// Only the service's own snapshot/status summary can carry clocks. The
// runner's projection.session is a different object on a different clock.
// Never spread a nested desktop projection into the service normalizer.
function serviceSummary(body: Record<string, unknown>, expected?: string) {
	const session = asRecord(body.session);
	if (!session) return null;
	const {
		cloud: _cloud,
		canonical_row: _row,
		result: _result,
		body: _body,
		...summary
	} = session;
	const ids = [summary.session_id, summary.id, summary.cloud_session_id].filter(
		(id) => id !== undefined,
	);
	if (
		!expected ||
		!ids.length ||
		ids.some((id) => id !== expected && id !== `cloud:${expected}`)
	)
		return null;
	return summary;
}

function summaryStatusTurn(summary: Record<string, unknown> | null): {
	status: string | null;
	turnRunning: boolean | null;
} {
	if (!summary) return { status: null, turnRunning: null };
	const st = nonEmptyString(summary.status);
	const tr =
		typeof summary.turn_running === "boolean"
			? summary.turn_running
			: typeof summary.busy === "boolean"
				? summary.busy
				: null;
	return { status: st, turnRunning: tr };
}

/** Pure `StreamEpochTracker` decision per cross-lane v1 §3.2 rule 3 (exported for contract tests). */
export function acceptCloudStreamVersion(
	epochState: { epoch: string | null; lastVersion: number },
	body: Record<string, unknown>,
	isSnapshot: boolean,
): {
	decision: "snapshot" | "apply" | "stale" | "gap";
	epoch: string | null;
	lastVersion: number;
} {
	const bodyEpoch =
		typeof body.epoch === "number" && Number.isFinite(body.epoch)
			? String(body.epoch)
			: nonEmptyString(body.epoch);
	const bodyVersion =
		typeof body.version === "number" && Number.isInteger(body.version)
			? body.version
			: null;
	if (isSnapshot) {
		return {
			decision: "snapshot",
			epoch: bodyEpoch ?? epochState.epoch,
			lastVersion: bodyVersion ?? 1,
		};
	}
	if (bodyEpoch && epochState.epoch && bodyEpoch !== epochState.epoch) {
		return {
			decision: "stale",
			epoch: epochState.epoch,
			lastVersion: epochState.lastVersion,
		};
	}
	if (bodyVersion !== null) {
		if (bodyVersion <= epochState.lastVersion) {
			return {
				decision: "stale",
				epoch: epochState.epoch,
				lastVersion: epochState.lastVersion,
			};
		}
		if (bodyVersion > epochState.lastVersion + 1) {
			return {
				decision: "gap",
				epoch: epochState.epoch,
				lastVersion: bodyVersion,
			};
		}
	}
	return {
		decision: "apply",
		epoch: epochState.epoch ?? bodyEpoch,
		lastVersion: bodyVersion ?? epochState.lastVersion,
	};
}

function extractProjectionMessages(
	body: Record<string, unknown>,
): CloudTranscriptMessage[] {
	const payload = asRecord(body.projection) ?? asRecord(body.data) ?? body;
	// The proxy repeats transcript under both top-level aliases. Decode
	// that potentially large tail once per frame, not three times.
	const arrays: unknown[][] = [];
	const rows =
		payload.transcript ??
		payload.messages ??
		payload.messages_tail ??
		body.messages ??
		body.messages_tail;
	if (Array.isArray(rows)) arrays.push(rows);
	if (Array.isArray(payload.events)) {
		// Some runner projections carry `{events: [...]}` transcript items.
		const msgEvents = (payload.events as unknown[]).filter((item) => {
			const r = asRecord(item);
			if (!r) return false;
			if (r.type === "message" || r.role !== undefined || r.text !== undefined)
				return true;
			return false;
		});
		if (msgEvents.length > 0) arrays.push(msgEvents);
	}
	const out: CloudTranscriptMessage[] = [];
	const seen = new Map<string, number>();
	const nowSec = Date.now() / 1000;
	for (const arr of arrays) {
		for (let i = 0; i < arr.length; i++) {
			const m = normalizeCloudTranscriptMessage(arr[i], out.length + i, nowSec);
			if (!m) continue;
			const at = seen.get(m.id);
			if (at !== undefined)
				out[at] = { ...m, createdAtSec: out[at].createdAtSec };
			else {
				seen.set(m.id, out.length);
				out.push(m);
			}
		}
	}
	return out;
}

/**
 * Whether a stream connection that has only observed status frames must be
 * re-opened now that the session is `running`.
 *
 * P3's `GET /cloud/sessions/{sid}/stream` attaches the runner projection ONLY
 * when the session row is already `running` with a daemon_session_id at connect
 * time: its upstream goroutine re-reads the row once and returns otherwise, and
 * its 1 s status poller never attaches a runner later. So a connection opened
 * while `provisioning` carries `snapshot` + `session_status` frames and nothing
 * else, for its whole 20-minute life, even after the session reaches `running`.
 * The client therefore re-opens the stream on the observed non-running →
 * `running` transition: the new connection attaches the live runner projection.
 *
 * `previousStatus` is the status the CURRENT connection last observed (null
 * until its first status-bearing frame). A connection opened while the session
 * was already running sees `running` first, has no transition to act on, and
 * must not re-open in a loop.
 */
export function cloudStreamNeedsRunnerReattach(
	previousStatus: string | null,
	nextStatus: string | null,
): boolean {
	return (
		nextStatus === "running" &&
		previousStatus !== null &&
		previousStatus !== "running"
	);
}

/**
 * Tolerant cross-lane v1 §3.2 SSE frame application on transcript state.
 * `frame` may be `{event?, data}` from an SSE parser OR `{data}` from main's relay.
 */
export function applyCloudSseFrameToState(
	state: CloudTranscriptState,
	frame: { event?: string; data: string },
	expectedSessionId?: string,
): {
	state: CloudTranscriptState;
	action: CloudStreamAction;
	requests?: unknown;
	cloudSessionId?: unknown;
} {
	// §3.2 rule 1: never drop non-empty `data` because `event:` is missing; ignore
	// ONLY empty-data frames (`: heartbeat` comments / blank keepalives).
	if (!frame.data || !frame.data.trim()) return { state, action: "ignored" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(frame.data);
	} catch {
		return { state, action: "ignored" };
	}
	const body = asRecord(parsed);
	if (!body) return { state, action: "ignored" };

	// §3.2 rule 2: effective kind = body.type -> raw.event -> structural fallback.
	const payloadObj = asRecord(body.projection) ?? body;
	const fallbackKind =
		payloadObj.kind === "session" ||
		Array.isArray(body.messages) ||
		Array.isArray(body.messages_tail) ||
		body.projection !== undefined
			? "projection"
			: "";
	const kind =
		nonEmptyString(body.type) ??
		nonEmptyString(frame.event ?? "") ??
		fallbackKind;

	if (kind === "error") {
		return { state, action: "reconnect" };
	}
	if (kind === "heartbeat") return { state, action: "ignored" };

	const isSnapshot = kind === "snapshot";
	const gate = acceptCloudStreamVersion(
		{ epoch: state.epoch, lastVersion: state.lastVersion },
		body,
		isSnapshot,
	);
	if (gate.decision === "stale") return { state, action: "ignored" };
	if (gate.decision === "gap" && kind !== "projection") {
		// Non-self-contained frame on a version gap: reconnect for fresh snapshot.
		return { state, action: "reconnect" };
	}

	const baseState: CloudTranscriptState = {
		...state,
		epoch: gate.epoch,
		lastVersion: gate.lastVersion,
	};

	// Consume the stream version, not the payload, on an explicit mismatch.
	// The next correctly bound status must not be treated as a version gap.
	const summary =
		isSnapshot || kind === "session_status"
			? serviceSummary(body, expectedSessionId)
			: null;
	if (
		expectedSessionId &&
		([body.session_id, body.cloud_session_id].some(
			(id) =>
				id !== undefined &&
				id !== expectedSessionId &&
				id !== `cloud:${expectedSessionId}`,
		) ||
			((isSnapshot || kind === "session_status") &&
				body.session != null &&
				!summary))
	) {
		return { state: baseState, action: "ignored" };
	}
	if (isSnapshot) {
		const tailRaw = Array.isArray(body.messages_tail)
			? body.messages_tail
			: Array.isArray(body.messages)
				? body.messages
				: [];
		const nowSec = Date.now() / 1000;
		const list: CloudTranscriptMessage[] = [];
		const seen = new Map<string, number>();
		for (let i = 0; i < tailRaw.length; i++) {
			const m = normalizeCloudTranscriptMessage(tailRaw[i], i, nowSec);
			if (!m) continue;
			const at = seen.get(m.id);
			if (at !== undefined) list[at] = { ...list[at], ...m };
			else {
				seen.set(m.id, list.length);
				list.push(m);
			}
		}
		const { status, turnRunning } = summaryStatusTurn(summary);
		// Reattaching sends a mirrored snapshot before the runner projection.
		// Preserve visible rows through this handoff, even for an empty mirror.
		const messages = state.projection
			? mergeCloudMessagesById(list, state.messages)
			: mergeCloudMessagesById(state.messages, list);
		return {
			state: {
				...baseState,
				messages,
				transcript: rebuildTranscript(
					messages,
					state.hasMore,
					state.transcript,
				),
				sessionSummary: summary ?? state.sessionSummary,
				status: status ?? state.status,
				// Reconnect snapshots can lag a full turn. Preserve the runner's
				// direct evidence until a new projection or VM lifecycle change.
				turnRunning:
					state.status === "running" &&
					(!status || status === state.status) &&
					typeof state.projection?.streaming === "boolean"
						? state.turnRunning
						: typeof body.turn_running === "boolean"
							? body.turn_running
							: (turnRunning ?? false),
				hydrated: true,
			},
			action: "applied",
			requests: body.requests_v1,
			cloudSessionId: body.session_id,
		};
	}

	if (kind === "projection") {
		const incoming = extractProjectionMessages(body);
		let merged = incoming.length
			? mergeCloudMessagesById(baseState.messages, incoming)
			: baseState.messages;
		const { status, turnRunning } = summaryStatusTurn(asRecord(body.session));
		const projection = asRecord(body.projection) ?? body;
		// Runner SSE reports streaming at every agent start/end. The service's
		// turn_running flag is a slower heartbeat mirror and may lag both edges.
		const directTurn = [
			projection.streaming,
			projection.turn_running,
			body.turn_running,
		].find((value): value is boolean => typeof value === "boolean");
		const active =
			projection.ended !== true &&
			(directTurn ?? turnRunning ?? baseState.turnRunning);
		// A compact terminal frame may omit transcript entirely. Keep its
		// text, retiring only the live markers a missing final row cannot.
		if (!active && baseState.turnRunning) {
			merged = merged.map((m) => {
				if (m.streaming) return { ...m, streaming: false };
				if (
					m.tool &&
					["running", "composing", "queued"].includes(m.tool.state)
				) {
					return { ...m, tool: { ...m.tool, state: "interrupted" } };
				}
				return m;
			});
		}
		return {
			state: {
				...baseState,
				messages: merged,
				transcript:
					merged === baseState.messages
						? baseState.transcript
						: rebuildTranscript(
								merged,
								baseState.hasMore,
								baseState.transcript,
							),
				// The relay can attach before the status poll observes startup.
				// A live projection is sufficient proof that the runner is ready.
				status:
					status ??
					(baseState.status === "provisioning" ||
					baseState.status === "reclaiming"
						? "running"
						: baseState.status),
				projection,
				turnRunning: active,
				hydrated: true,
			},
			action: gate.decision === "gap" ? "gap-resync" : "applied",
			// Only the owner service publishes public offers. A nested runner
			// payload has no viewer binding, even if it resembles requests_v1.
			requests: body.requests_v1,
			cloudSessionId: body.session_id,
		};
	}

	if (kind === "projection_delta") {
		// Defensive (P3 v1 emits full `projection` only): schedule coalesced refetch.
		return { state: baseState, action: "refetch" };
	}

	if (kind === "session_status") {
		const summaryTurn = summaryStatusTurn(summary);
		const directStatus = nonEmptyString(body.status);
		const directTurn =
			typeof body.turn_running === "boolean" ? body.turn_running : null;
		const status = directStatus ?? summaryTurn.status ?? baseState.status;
		const mergedSummary = {
			...(baseState.sessionSummary ?? {}),
			// A partial status is not a fresh clock observation. Replaying the
			// last snapshot here would undo a newer list correction or local ACK.
			conversation_activity_at: undefined,
			...(summary ?? {}),
			...(directStatus ? { status: directStatus } : {}),
			...(directTurn !== null
				? { turn_running: directTurn, busy: directTurn }
				: {}),
			...(typeof body.compute_mode === "string"
				? { compute_mode: body.compute_mode }
				: {}),
			...(typeof body.restore_state === "string"
				? { restore_state: body.restore_state }
				: {}),
			...(typeof body.reason_code === "string"
				? { reason_code: body.reason_code }
				: {}),
			...(typeof body.observed_pool === "string"
				? { observed_pool: body.observed_pool }
				: {}),
		};
		return {
			state: {
				...baseState,
				sessionSummary: mergedSummary,
				status,
				turnRunning:
					status && status !== "running"
						? false
						: typeof baseState.projection?.streaming === "boolean"
							? baseState.turnRunning
							: (directTurn ??
								summaryTurn.turnRunning ??
								baseState.turnRunning),
			},
			action: "applied",
		};
	}

	if (kind === "message_delta") {
		const deltaText =
			nonEmptyString(body.text) ?? nonEmptyString(body.delta) ?? "";
		const targetId =
			nonEmptyString(body.message_id) ??
			nonEmptyString(body.id) ??
			[...baseState.messages].reverse().find((m) => m.role === "assistant")
				?.id ??
			"stream-assistant";
		const idx = baseState.messages.findIndex((m) => m.id === targetId);
		const nextMessages = [...baseState.messages];
		if (idx >= 0) {
			nextMessages[idx] = {
				...nextMessages[idx],
				text: nextMessages[idx].text + deltaText,
			};
		} else if (deltaText) {
			nextMessages.push({
				id: targetId,
				role: "assistant",
				text: deltaText,
				createdAtSec: Math.floor(Date.now() / 1000),
			});
		}
		return {
			state: {
				...baseState,
				messages: nextMessages,
				transcript: rebuildTranscript(
					nextMessages,
					baseState.hasMore,
					baseState.transcript,
				),
			},
			action: "applied",
		};
	}

	return { state: baseState, action: "ignored" };
}

/**
 * Incremental SSE byte/line decoder (cross-lane v1 §3.2 rules 1–2):
 * - handles chunk boundaries, CRLF/LF/CR, multi-line `data:` joined with `\n`;
 * - ignores `:` comment lines (`: heartbeat`) and empty-data blocks;
 * - NEVER drops a block with non-empty `data` merely because `event:` is absent.
 */
export class CloudSseByteDecoder {
	private buffer = "";

	push(chunk: string): Array<{ event: string; data: string }> {
		this.buffer += chunk;
		return this.drain(false);
	}

	flush(): Array<{ event: string; data: string }> {
		return this.drain(true);
	}

	private drain(final: boolean): Array<{ event: string; data: string }> {
		const out: Array<{ event: string; data: string }> = [];
		let start = 0;
		let lineStart = 0;
		let eventName = "";
		let dataLines: string[] = [];
		const text = this.buffer;
		const flushRecord = () => {
			const data = dataLines.join("\n");
			if (data.trim() !== "") out.push({ event: eventName, data });
			eventName = "";
			dataLines = [];
		};
		let i = 0;
		for (; i < text.length; i++) {
			const ch = text[i];
			if (ch !== "\n" && ch !== "\r") continue;
			const line = text.slice(lineStart, i);
			// CRLF split across chunks: hold the `\r` until next chunk's `\n` arrives.
			if (ch === "\r" && i + 1 === text.length && !final) break;
			if (ch === "\r" && text[i + 1] === "\n") i += 1;
			lineStart = i + 1;
			start = lineStart;
			if (line === "") {
				flushRecord();
				continue;
			}
			if (line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			let value = colon === -1 ? "" : line.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "event") eventName = value;
			else if (field === "data") dataLines.push(value);
		}
		if (final && lineStart < text.length) {
			// Trailing unterminated last line at EOF.
			const rest = text.slice(lineStart);
			const colon = rest.indexOf(":");
			const field = colon === -1 ? rest : rest.slice(0, colon);
			let value = colon === -1 ? "" : rest.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "event") eventName = value;
			else if (field === "data") dataLines.push(value);
			flushRecord();
			start = text.length;
		}
		this.buffer = text.slice(start);
		return out;
	}
}
