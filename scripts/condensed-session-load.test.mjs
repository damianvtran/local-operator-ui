import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h, useState } from "react";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "condensed-session-load");
const READ_ONLY_DEADLINE_RE = /Nothing was read/;
const PX_1_RE = /\bpx-1\b/;
const FLEX_WRAP_RE = /\bflex-wrap\b/;
const H_7_RE = /\bh-7\b/;
const ROUNDED_SM_RE = /\brounded-sm\b/;

const bundle = await build({
	stdin: {
		contents: `
export {
	desktopEndpoint,
	desktopRequestDeadlineDetail,
	desktopRequestSchema,
} from "./src/shared/desktop-contract";
export {
	journalLookupIds,
} from "./src/renderer/src/features/chat/canonical/journal-order";
export {
	admitVerifiedDiffBinding,
} from "./src/renderer/src/features/chat/components/trace/diff-history-model";
export {
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
	applyHistorySpan,
	collapsedSegmentId,
	reanchorCandidate,
} from "./src/renderer/src/features/chat/canonical/transcript-reducer";
export {
	agentTurnHeads,
	buildRows,
	isStatementRow,
	paintsSomething,
	runsOf,
} from "./src/renderer/src/features/chat/canonical/transcript-rows";
export {
	cyclesOf,
	electAnswer,
	partitionRun,
} from "./src/renderer/src/features/chat/canonical/turn-segments";
export { collapsePlan, paintedRows } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";
export { SETTLE_MS } from "./src/renderer/src/features/chat/canonical/scroll-paging";
export { foldSummarySpec, foldUnitSeparator } from "./src/renderer/src/features/chat/canonical/trace-fold-model";
export { visibleRecords } from "./src/renderer/src/features/chat/canonical/cross-session-visibility";
export { openFrameCoversHeld } from "./src/renderer/src/features/chat/canonical/open-frame";
export {
	__resetPaintCache,
	readPaint,
	writePaint,
} from "./src/renderer/src/shared/store/paint-cache";
export {
	__resetTurnCollapseOpen,
	writeRunExpanded,
} from "./src/renderer/src/shared/store/turn-collapse-open";
export {
	needsNarrationModeReload,
	useCanonicalSessionStream,
} from "./src/renderer/src/shared/hooks/use-canonical-session";
export {
	prewarmSessionStream,
	subscribeDesktopStream,
} from "./src/renderer/src/shared/api/local-operator/desktop-api";
export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";
export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
export { useVoiceStore } from "./src/renderer/src/features/voice/voice-store";
export {
	readCurrentTranscriptDisplayMode,
	registerTranscriptDisplayModeReader,
} from "./src/renderer/src/features/chat/transcript-display-mode";
`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".png": "dataurl",
		".svg": "text",
		".webp": "dataurl",
	},
	write: false,
});

mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "condensed-session-load.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);

const mod = await import(new URL(`file://${bundlePath}`).href);
const {
	desktopEndpoint,
	desktopRequestDeadlineDetail,
	desktopRequestSchema,
	journalLookupIds,
	admitVerifiedDiffBinding,
	EMPTY_TRANSCRIPT,
	applyEvent,
	applyHistoryPage,
	applyHistorySpan,
	collapsedSegmentId,
	reanchorCandidate,
	agentTurnHeads,
	buildRows,
	isStatementRow,
	paintsSomething,
	runsOf,
	cyclesOf,
	electAnswer,
	collapsePlan,
	paintedRows,
	SETTLE_MS,
	foldSummarySpec,
	foldUnitSeparator,
	visibleRecords,
	openFrameCoversHeld,
	__resetPaintCache,
	readPaint,
	writePaint,
	__resetTurnCollapseOpen,
	writeRunExpanded,
	needsNarrationModeReload,
	useCanonicalSessionStream,
	prewarmSessionStream,
	subscribeDesktopStream,
	recordStreamCapabilityFlags,
	CanonicalTranscript,
	TurnSummary,
	useUiPreferencesStore,
	useVoiceStore,
	readCurrentTranscriptDisplayMode,
	registerTranscriptDisplayModeReader,
} = mod;

const SID = "abcdef012345";

function userEntry(id, seq, tsSec, text) {
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "message",
		payload: { role: "user", content: [{ type: "text", text }] },
	};
}

function assistantCallsEntry(id, seq, tsSec, calls, text = "") {
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "message",
		payload: {
			role: "assistant",
			content: text ? [{ type: "text", text }] : [],
			stop_reason: "toolUse",
			tool_calls: calls,
		},
	};
}

function assistantAnswerEntry(id, seq, tsSec, text) {
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "message",
		payload: {
			role: "assistant",
			content: [{ type: "text", text }],
			stop_reason: "stop",
		},
	};
}

function toolResultEntry(
	id,
	seq,
	tsSec,
	callId,
	toolName,
	{ output = "ok", durationS = 1.5, isError = false, images = [] } = {},
) {
	const content = [
		{ type: "text", text: output },
		...images.map((img) => ({
			type: "image",
			attachment: img.attachment,
			mime_type: img.mime_type,
			width: img.width,
			height: img.height,
			name: img.name,
		})),
	];
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "message",
		payload: {
			role: "tool",
			tool_call_id: callId,
			tool_name: toolName,
			is_error: isError,
			duration_s: durationS,
			provider_payload: { duration_s: durationS },
			content,
		},
	};
}

function wakeEntry(id, seq, tsSec, text = "Scheduled wake") {
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "message",
		payload: {
			kind: "custom",
			custom_type: "wake_prompt",
			content: [{ type: "text", text }],
			details: { text },
		},
	};
}

function terminalEntry(id, seq, tsSec, anchor) {
	return {
		id,
		ts: tsSec,
		journal_seq: seq,
		type: "custom",
		payload: {
			custom_type: "completion_attention",
			details: { anchor, kind: "closed" },
		},
	};
}

test("contract schemas and endpoints wire condensed params and sessions.historySpan", () => {
	const spanReq = desktopRequestSchema.parse({
		op: "sessions.historySpan",
		sessionId: SID,
		fromId: "m2",
		toId: "m5",
		afterId: "m3",
		limit: 400,
		maxBytes: 1_572_864,
		inlineUi: true,
		journalOrder: true,
	});
	const spanEndpoint = desktopEndpoint(spanReq);
	assert.equal(spanEndpoint.method, "GET");
	const spanUrl = new URL(spanEndpoint.path, "http://127.0.0.1");
	assert.equal(spanUrl.pathname, `/v1/desktop/sessions/${SID}/history/span`);
	assert.equal(spanUrl.searchParams.get("from_id"), "m2");
	assert.equal(spanUrl.searchParams.get("to_id"), "m5");
	assert.equal(spanUrl.searchParams.get("after_id"), "m3");
	assert.equal(spanUrl.searchParams.get("limit"), "400");
	assert.equal(spanUrl.searchParams.get("max_bytes"), "1572864");
	assert.equal(spanUrl.searchParams.get("entry_ts"), "1");
	assert.equal(spanUrl.searchParams.get("journal_order"), "1");
	assert.equal(spanUrl.searchParams.get("supplements"), "1");
	assert.equal(spanUrl.searchParams.get("diff_bindings"), "1");
	assert.equal(spanUrl.searchParams.get("inline_ui"), "1");
	assert.match(
		desktopRequestDeadlineDetail("sessions.historySpan", 30_000).message,
		READ_ONLY_DEADLINE_RE,
		"sessions.historySpan is registered in READ_ONLY_OPS",
	);

	const condensedHistory = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "sessions.history",
			sessionId: SID,
			condensed: true,
			displayMode: "by-response",
			hideCrossSession: true,
		}),
	);
	const histUrl = new URL(condensedHistory.path, "http://127.0.0.1");
	assert.equal(histUrl.searchParams.get("condensed"), "1");
	assert.equal(histUrl.searchParams.get("display_mode"), "by-response");
	assert.equal(histUrl.searchParams.get("hide_cross_session"), "1");
	assert.equal(histUrl.searchParams.get("limit"), "12");

	const legacyHistory = desktopEndpoint(
		desktopRequestSchema.parse({
			op: "sessions.history",
			sessionId: SID,
		}),
	);
	const legacyUrl = new URL(legacyHistory.path, "http://127.0.0.1");
	assert.equal(legacyUrl.searchParams.get("condensed"), null);
	assert.equal(legacyUrl.searchParams.get("display_mode"), null);
	assert.equal(legacyUrl.searchParams.get("limit"), "100");
});

test("applyHistoryPage projects collapsed_segments, advances next_before_id, and enforces hydrated-wins", () => {
	const seg = {
		id: collapsedSegmentId("m2"),
		run_key: "m5",
		segment_key: "seg:m5",
		first_id: "tool:c1",
		span_start_id: "m2",
		span_end_id: "m4",
		first_seq: 1,
		last_seq: 3,
		first_ts: 1001,
		last_ts: 1003,
		row_count: 3,
		paintable_count: 2,
		saw_work: true,
		is_step: true,
		closes_quietly: false,
		quiet_close_id: null,
		after_answer: false,
		completed: false,
		has_narration_rows: false,
		all_cross_session: false,
		label_kind: null,
		action_count: 2,
		failed_count: 0,
		worked_seconds: 3.5,
		partial: false,
		complete: true,
		cross_session_action_count: 0,
		cross_session_worked_seconds: null,
		action_buckets: [
			{ name: "read", count: 1 },
			{ name: "bash", count: 1 },
		],
		group: null,
		internal: null,
		media: [],
		media_count: 0,
		stamp_ts: 1004,
		carries_turn_head: true,
	};

	const condensedPage = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-1",
		journal_order_state: "ready",
		entries: [assistantAnswerEntry("m5", 4, 1004, "All done.")],
		collapsed_segments: [seg],
		next_before_id: "m2",
		has_more: true,
		cursor_missing: false,
	};

	let state = applyHistoryPage(EMPTY_TRANSCRIPT, condensedPage, {
		authoritative: true,
	});
	assert.equal(
		state.oldestId,
		"m2",
		"next_before_id wins when oldest item is a collapsed segment",
	);
	assert.equal(reanchorCandidate(state), "m2");
	assert.deepEqual(
		state.records.map((r) => r.id),
		["seg-span:m2", "m5"],
		"collapsed_segment sorts into its exact journal_seq slot before m5",
	);

	// Hydrate the span via applyHistorySpan and verify argsByCall restoration.
	const spanPage = {
		entries: [
			assistantCallsEntry("m2", 1, 1001, [
				{ id: "c1", name: "read", arguments: { path: "README.md" } },
				{ id: "c2", name: "bash", arguments: { command: "pnpm test" } },
			]),
			toolResultEntry("m3", 2, 1002, "c1", "read", { durationS: 1.5 }),
			toolResultEntry("m4", 3, 1003, "c2", "bash", { durationS: 2.0 }),
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-1",
		journal_order_state: "ready",
	};

	state = applyHistorySpan(state, "m2", spanPage);
	assert.equal(state.index.has("seg-span:m2"), false);
	assert.equal(state.hydratedSpans?.has("m2"), true);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["m2", "tool:c1", "tool:c2", "m5"],
	);
	const readTool = state.records.find((r) => r.id === "tool:c1");
	assert.deepEqual(readTool?.args, { path: "README.md" });
	const bashTool = state.records.find((r) => r.id === "tool:c2");
	assert.deepEqual(bashTool?.args, { command: "pnpm test" });
	assert.equal(state.journalCallOwners?.get("c1"), "m2");
	assert.equal(state.journalCallSlots?.get("c2"), 1);

	// Reconnect snapshot under the SAME generation must NOT re-insert seg-span:m2.
	const afterReconnect = applyHistoryPage(state, condensedPage, {
		authoritative: true,
	});
	assert.equal(
		afterReconnect.index.has("seg-span:m2"),
		false,
		"hydrated-wins invariant keeps expanded span hydrated across reconnect",
	);
	assert.deepEqual(
		afterReconnect.records.map((r) => r.id),
		["m2", "tool:c1", "tool:c2", "m5"],
	);

	// A new journal_generation resets hydratedSpans so placeholders re-apply cleanly.
	const rotated = applyHistoryPage(
		afterReconnect,
		{
			...condensedPage,
			journal_generation: "gen-2",
		},
		{ authoritative: true, replace: true },
	);
	assert.equal(rotated.hydratedSpans, undefined);
	assert.equal(rotated.index.has("seg-span:m2"), true);
});

test("applyHistorySpan handles chunked continuation (has_more_in_span) and preserves progress on reconnect", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-chunk",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 2000, "Run big batch"),
			assistantAnswerEntry("a1", 10, 2010, "Finished"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:k1",
				span_start_id: "m1",
				span_end_id: "m6",
				first_seq: 1,
				last_seq: 6,
				first_ts: 2001,
				last_ts: 2006,
				row_count: 6,
				paintable_count: 4,
				saw_work: true,
				is_step: true,
				action_count: 4,
				failed_count: 0,
				worked_seconds: 8,
				action_buckets: [{ name: "bash", count: 4 }],
				stamp_ts: 2010,
				carries_turn_head: true,
			},
		],
		next_before_id: "u1",
		has_more: false,
		cursor_missing: false,
	};

	let state = applyHistoryPage(EMPTY_TRANSCRIPT, page, { authoritative: true });

	// Chunk 1 returns 2 of 4 tool results with has_more_in_span: true.
	state = applyHistorySpan(state, "m1", {
		entries: [
			assistantCallsEntry("m1", 1, 2001, [
				{ id: "k1", name: "bash", arguments: { command: "echo 1" } },
				{ id: "k2", name: "bash", arguments: { command: "echo 2" } },
			]),
			toolResultEntry("m2", 2, 2002, "k1", "bash", { durationS: 2 }),
			toolResultEntry("m3", 3, 2003, "k2", "bash", { durationS: 2 }),
		],
		has_more_in_span: true,
		next_after_id: "m3",
		remaining_rows: 2,
		journal_generation: "gen-chunk",
		journal_order_state: "ready",
	});

	assert.deepEqual(
		state.records.map((r) => r.id),
		["u1", "m1", "tool:k1", "tool:k2", "seg-span:m1", "a1"],
		"continuation placeholder sorts AFTER chunk 1 entries and BEFORE the answer",
	);
	const placeholder = state.records.find((r) => r.id === "seg-span:m1");
	assert.equal(placeholder?.kind, "collapsed_segment");
	assert.equal(placeholder?.continuationAfterId, "m3");
	assert.equal(placeholder?.remainingRows, 2);
	assert.equal(state.hydratedSpans?.has("m1") ?? false, false);

	// Reconnect snapshot must not wipe continuationAfterId / remainingRows.
	state = applyHistoryPage(state, page, { authoritative: true });
	const afterReconnectPlaceholder = state.records.find(
		(r) => r.id === "seg-span:m1",
	);
	assert.equal(afterReconnectPlaceholder?.continuationAfterId, "m3");
	assert.equal(afterReconnectPlaceholder?.remainingRows, 2);

	// Chunk 2 finishes the span.
	state = applyHistorySpan(state, "m1", {
		entries: [
			assistantCallsEntry("m4", 4, 2004, [
				{ id: "k3", name: "bash", arguments: { command: "echo 3" } },
				{ id: "k4", name: "bash", arguments: { command: "echo 4" } },
			]),
			toolResultEntry("m5", 5, 2005, "k3", "bash", { durationS: 2 }),
			toolResultEntry("m6", 6, 2006, "k4", "bash", { durationS: 2 }),
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-chunk",
		journal_order_state: "ready",
	});

	assert.deepEqual(
		state.records.map((r) => r.id),
		["u1", "m1", "tool:k1", "tool:k2", "m4", "tool:k3", "tool:k4", "a1"],
	);
	assert.equal(state.hydratedSpans?.has("m1"), true);
});

test("differential parity: condensed projection matches full raw collapsePlan before and after expand", () => {
	const mediaRef = {
		attachment: "deadbeef".repeat(4),
		mime_type: "image/png",
		width: 512,
		height: 512,
		name: "preview.png",
	};

	// Full raw journal covering:
	// Turn 1: user + tools (read, bash, send, generate_image w/ media) + answer
	//         + terminal marker + post-terminal wake commentary
	// Turn 2: user + quiet no_reply close
	// Turn 3: user + mid-turn steer + answer
	const rawEntries = [
		userEntry("u1", 0, 3000, "Build and verify"),
		assistantCallsEntry("ac1", 1, 3001, [
			{ id: "c1", name: "read", arguments: { path: "a.ts" } },
			{ id: "c2", name: "bash", arguments: { command: "pnpm check" } },
			{ id: "c3", name: "send", arguments: { to: "peer" } },
			{ id: "c4", name: "generate_image", arguments: { prompt: "logo" } },
		]),
		toolResultEntry("t1", 2, 3002, "c1", "read", { durationS: 1.5 }),
		toolResultEntry("t2", 3, 3003, "c2", "bash", { durationS: 2.5 }),
		toolResultEntry("t3", 4, 3004, "c3", "send", { durationS: 1.0 }),
		toolResultEntry("t4", 5, 3005, "c4", "generate_image", {
			durationS: 3.0,
			images: [mediaRef],
		}),
		assistantAnswerEntry("a1", 6, 3006, "Build succeeded."),
		terminalEntry("term1", 7, 3007, "term:1"),
		wakeEntry("w1", 8, 3008, "Follow-up wake"),
		assistantCallsEntry("ac2", 9, 3009, [
			{ id: "c5", name: "read", arguments: { path: "b.ts" } },
		]),
		toolResultEntry("t5", 10, 3010, "c5", "read", { durationS: 2.0 }),
		assistantAnswerEntry("a1_comm", 11, 3011, "Checked follow-up."),

		// Turn 2: quiet close
		userEntry("u2", 12, 3020, "Check quietly"),
		assistantCallsEntry("ac3", 13, 3021, [
			{ id: "c6", name: "bash", arguments: { command: "true" } },
			{ id: "c7", name: "no_reply", arguments: {} },
		]),
		toolResultEntry("t6", 14, 3022, "c6", "bash", { durationS: 2.0 }),
		toolResultEntry("t7", 15, 3023, "c7", "no_reply", { durationS: 0.1 }),

		// Turn 3: mid-turn steer
		userEntry("u3", 16, 3030, "Start refactor"),
		assistantCallsEntry("ac4", 17, 3031, [
			{ id: "c8", name: "read", arguments: { path: "c.ts" } },
		]),
		toolResultEntry("t8", 18, 3032, "c8", "read", { durationS: 2.0 }),
		userEntry("u3_steer", 19, 3033, "Also rename foo"),
		assistantAnswerEntry("a3", 20, 3034, "Refactored and renamed."),
	];

	const rawState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			entries: rawEntries,
			has_more: false,
			cursor_missing: false,
			journal_generation: "gen-parity",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);

	// Condensed projection of the exact same journal.
	const condensedState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-parity",
			journal_order_state: "ready",
			entries: [
				rawEntries[0], // u1
				rawEntries[6], // a1
				rawEntries[7], // term1
				rawEntries[11], // a1_comm
				rawEntries[12], // u2
				rawEntries[16], // u3
				rawEntries[19], // u3_steer
				rawEntries[20], // a3
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("ac1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c1",
					span_start_id: "ac1",
					span_end_id: "t4",
					first_seq: 1,
					last_seq: 5,
					first_ts: 3001,
					last_ts: 3005,
					row_count: 5,
					paintable_count: 4,
					saw_work: true,
					is_step: true,
					closes_quietly: false,
					quiet_close_id: null,
					after_answer: false,
					completed: false,
					has_narration_rows: false,
					all_cross_session: false,
					label_kind: null,
					action_count: 4,
					failed_count: 0,
					worked_seconds: 8.0,
					partial: false,
					complete: true,
					cross_session_action_count: 1,
					cross_session_worked_seconds: 1.0,
					action_buckets: [
						{ name: "read", count: 1 },
						{ name: "bash", count: 1 },
						{ name: "send", count: 1 },
						{ name: "generate_image", count: 1 },
					],
					group: null,
					internal: null,
					media: [
						{
							id: "tool:c4:0",
							attachment: mediaRef.attachment,
							mime_type: mediaRef.mime_type,
							width: mediaRef.width,
							height: mediaRef.height,
							name: mediaRef.name,
						},
					],
					media_count: 1,
					stamp_ts: 3006,
					carries_turn_head: true,
				},
				{
					id: collapsedSegmentId("w1"),
					run_key: "a1",
					segment_key: "seg:w1",
					first_id: "w1",
					span_start_id: "w1",
					span_end_id: "t5",
					first_seq: 8,
					last_seq: 10,
					first_ts: 3008,
					last_ts: 3010,
					row_count: 3,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					closes_quietly: false,
					quiet_close_id: null,
					after_answer: true,
					completed: true,
					has_narration_rows: false,
					all_cross_session: false,
					label_kind: { kind: "wake" },
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2.0,
					partial: false,
					complete: true,
					cross_session_action_count: 0,
					cross_session_worked_seconds: null,
					action_buckets: [{ name: "read", count: 1 }],
					group: null,
					internal: null,
					media: [],
					media_count: 0,
					stamp_ts: null,
					carries_turn_head: false,
				},
				{
					id: collapsedSegmentId("ac3"),
					run_key: "t7",
					segment_key: "seg:tool:c7",
					first_id: "tool:c6",
					span_start_id: "ac3",
					span_end_id: "t7",
					first_seq: 13,
					last_seq: 15,
					first_ts: 3021,
					last_ts: 3023,
					row_count: 3,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					closes_quietly: true,
					quiet_close_id: "tool:c7",
					after_answer: false,
					completed: true,
					has_narration_rows: false,
					all_cross_session: false,
					label_kind: null,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2.0,
					partial: false,
					complete: true,
					cross_session_action_count: 0,
					cross_session_worked_seconds: null,
					action_buckets: [{ name: "bash", count: 1 }],
					group: null,
					internal: null,
					media: [],
					media_count: 0,
					stamp_ts: null,
					carries_turn_head: true,
				},
				{
					id: collapsedSegmentId("ac4"),
					run_key: "a3",
					segment_key: "seg:u3_steer",
					first_id: "tool:c8",
					span_start_id: "ac4",
					span_end_id: "t8",
					first_seq: 17,
					last_seq: 18,
					first_ts: 3031,
					last_ts: 3032,
					row_count: 2,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					closes_quietly: false,
					quiet_close_id: null,
					after_answer: false,
					completed: false,
					has_narration_rows: false,
					all_cross_session: false,
					label_kind: null,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2.0,
					partial: false,
					complete: true,
					cross_session_action_count: 0,
					cross_session_worked_seconds: null,
					action_buckets: [{ name: "read", count: 1 }],
					group: null,
					internal: null,
					media: [],
					media_count: 0,
					stamp_ts: 3034,
					carries_turn_head: true,
				},
			],
			next_before_id: "u1",
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	for (const hide of [false, true]) {
		const rawRows = buildRows(visibleRecords(rawState.records, hide), []);
		const condRows = buildRows(
			visibleRecords(condensedState.records, hide),
			[],
		);

		const rawRuns = runsOf(rawRows);
		const condRuns = runsOf(condRows);
		assert.equal(
			condRuns.length,
			rawRuns.length,
			`same turn count (hide=${hide})`,
		);
		assert.deepEqual(
			condRuns.map((r) => r.closingAnswerId),
			rawRuns.map((r) => r.closingAnswerId),
			`identical elected answers (hide=${hide})`,
		);
		assert.deepEqual(
			condRuns.map((r) => r.quietCloseId),
			rawRuns.map((r) => r.quietCloseId),
			`identical quiet close boundaries (hide=${hide})`,
		);

		const rawPlan = collapsePlan(rawRows, { hideCrossSession: hide });
		const condPlan = collapsePlan(condRows, { hideCrossSession: hide });
		assert.equal(condPlan.runs.length, rawPlan.runs.length);

		for (let i = 0; i < rawPlan.runs.length; i += 1) {
			const rRun = rawPlan.runs[i];
			const cRun = condPlan.runs[i];
			assert.equal(cRun.segments.length, rRun.segments.length);
			for (let j = 0; j < rRun.segments.length; j += 1) {
				const rSeg = rRun.segments[j];
				const cSeg = cRun.segments[j];
				assert.equal(cSeg.key, rSeg.key, `SegmentPlan.key parity [${i},${j}]`);
				assert.equal(cSeg.firstId, rSeg.firstId, `firstId parity [${i},${j}]`);
				assert.equal(cSeg.label, rSeg.label, `label parity [${i},${j}]`);
				assert.deepEqual(cSeg.labelKind, rSeg.labelKind);
				assert.equal(cSeg.completed, rSeg.completed);
				assert.equal(cSeg.stampTs, rSeg.stampTs);
				assert.equal(cSeg.facts.actions, rSeg.facts.actions);
				assert.equal(cSeg.facts.durationS, rSeg.facts.durationS);
				assert.equal(cSeg.facts.title, rSeg.facts.title);
				assert.deepEqual(cSeg.facts.countUnits, rSeg.facts.countUnits);
			}
		}
		assert.equal(
			condPlan.runs[0].segments[0].condensedMedia?.length,
			1,
			"condensed bar carries FoldMedia picture ref before expand",
		);
		assert.equal(
			condPlan.runs[0].segments[0].condensedMedia?.[0].attachment,
			mediaRef.attachment,
		);
		// Verify turn heads include the collapsed bar's placeholder for turns starting with work.
		const condHeads = agentTurnHeads(condRows);
		assert.equal(condHeads.has("seg-span:ac1"), true);
		assert.equal(condHeads.has("a1"), false);
	}

	// Expanding every collapsed segment produces identical records & zero SegmentPlan.key changes.
	const beforeKeys = collapsePlan(
		buildRows(condensedState.records, []),
		{},
	).runs.flatMap((r) => r.segments.map((s) => s.key));
	let expanded = condensedState;
	expanded = applyHistorySpan(expanded, "ac1", {
		entries: rawEntries.slice(1, 6),
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-parity",
		journal_order_state: "ready",
	});
	expanded = applyHistorySpan(expanded, "w1", {
		entries: rawEntries.slice(8, 11),
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-parity",
		journal_order_state: "ready",
	});
	expanded = applyHistorySpan(expanded, "ac3", {
		entries: rawEntries.slice(13, 16),
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-parity",
		journal_order_state: "ready",
	});
	expanded = applyHistorySpan(expanded, "ac4", {
		entries: rawEntries.slice(17, 19),
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-parity",
		journal_order_state: "ready",
	});
	const afterKeys = collapsePlan(
		buildRows(expanded.records, []),
		{},
	).runs.flatMap((r) => r.segments.map((s) => s.key));
	assert.deepEqual(
		afterKeys,
		beforeKeys,
		"SegmentPlan.key is identical before and after hydration (zero remounts)",
	);
	assert.deepEqual(
		expanded.records.map((r) => r.id),
		rawState.records.map((r) => r.id),
		"fully expanded transcript matches raw load record-for-record",
	);
});

test("visibleRecords drops allCrossSession collapsed_segments when hide=true", () => {
	const state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-xs",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 4000, "Ping"),
				assistantAnswerEntry("a1", 3, 4003, "Done"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("p1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:send1",
					span_start_id: "p1",
					span_end_id: "p2",
					first_seq: 1,
					last_seq: 2,
					first_ts: 4001,
					last_ts: 4002,
					row_count: 2,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					all_cross_session: true,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 1.5,
					cross_session_action_count: 1,
					cross_session_worked_seconds: 1.5,
					action_buckets: [{ name: "send", count: 1 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	assert.equal(visibleRecords(state.records, false).length, 3);
	assert.deepEqual(
		visibleRecords(state.records, true).map((r) => r.id),
		["u1", "a1"],
	);
});

test("paint-cache round-trips collapsed_segments, firstId scroll anchors, and hydratedSpans", () => {
	__resetPaintCache();
	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-pc",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 5000, "Hello"),
				assistantAnswerEntry("a1", 4, 5004, "Hi"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m3",
					first_seq: 1,
					last_seq: 3,
					first_ts: 5001,
					last_ts: 5003,
					row_count: 3,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 3,
					action_buckets: [{ name: "read", count: 2 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	state = { ...state, hydratedSpans: new Set(["older-span"]) };
	writePaint(SID, {
		transcript: state,
		scroll: { pinned: false, id: "tool:c1", offsetPx: 14 },
	});
	const cached = readPaint(SID);
	assert.ok(cached);
	assert.equal(cached.transcript.records.length, 3);
	assert.equal(cached.transcript.records[1].kind, "collapsed_segment");
	assert.deepEqual(
		cached.scroll,
		{ pinned: false, id: "tool:c1", offsetPx: 14 },
		"scroll anchor on TurnSummary firstId survives paint-cache write",
	);
	assert.equal(cached.transcript.hydratedSpans?.has("older-span"), true);
	__resetPaintCache();
});

test("openFrameCoversHeld handles condensed snapshots without spurious reconcileTail", () => {
	const condensedPage = {
		condensed: true,
		condensed_state: "indexed",
		entries: [
			userEntry("u1", 0, 6000, "One"),
			assistantAnswerEntry("a1", 5, 6005, "Done"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m4",
				first_seq: 1,
				last_seq: 4,
				first_ts: 6001,
				last_ts: 6004,
				row_count: 4,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				action_count: 3,
				failed_count: 0,
				worked_seconds: 3,
				action_buckets: [{ name: "read", count: 3 }],
			},
		],
		has_more: true,
		cursor_missing: false,
	};
	const carried = new Set(["u1", "a1", collapsedSegmentId("m1")]);
	// Held raw tool row inside the collapsed segment's timestamp span is covered.
	assert.equal(
		openFrameCoversHeld(
			condensedPage,
			new Map([
				["u1", 6_000_000],
				["tool:c1", 6_002_000],
				["a1", 6_005_000],
			]),
			carried,
		),
		true,
	);
	// Negative control: disjoint cached block older than page start still triggers reconcile.
	assert.equal(
		openFrameCoversHeld(
			condensedPage,
			new Map([["old-row", 5_000_000]]),
			carried,
		),
		false,
	);
	// Negative control: live receipt row with null journal instant declines conservatively.
	assert.equal(
		openFrameCoversHeld(condensedPage, new Map([["live-row", null]]), carried),
		false,
	);
});

test("by-turn -> by-response reload detection and replaceCollapsed merge", () => {
	const pageByTurn = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-mode",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 7000, "Investigate"),
			assistantAnswerEntry("a1", 6, 7006, "Final answer"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m5",
				first_seq: 1,
				last_seq: 5,
				first_ts: 7001,
				last_ts: 7005,
				row_count: 5,
				paintable_count: 4,
				saw_work: true,
				is_step: true,
				has_narration_rows: true,
				action_count: 2,
				failed_count: 0,
				worked_seconds: 4,
				action_buckets: [{ name: "read", count: 2 }],
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const state = applyHistoryPage(EMPTY_TRANSCRIPT, pageByTurn, {
		authoritative: true,
	});
	assert.equal(
		needsNarrationModeReload(state.records, "by-turn", "by-response"),
		true,
	);
	assert.equal(
		needsNarrationModeReload(state.records, "by-response", "by-turn"),
		false,
		"by-response -> by-turn stays 0 ms local",
	);
	assert.equal(
		needsNarrationModeReload(state.records, "by-turn", "by-turn"),
		false,
	);

	// Reload in by-response mode splits wide seg-span:m1 around narration m3.
	const reloaded = applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-mode",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 7000, "Investigate"),
				assistantCallsEntry(
					"m3",
					3,
					7003,
					[{ id: "c2", name: "read", arguments: { path: "two.ts" } }],
					"Found the culprit, checking the second file now.",
				),
				assistantAnswerEntry("a1", 6, 7006, "Final answer"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:m3",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m2",
					first_seq: 1,
					last_seq: 2,
					first_ts: 7001,
					last_ts: 7002,
					row_count: 2,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					has_narration_rows: false,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2,
					action_buckets: [{ name: "read", count: 1 }],
				},
				{
					id: collapsedSegmentId("m4"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c2",
					span_start_id: "m4",
					span_end_id: "m5",
					first_seq: 4,
					last_seq: 5,
					first_ts: 7004,
					last_ts: 7005,
					row_count: 2,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					has_narration_rows: false,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2,
					action_buckets: [{ name: "read", count: 1 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ keepPaging: true, replaceCollapsed: true },
	);
	assert.deepEqual(
		reloaded.records.map((r) => r.id),
		["u1", "seg-span:m1", "m3", "seg-span:m4", "a1"],
	);
	assert.equal(
		needsNarrationModeReload(reloaded.records, "by-turn", "by-response"),
		false,
	);
});

test("prewarmSessionStream negotiates condensed=1 for local sessions and adopts cleanly", () => {
	const calls = [];
	const prevWindow = globalThis.window;
	globalThis.window = {
		api: {
			desktop: {
				stream: {
					subscribe(args) {
						calls.push(args);
						return { dispose() {} };
					},
				},
			},
		},
	};
	try {
		recordStreamCapabilityFlags({
			openFrame: true,
			journalOrder: true,
			peerJournalSource: false,
			condensedHistory: true,
		});
		prewarmSessionStream(SID, {
			remoteOwned: false,
			displayMode: "by-turn",
			hideCrossSession: false,
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0].condensed, true);
		assert.equal(calls[0].displayMode, "by-turn");

		const decisions = [];
		const dispose = subscribeDesktopStream(
			{
				sessionId: SID,
				openFrame: true,
				journalOrder: true,
				condensed: true,
				displayMode: "by-turn",
				hideCrossSession: false,
				orderIds: [],
			},
			() => {},
			(decision) => decisions.push(decision),
		);
		assert.equal(calls.length, 1, "condensed prewarm adopted without refusal");
		assert.deepEqual(decisions, ["adopted"]);
		dispose();
	} finally {
		recordStreamCapabilityFlags(null);
		globalThis.window = prevWindow;
	}
});

/* ---------------- Round 1 remediation regression tests ---------------- */

test("R1-1: cold-streaming (no journal_seq) + same-ms tie Turn 1 expand stays in place before Turn 2", () => {
	// Same millisecond timestamp across both turns and no journal_seq (cold-streaming / building).
	const T = 8000;
	const condensedPage = {
		condensed: true,
		condensed_state: "streaming",
		journal_order_state: "building",
		entries: [
			{
				id: "u1",
				ts: T,
				type: "message",
				payload: { role: "user", content: [{ type: "text", text: "Turn 1" }] },
			},
			{
				id: "a1",
				ts: T,
				type: "message",
				payload: {
					role: "assistant",
					content: [{ type: "text", text: "Answer 1" }],
					stop_reason: "stop",
				},
			},
			{
				id: "u2",
				ts: T,
				type: "message",
				payload: { role: "user", content: [{ type: "text", text: "Turn 2" }] },
			},
			{
				id: "a2",
				ts: T,
				type: "message",
				payload: {
					role: "assistant",
					content: [{ type: "text", text: "Answer 2" }],
					stop_reason: "stop",
				},
			},
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m2",
				first_ts: T,
				last_ts: T,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				action_count: 2,
				failed_count: 0,
				worked_seconds: 2,
				action_buckets: [{ name: "read", count: 2 }],
			},
			{
				id: collapsedSegmentId("m5"),
				run_key: "a2",
				segment_key: "seg:a2",
				first_id: "tool:c5",
				span_start_id: "m5",
				span_end_id: "m6",
				first_ts: T,
				last_ts: T,
				row_count: 1,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				action_buckets: [{ name: "read", count: 1 }],
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	let state = applyHistoryPage(EMPTY_TRANSCRIPT, condensedPage, {
		authoritative: true,
	});
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u1", "seg-span:m1", "a1", "u2", "seg-span:m5", "a2"],
	);

	// Chunk 1 of Turn 1 with identical ms timestamp and no journal_seq:
	// must splice in place BEFORE a1 and u2, never teleporting to the tail.
	state = applyHistorySpan(state, "m1", {
		entries: [
			{
				id: "m1",
				ts: T,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "read",
					content: [{ type: "text", text: "first" }],
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more_in_span: true,
		next_after_id: "m1",
		remaining_rows: 1,
		journal_order_state: "building",
	});
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u1", "tool:c1", "seg-span:m1", "a1", "u2", "seg-span:m5", "a2"],
	);

	// Chunk 2 completes Turn 1 in place right before a1 and Turn 2.
	state = applyHistorySpan(state, "m1", {
		entries: [
			{
				id: "m2",
				ts: T,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c2",
					tool_name: "read",
					content: [{ type: "text", text: "second" }],
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_order_state: "building",
	});
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u1", "tool:c1", "tool:c2", "a1", "u2", "seg-span:m5", "a2"],
	);
});

test("R1-2: 20-turn condensed transcript reloaded with 10-turn by-response page preserves older turns s1..s10", () => {
	const entries = [];
	const segments = [];
	for (let turn = 1; turn <= 20; turn += 1) {
		const baseSeq = (turn - 1) * 4;
		const baseTs = 9000 + turn * 10;
		entries.push(userEntry(`u${turn}`, baseSeq, baseTs, `Prompt ${turn}`));
		segments.push({
			id: collapsedSegmentId(`s${turn}`),
			run_key: `a${turn}`,
			segment_key: `seg:a${turn}`,
			first_id: `tool:c${turn}`,
			span_start_id: `s${turn}`,
			span_end_id: `e${turn}`,
			first_seq: baseSeq + 1,
			last_seq: baseSeq + 2,
			first_ts: baseTs + 1,
			last_ts: baseTs + 2,
			row_count: 2,
			paintable_count: 2,
			saw_work: true,
			is_step: true,
			has_narration_rows: turn >= 11,
			action_count: 1,
			failed_count: 0,
			worked_seconds: 2,
			action_buckets: [{ name: "read", count: 1 }],
		});
		entries.push(
			assistantAnswerEntry(`a${turn}`, baseSeq + 3, baseTs + 3, `Ans ${turn}`),
		);
	}
	const full20 = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-20",
			journal_order_state: "ready",
			entries,
			collapsed_segments: segments,
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	// Reload ONLY the last 10 turns (11..20) in by-response mode with replaceCollapsed: true.
	const tailEntries = [];
	const tailSegments = [];
	for (let turn = 11; turn <= 20; turn += 1) {
		const baseSeq = (turn - 1) * 4;
		const baseTs = 9000 + turn * 10;
		tailEntries.push(userEntry(`u${turn}`, baseSeq, baseTs, `Prompt ${turn}`));
		tailEntries.push(
			assistantCallsEntry(
				`nar${turn}`,
				baseSeq + 2,
				baseTs + 2,
				[{ id: `c${turn}`, name: "read", arguments: {} }],
				`Narration ${turn}`,
			),
		);
		tailSegments.push({
			id: collapsedSegmentId(`s${turn}_a`),
			run_key: `a${turn}`,
			segment_key: `seg:nar${turn}`,
			first_id: `tool:c${turn}`,
			span_start_id: `s${turn}_a`,
			span_end_id: `s${turn}_a`,
			first_seq: baseSeq + 1,
			last_seq: baseSeq + 1,
			first_ts: baseTs + 1,
			last_ts: baseTs + 1,
			row_count: 1,
			paintable_count: 1,
			saw_work: true,
			is_step: true,
			has_narration_rows: false,
			action_count: 1,
			failed_count: 0,
			worked_seconds: 2,
			action_buckets: [{ name: "read", count: 1 }],
		});
		tailEntries.push(
			assistantAnswerEntry(`a${turn}`, baseSeq + 3, baseTs + 3, `Ans ${turn}`),
		);
	}

	const reloaded = applyHistoryPage(
		full20,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-20",
			journal_order_state: "ready",
			next_before_id: "u11",
			entries: tailEntries,
			collapsed_segments: tailSegments,
			has_more: true,
			cursor_missing: false,
		},
		{ keepPaging: true, replaceCollapsed: true },
	);

	const ids = new Set(reloaded.records.map((r) => r.id));
	for (let turn = 1; turn <= 10; turn += 1) {
		assert.equal(
			ids.has(collapsedSegmentId(`s${turn}`)),
			true,
			`older turn ${turn} collapsed bar must remain intact outside reload window`,
		);
	}
	for (let turn = 11; turn <= 20; turn += 1) {
		assert.equal(
			ids.has(collapsedSegmentId(`s${turn}`)),
			false,
			`reloaded turn ${turn} old wide bar must be replaced`,
		);
		assert.equal(
			ids.has(collapsedSegmentId(`s${turn}_a`)),
			true,
			`reloaded turn ${turn} new split bar must be present`,
		);
		assert.equal(ids.has(`nar${turn}`), true);
	}
});

function sparseAnswer(answerId = "a") {
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [assistantAnswerEntry(answerId, 3, 4, "Done")],
		condensed: true,
		condensed_state: "indexed",
		collapsed_segments: [
			{
				id: collapsedSegmentId("m"),
				run_key: answerId,
				segment_key: `seg:${answerId}`,
				first_id: "tool:c",
				span_start_id: "m",
				span_end_id: "z",
				first_seq: 1,
				last_seq: 2,
				first_ts: 2,
				last_ts: 3,
				row_count: 2,
				paintable_count: 1,
				is_step: true,
				saw_work: true,
				complete: true,
				action_count: 1,
				action_buckets: [{ name: "read", count: 1 }],
				failed_count: 1,
			},
		],
		has_more: true,
		next_before_id: "m",
		cursor_missing: false,
	});
}

function withOpeningUser(cut) {
	return applyHistoryPage(
		cut,
		{
			entries: [userEntry("u", 0, 1, "Go")],
			has_more: true,
			cursor_missing: false,
		},
		{ pagedBefore: cut.oldestId },
	);
}

test("collapsed summaries scale with bucket count rather than hidden calls", () => {
	const { records } = withOpeningUser(sparseAnswer());
	const plan = (buckets, hide = false, extra = 0) => {
		const visible = buckets.filter((b) => !hide || b.name !== "send");
		const calls = visible.flatMap(({ name, op, count }) =>
			Array.from({ length: count }, () => ({ name, op, failed: false })),
		);
		const expected = foldSummarySpec(calls);
		let reads = 0;
		let names = 0;
		// Observe the model's input, after wire projection. Both the per-bar
		// and whole-turn folds run on each paging measurement.
		const projected = records.map((r) =>
			r.kind !== "collapsed_segment"
				? r
				: {
						...r,
						actionCount: buckets.reduce((n, b) => n + b.count, extra),
						crossSessionActionCount:
							buckets.find((b) => b.name === "send")?.count ?? 0,
						actionBuckets: buckets.map((bucket) => ({
							...bucket,
							get name() {
								names++;
								return bucket.name;
							},
							get count() {
								reads++;
								return bucket.count;
							},
						})),
					},
		);
		const rows = buildRows(projected, []);
		const run = collapsePlan(rows, { live: false, hideCrossSession: hide })
			.runs[0];
		assert.ok(names > 0);
		names = 0;
		assert.equal(
			paintedRows(rows, 60, {
				step: 60,
				snapMaxExtra: 300,
				completedRunMaxExtra: 720,
			}),
			2,
		);
		assert.equal(
			names,
			0,
			"paging counts the disclosure without formatting its tool names",
		);
		for (const facts of [run.facts, run.segments[0].facts]) {
			assert.equal(facts.actions, calls.length + extra);
			assert.equal(facts.failed, 1);
			assert.equal(facts.title, expected.units.join(foldUnitSeparator()));
			assert.deepEqual(facts.countUnits, expected.countUnits);
			assert.equal(
				facts.proseSummary,
				expected.prose && !extra ? expected.units[0] : null,
			);
		}
		return reads;
	};
	const small = plan([{ name: "read", count: 1 }]);
	assert.ok(small > 0);
	assert.equal(plan([{ name: "read", count: 439 }]), small);
	plan(
		[
			{ name: "read", count: 2 },
			{ name: "bash", count: 1 },
		],
		false,
		3,
	);
	const mixed = [
		{ name: "read", count: 3 },
		{ name: "grep", count: 2 },
		{ name: "todo", op: "view", count: 1 },
		{ name: "todo", op: "add", count: 2 },
		{ name: "bridge", op: "post", count: 3 },
		{ name: "jobs", op: "cancel", count: 4 },
		{ name: "custom_tool", count: 5 },
		{ name: "send", count: 11 },
	];
	for (const hide of [true, false]) plan(mixed, hide);
});

test("R1-3: 2+ collapsed segments merged under by-response -> by-turn aggregate facts/media, keep stable key, and track all spans", () => {
	const pageByResponse = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-r1-3",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 10000, "Audit repo"),
			assistantCallsEntry(
				"m3",
				3,
				10003,
				[{ id: "c3", name: "read", arguments: { path: "b.ts" } }],
				"",
			),
			assistantAnswerEntry("a1", 6, 10006, "Audit complete."),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:m3",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m2",
				first_seq: 1,
				last_seq: 2,
				first_ts: 10001,
				last_ts: 10002,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				action_count: 2,
				failed_count: 0,
				worked_seconds: 1.5,
				complete: true,
				action_buckets: [{ name: "read", count: 2 }],
				media: [{ digest: "img1", media_type: "image/png" }],
				media_count: 1,
			},
			{
				id: collapsedSegmentId("m4"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c3",
				span_start_id: "m4",
				span_end_id: "m5",
				first_seq: 4,
				last_seq: 5,
				first_ts: 10004,
				last_ts: 10005,
				row_count: 3,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				action_count: 3,
				failed_count: 1,
				worked_seconds: 2.5,
				complete: true,
				action_buckets: [{ name: "bash", count: 3 }],
				media: [
					{ digest: "img2", media_type: "image/png" },
					{ digest: "img3", media_type: "image/png" },
				],
				media_count: 2,
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	let state = applyHistoryPage(EMPTY_TRANSCRIPT, pageByResponse, {
		authoritative: true,
	});
	// Locally re-collapse under by-turn (narration m3 becomes hidden inside the single span).
	const planBefore = collapsePlan(buildRows(state.records, []), {
		mode: "by-turn",
	});
	assert.equal(planBefore.runs.length, 1);
	assert.equal(planBefore.runs[0].segments.length, 1);
	const mergedSeg = planBefore.runs[0].segments[0];
	assert.equal(mergedSeg.key, "seg:a1");
	assert.equal(mergedSeg.firstId, "tool:c1");
	assert.equal(mergedSeg.facts.actions, 5);
	assert.equal(mergedSeg.facts.failed, 1);
	assert.equal(mergedSeg.facts.durationS, 4);
	assert.equal(mergedSeg.condensedMediaCount, 3);
	assert.equal(mergedSeg.condensedMedia?.length, 3);
	assert.deepEqual(
		mergedSeg.collapsedSpans?.map((s) => s.spanStartId),
		["m1", "m4"],
	);

	// Hydrate first constituent span m1 -> key & firstId MUST remain stable,
	// facts MUST keep total 5 actions / 4s, and m4 stays in collapsedSpans!
	state = applyHistorySpan(state, "m1", {
		entries: [
			{
				id: "m1",
				ts: 10001,
				journal_seq: 1,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "read",
					content: [{ type: "text", text: "a" }],
					provider_payload: { duration_s: 0.5 },
				},
			},
			{
				id: "m2",
				ts: 10002,
				journal_seq: 2,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c2",
					tool_name: "read",
					content: [{ type: "text", text: "b" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-r1-3",
		journal_order_state: "ready",
	});
	const planMid = collapsePlan(buildRows(state.records, []), {
		mode: "by-turn",
	});
	const segMid = planMid.runs[0].segments[0];
	assert.equal(
		segMid.key,
		"seg:a1",
		"key must stay stable after span 1 hydrates",
	);
	assert.equal(segMid.firstId, "tool:c1");
	assert.equal(segMid.facts.actions, 5);
	assert.equal(segMid.facts.durationS, 4);
	assert.deepEqual(
		segMid.collapsedSpans?.map((s) => s.spanStartId),
		["m4"],
	);

	// Hydrate second constituent span m4 -> all raw, key STILL seg:a1!
	state = applyHistorySpan(state, "m4", {
		entries: [
			{
				id: "m4",
				ts: 10004,
				journal_seq: 4,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c3",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			{
				id: "m4b",
				ts: 10004.5,
				journal_seq: 4.5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c4",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			{
				id: "m5",
				ts: 10005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c5",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "err" }],
					provider_payload: { duration_s: 0.5 },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-r1-3",
		journal_order_state: "ready",
	});
	const planAfter = collapsePlan(buildRows(state.records, []), {
		mode: "by-turn",
	});
	const segAfter = planAfter.runs[0].segments[0];
	assert.equal(segAfter.key, "seg:a1");
	assert.equal(segAfter.firstId, "tool:c1");
	assert.equal(segAfter.facts.actions, 5);
	assert.equal(segAfter.facts.durationS, 4);
	assert.equal(segAfter.collapsedSpan ?? null, null);
});

test("B2: collapsed peer internal episode followed by failed tool rolls failed tool into group while preserving accurate run facts", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b2",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 11000, "Start task"),
			assistantAnswerEntry("a1", 1, 11001, "Done."),
			{
				id: "t_fail",
				ts: 11005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "cfail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 2.0 },
				},
			},
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("p1"),
				run_key: "a1",
				segment_key: "qg:p1",
				first_id: "p1",
				span_start_id: "p1",
				span_end_id: "p3",
				first_seq: 2,
				last_seq: 4,
				first_ts: 11002,
				last_ts: 11004,
				row_count: 3,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				after_answer: true,
				completed: false,
				label_kind: { kind: "peer" },
				action_count: 2,
				failed_count: 0,
				worked_seconds: 3.0,
				complete: true,
				action_buckets: [{ name: "read", count: 2 }],
				internal: {
					receipts: 1,
					first_ts: 11002,
					live: false,
					unsettled: false,
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const state = applyHistoryPage(EMPTY_TRANSCRIPT, page, {
		authoritative: true,
	});
	const rows = buildRows(state.records, []);
	const plan = collapsePlan(rows, { mode: "by-turn" });
	assert.equal(plan.runs.length, 1);
	const run = plan.runs[0];
	const hiddenIds = new Set(run.hidden.map((r) => r.record.id));
	assert.equal(
		hiddenIds.has("tool:cfail"),
		true,
		"failed tool row beside collapsed internal episode rolls up cleanly into the tool group instead of splitting it",
	);
	// Also test pre-answer collapsed internal episode + failed tool to verify run.facts.failed & actions.
	const preAnswerPage = {
		...page,
		entries: [
			userEntry("u1", 0, 11000, "Start task"),
			{
				id: "t_fail",
				ts: 11005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "cfail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 2.0 },
				},
			},
			assistantAnswerEntry("a2", 6, 11006, "Recovered."),
		],
		collapsed_segments: [
			{
				...page.collapsed_segments[0],
				run_key: "a2",
				segment_key: "seg:tool:cfail",
				after_answer: false,
			},
		],
	};
	const preState = applyHistoryPage(EMPTY_TRANSCRIPT, preAnswerPage, {
		authoritative: true,
	});
	const prePlan = collapsePlan(buildRows(preState.records, []), {
		mode: "by-turn",
	});
	const preHidden = new Set(prePlan.runs[0].hidden.map((r) => r.record.id));
	assert.equal(preHidden.has("tool:cfail"), true);
	assert.equal(prePlan.runs[0].facts.failed, 1);
	assert.equal(prePlan.runs[0].facts.actions, 3);
});

test("R1-5 / B1: applyHistorySpan preserves remaining_rows: null cleanly", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b1",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 12000, "Run"),
			assistantAnswerEntry("a1", 5, 12005, "Done"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m4",
				first_seq: 1,
				last_seq: 4,
				first_ts: 12001,
				last_ts: 12004,
				row_count: 4,
				paintable_count: 4,
				saw_work: true,
				is_step: true,
				action_count: 4,
				failed_count: 0,
				worked_seconds: 4,
				complete: true,
				action_buckets: [{ name: "bash", count: 4 }],
			},
		],
		has_more: false,
		cursor_missing: false,
	};
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, page, { authoritative: true });
	state = applyHistorySpan(state, "m1", {
		entries: [
			{
				id: "m1",
				ts: 12001,
				journal_seq: 1,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more_in_span: true,
		next_after_id: "m1",
		remaining_rows: null,
		journal_generation: "gen-b1",
		journal_order_state: "ready",
	});
	const placeholder = state.records.find((r) => r.kind === "collapsed_segment");
	assert.ok(placeholder);
	assert.equal(placeholder.continuationAfterId, "m1");
	assert.equal(placeholder.remainingRows, null);
});

test("R1-8: hydrated-wins skips duplicate placeholders for live settled turns and split hydrated spans", () => {
	// Case A: Live settled turn (never expanded via applyHistorySpan) + reconnect condensed snapshot.
	let liveState = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "message_start",
			message: {
				id: "u1",
				role: "user",
				content: [{ type: "text", text: "Go" }],
			},
		},
		13_000_000,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "read",
			args: { path: "a.ts" },
		},
		13_001_000,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			duration_s: 1,
		},
		13_002_000,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "message_end",
			message: {
				id: "a1",
				role: "assistant",
				content: [{ type: "text", text: "All set" }],
				stop_reason: "stop",
			},
		},
		13_003_000,
	);

	const afterReconnect = applyHistoryPage(liveState, {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-live",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 13000, "Go"),
			assistantAnswerEntry("a1", 3, 13003, "All set"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m2",
				first_seq: 1,
				last_seq: 2,
				first_ts: 13001,
				last_ts: 13002,
				row_count: 2,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				action_buckets: [{ name: "read", count: 1 }],
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	assert.equal(
		afterReconnect.records.some((r) => r.kind === "collapsed_segment"),
		false,
		"live settled turn must not get a duplicate collapsed_segment on reconnect",
	);

	// Case B: Split of already-hydrated wide span m1..m5 into m1..m2 and m4..m5.
	let wide = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-split",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 14000, "Go"),
				assistantAnswerEntry("a1", 6, 14006, "Done"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m5",
					first_seq: 1,
					last_seq: 5,
					first_ts: 14001,
					last_ts: 14005,
					row_count: 5,
					paintable_count: 3,
					saw_work: true,
					is_step: true,
					has_narration_rows: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 2,
					action_buckets: [{ name: "read", count: 2 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	wide = applyHistorySpan(wide, "m1", {
		entries: [
			{
				id: "m1",
				ts: 14001,
				journal_seq: 1,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "read",
					content: [{ type: "text", text: "1" }],
					provider_payload: { duration_s: 1 },
				},
			},
			assistantCallsEntry("m3", 3, 14003, [], "Checking second."),
			{
				id: "m4",
				ts: 14004,
				journal_seq: 4,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c2",
					tool_name: "read",
					content: [{ type: "text", text: "2" }],
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-split",
		journal_order_state: "ready",
	});
	const afterSplitReconnect = applyHistoryPage(wide, {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-split",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 14000, "Go"),
			assistantCallsEntry("m3", 3, 14003, [], "Checking second."),
			assistantAnswerEntry("a1", 6, 14006, "Done"),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:m3",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m2",
				first_seq: 1,
				last_seq: 2,
				first_ts: 14001,
				last_ts: 14002,
				row_count: 2,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				action_buckets: [{ name: "read", count: 1 }],
			},
			{
				id: collapsedSegmentId("m4"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c2",
				span_start_id: "m4",
				span_end_id: "m5",
				first_seq: 4,
				last_seq: 5,
				first_ts: 14004,
				last_ts: 14005,
				row_count: 2,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				action_buckets: [{ name: "read", count: 1 }],
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	assert.equal(
		afterSplitReconnect.records.some((r) => r.kind === "collapsed_segment"),
		false,
		"split reconnect must not re-insert seg-span:m4 when raw rows 4..5 are already resident",
	);
});

test("R1-10: post-terminal quiet-close collapsed_segment + commentary classifies identically to raw rows", () => {
	const rawState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			entries: [
				userEntry("u1", 0, 15000, "Work"),
				assistantAnswerEntry("a1", 1, 15001, "Main answer"),
				{
					id: "k1",
					ts: 15002,
					journal_seq: 2,
					type: "custom",
					payload: {
						custom_type: "completion_attention",
						details: { anchor: "completion-1", kind: "closed" },
					},
				},
				{
					id: "w1",
					ts: 15003,
					journal_seq: 3,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: { text: "wake" },
					},
				},
				{
					id: "nr1",
					ts: 15004,
					journal_seq: 4,
					type: "message",
					payload: {
						role: "tool",
						tool_call_id: "nr1",
						tool_name: "no_reply",
						content: [{ type: "text", text: "" }],
						provider_payload: { details: { quiet: true } },
					},
				},
				assistantAnswerEntry("a2", 5, 15005, "Post-terminal chatter"),
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	const condensedState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-r1-10",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 15000, "Work"),
				assistantAnswerEntry("a1", 1, 15001, "Main answer"),
				{
					id: "k1",
					ts: 15002,
					journal_seq: 2,
					type: "custom",
					payload: {
						custom_type: "completion_attention",
						details: { anchor: "completion-1", kind: "closed" },
					},
				},
				assistantAnswerEntry("a2", 5, 15005, "Post-terminal chatter"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("w1"),
					run_key: "a1",
					segment_key: "seg:w1",
					first_id: "w1",
					span_start_id: "w1",
					span_end_id: "nr1",
					first_seq: 3,
					last_seq: 4,
					first_ts: 15003,
					last_ts: 15004,
					row_count: 2,
					paintable_count: 1,
					saw_work: false,
					is_step: true,
					closes_quietly: true,
					quiet_close_id: "tool:nr1",
					after_answer: true,
					completed: true,
					label_kind: { kind: "wake" },
					action_count: 0,
					failed_count: 0,
					worked_seconds: null,
					action_buckets: [],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	const rawCycles = cyclesOf(rawState.records, paintsSomething);
	const condensedCycles = cyclesOf(condensedState.records, paintsSomething);
	assert.deepEqual(
		condensedCycles.map((c) => ({ class: c.class, why: c.why })),
		rawCycles.map((c) => ({ class: c.class, why: c.why })),
	);
	const rawAnswer = electAnswer(rawState.records, rawCycles, {
		paints: paintsSomething,
		isStatement: isStatementRow,
	});
	const condensedAnswer = electAnswer(condensedState.records, condensedCycles, {
		paints: paintsSomething,
		isStatement: isStatementRow,
	});
	assert.equal(rawState.records[rawAnswer.closeIndex].id, "a1");
	assert.equal(condensedState.records[condensedAnswer.closeIndex].id, "a1");
});

test("B4: quiet-close run key equals quietCloseId before and after hydration", () => {
	const condensed = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b4",
			journal_order_state: "ready",
			entries: [],
			collapsed_segments: [
				{
					id: collapsedSegmentId("p1"),
					run_key: "tool:nr1",
					segment_key: "qg:p1",
					first_id: "p1",
					span_start_id: "p1",
					span_end_id: "nr1",
					first_seq: 0,
					last_seq: 2,
					first_ts: 16000,
					last_ts: 16002,
					row_count: 3,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					closes_quietly: true,
					quiet_close_id: "tool:nr1",
					completed: true,
					label_kind: { kind: "peer" },
					action_count: 1,
					failed_count: 0,
					worked_seconds: 1,
					action_buckets: [{ name: "read", count: 1 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	const runsBefore = runsOf(buildRows(condensed.records, []));
	assert.equal(runsBefore.length, 1);
	assert.equal(runsBefore[0].key, "tool:nr1");

	const hydrated = applyHistorySpan(condensed, "p1", {
		entries: [
			{
				id: "p1",
				ts: 16000,
				journal_seq: 0,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "peer_message",
					details: { body: "ping", sender: { conversationName: "ops" } },
				},
			},
			{
				id: "t1",
				ts: 16001,
				journal_seq: 1,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "read",
					content: [{ type: "text", text: "ok" }],
					provider_payload: { duration_s: 1 },
				},
			},
			{
				id: "nr1",
				ts: 16002,
				journal_seq: 2,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "nr1",
					tool_name: "no_reply",
					content: [{ type: "text", text: "" }],
					provider_payload: { details: { quiet: true } },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
		journal_generation: "gen-b4",
		journal_order_state: "ready",
	});
	const runsAfter = runsOf(buildRows(hydrated.records, []));
	assert.equal(runsAfter.length, 1);
	assert.equal(runsAfter[0].key, "tool:nr1");
});

test("B5: multi-segment run sums unclamped workedSeconds (0.4s + 2.7s = 3.1s) in run.facts.durationS", () => {
	const state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b5",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 17000, "Check"),
				assistantCallsEntry(
					"nar2",
					2,
					17002,
					[{ id: "c2", name: "bash", arguments: {} }],
					"Checked files, running command next.",
				),
				assistantAnswerEntry("a1", 4, 17004, "Checked"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:nar2",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m1",
					first_seq: 1,
					last_seq: 1,
					first_ts: 17001,
					last_ts: 17001,
					row_count: 1,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 0.4,
					complete: true,
					action_buckets: [{ name: "read", count: 1 }],
				},
				{
					id: collapsedSegmentId("m3"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c2",
					span_start_id: "m3",
					span_end_id: "m3",
					first_seq: 3,
					last_seq: 3,
					first_ts: 17003,
					last_ts: 17003,
					row_count: 1,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 2.7,
					complete: true,
					action_buckets: [{ name: "bash", count: 1 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	const plan = collapsePlan(buildRows(state.records, []), {
		mode: "by-turn",
	});
	assert.equal(plan.runs.length, 1);
	assert.equal(plan.runs[0].segments.length, 2);
	assert.equal(
		plan.runs[0].segments[0].facts.durationS,
		null,
		"individual 0.4s bar stays clamped under 1s display floor",
	);
	assert.equal(plan.runs[0].segments[1].facts.durationS, 2.7);
	assert.ok(
		Math.abs((plan.runs[0].facts.durationS ?? 0) - 3.1) < 1e-9,
		`expected run.facts.durationS to be 3.1, got ${plan.runs[0].facts.durationS}`,
	);
});

test("R1-12: openFrameCoversHeld enforces strict ts > firstMs at leading page head when has_more is true", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		entries: [assistantAnswerEntry("a1", 2, 18005, "Done")],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m1",
				first_seq: 1,
				last_seq: 1,
				first_ts: 18000,
				last_ts: 18004,
				row_count: 1,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 2,
				action_buckets: [{ name: "read", count: 1 }],
			},
		],
		has_more: true,
		cursor_missing: false,
	};
	assert.equal(
		openFrameCoversHeld(
			page,
			new Map([["held-at-cut", 18000 * 1000]]),
			new Set(),
		),
		false,
		"held row sitting on exact leading boundary (firstMs === startMs) with has_more must not claim coverage",
	);
	assert.equal(
		openFrameCoversHeld(
			page,
			new Map([["held-strictly-inside", 18001 * 1000]]),
			new Set(),
		),
		true,
	);
});

/* ---------------- Mounted JSDOM UI / UX / Hook regression tests ---------------- */

function createDomEnv() {
	const dom = new JSDOM("<!doctype html><html><body></body></html>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const rafQueue = [];
	const originals = new Map();
	/*
	 * jsdom lays nothing out, so nothing resizes by itself. The transcript keeps
	 * a tail follower on a top-down scroller from the `ResizeObserver` on its
	 * content column; `deliverResize` is the renderer's notification that the
	 * extent moved (after layout, before paint). Observers are only recorded:
	 * a test that never delivers sees the inert observer it always had.
	 */
	const resizeObservers = new Set();
	class RecordingResizeObserver {
		constructor(callback) {
			this.callback = callback;
			this.targets = new Set();
		}
		observe(target) {
			this.targets.add(target);
			resizeObservers.add(this);
		}
		unobserve(target) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
			resizeObservers.delete(this);
		}
	}
	const deliverResize = async (scroller) => {
		const content = scroller.querySelector("[data-lo-transcript-content]");
		assert.ok(content, "the transcript's content column is mounted");
		await act(async () => {
			for (const observer of [...resizeObservers])
				if (observer.targets.has(content))
					observer.callback([{ target: content }], observer);
		});
	};
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Node: window.Node,
		Element: window.Element,
		SVGElement: window.SVGElement,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		FocusEvent: window.FocusEvent,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		localStorage: window.localStorage,
		navigator: window.navigator,
		getComputedStyle: window.getComputedStyle.bind(window),
		requestAnimationFrame: (cb) => {
			rafQueue.push(cb);
			return rafQueue.length;
		},
		cancelAnimationFrame: () => {},
		IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: RecordingResizeObserver,
		MutationObserver: window.MutationObserver,
		NodeFilter: window.NodeFilter,
		HTMLInputElement: window.HTMLInputElement,
		IntersectionObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		},
		matchMedia: () => ({
			matches: true,
			media: "",
			onchange: null,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
			dispatchEvent: () => false,
		}),
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	window.matchMedia = shims.matchMedia;
	window.requestAnimationFrame = shims.requestAnimationFrame;
	window.cancelAnimationFrame = shims.cancelAnimationFrame;
	window.Element.prototype.scrollIntoView = () => {};
	const flushRaf = async () => {
		let guard = 0;
		while (rafQueue.length > 0 && guard < 20) {
			guard += 1;
			const batch = rafQueue.splice(0);
			await act(async () => {
				for (const cb of batch) cb(Date.now());
			});
		}
	};
	const teardown = () => {
		dom.window.close();
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	};
	return { dom, window, flushRaf, teardown, deliverResize };
}

test("a mounted align walk stops when its missing opener arrives, without forgetting the run", async (t) => {
	const env = createDomEnv();
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.body.appendChild(
		env.window.document.createElement("div"),
	);
	// React installs the actual inner scroller in this ref. Give it a full
	// viewport at the tail before any layout effect can ask for backfill.
	let scroller;
	const containerRef = {
		get current() {
			return scroller;
		},
		set current(node) {
			scroller = node;
			if (node)
				Object.defineProperties(node, {
					clientHeight: { value: 483, configurable: true },
					scrollHeight: { value: 2307, configurable: true },
				});
		},
	};
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		env.teardown();
	});
	const asks = [];
	const onLoadOlder = () => new Promise((resolve) => asks.push(resolve));
	const paint = async (
		transcript,
		loadingOlder = false,
		conversationId = SID,
	) => {
		await act(async () =>
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						frontend: null,
						transcript,
						conversationId,
						pagingSessionId: conversationId,
						gate: null,
						waiting: false,
						loadingOlder,
						onLoadOlder,
						containerRef,
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
					}),
				),
			),
		);
	};
	const cut = sparseAnswer();
	const whole = withOpeningUser(cut);
	await paint(cut);
	assert.equal(asks.length, 1);
	await paint(cut, true);
	await act(async () => asks[0](true));
	await paint(whole);
	assert.equal(
		asks.length,
		1,
		"more history is not a reason to keep aligning a complete run",
	);
	assert.ok(container.textContent.includes("Go"));
	await paint(cut);
	assert.equal(
		asks.length,
		2,
		"the same cut can still spend its remaining budget",
	);
	await paint(cut, true);
	await act(async () => asks[1](false));
	await paint(whole);
	await paint(cut);
	assert.equal(
		asks.length,
		2,
		"a failed cut stays halted across a whole interval",
	);
	const later = sparseAnswer("later");
	await paint(later);
	assert.equal(asks.length, 3, "a different cut has its own budget");
	await paint(later, true);
	await act(async () => asks[2](true));
	// An input just before the page lands must not buy a clock-only wake for
	// a now-complete bar. A genuinely cut bar still arms one during debounce.
	const now = performance.now();
	t.mock.method(performance, "now", () => now);
	containerRef.current.dispatchEvent(
		new env.window.WheelEvent("wheel", { deltaY: 1 }),
	);
	const schedule = env.window.setTimeout.bind(env.window);
	const cancel = env.window.clearTimeout.bind(env.window);
	let wakes = 0;
	t.mock.method(env.window, "setTimeout", (callback, delay, ...args) => {
		if (delay !== SETTLE_MS) return schedule(callback, delay, ...args);
		wakes++;
		return -1;
	});
	t.mock.method(env.window, "clearTimeout", (id) => {
		if (id === -1) wakes--;
		else cancel(id);
	});
	await paint(withOpeningUser(later));
	assert.equal(wakes, 0);
	await paint(later);
	assert.equal(wakes, 1);
	assert.equal(asks.length, 3);
	await paint(cut, false, "abcdef012346");
	assert.equal(wakes, 0, "switch cancels the prior cut's pending wake");
	assert.equal(
		asks.length,
		4,
		"another conversation does not inherit debounce or failure",
	);
	await act(async () => asks[3](false));
});

test("U1-1 & R1-3 mounted DOM: TranscriptEntrySlot and TurnSummary nodes + focus stay identical across fast, chunked, and merged 2-span expand", async (t) => {
	const env = createDomEnv();
	__resetTurnCollapseOpen();
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		env.teardown();
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	const initialState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-u1-1",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 20000, "Inspect"),
				assistantCallsEntry(
					"m3",
					3,
					20003,
					[{ id: "c3", name: "bash", arguments: {} }],
					"",
				),
				assistantAnswerEntry("a1", 6, 20006, "Finished."),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:m3",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m2",
					first_seq: 1,
					last_seq: 2,
					first_ts: 20001,
					last_ts: 20002,
					row_count: 2,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 2,
					complete: true,
					action_buckets: [{ name: "read", count: 2 }],
				},
				{
					id: collapsedSegmentId("m4"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c3",
					span_start_id: "m4",
					span_end_id: "m5",
					first_seq: 4,
					last_seq: 5,
					first_ts: 20004,
					last_ts: 20005,
					row_count: 1,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 1,
					complete: true,
					action_buckets: [{ name: "bash", count: 1 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	const expandedCalls = [];
	function Harness() {
		const [transcript, setTranscript] = useState(initialState);
		const onExpandSpan = async (spanStartId, spanEndId, afterId) => {
			expandedCalls.push({ spanStartId, spanEndId, afterId });
			await Promise.resolve();
			if (spanStartId === "m1" && !afterId) {
				const chunk1 = {
					entries: [
						{
							id: "m1",
							ts: 20001,
							journal_seq: 1,
							type: "message",
							payload: {
								role: "tool",
								tool_call_id: "c1",
								tool_name: "read",
								content: [{ type: "text", text: "chunk1" }],
								provider_payload: { duration_s: 1 },
							},
						},
					],
					has_more_in_span: true,
					next_after_id: "m1",
					remaining_rows: 1,
					journal_generation: "gen-u1-1",
					journal_order_state: "ready",
				};
				setTranscript((prev) => applyHistorySpan(prev, "m1", chunk1));
				return chunk1;
			}
			if (spanStartId === "m1" && afterId === "m1") {
				const chunk2 = {
					entries: [
						{
							id: "m2",
							ts: 20002,
							journal_seq: 2,
							type: "message",
							payload: {
								role: "tool",
								tool_call_id: "c2",
								tool_name: "read",
								content: [{ type: "text", text: "chunk2" }],
								provider_payload: { duration_s: 1 },
							},
						},
					],
					has_more_in_span: false,
					next_after_id: null,
					remaining_rows: 0,
					journal_generation: "gen-u1-1",
					journal_order_state: "ready",
				};
				setTranscript((prev) => applyHistorySpan(prev, "m1", chunk2));
				return chunk2;
			}
			if (spanStartId === "m4") {
				const page4 = {
					entries: [
						{
							id: "m4",
							ts: 20004,
							journal_seq: 4,
							type: "message",
							payload: {
								role: "tool",
								tool_call_id: "c3",
								tool_name: "bash",
								content: [{ type: "text", text: "span2" }],
								provider_payload: { duration_s: 1 },
							},
						},
					],
					has_more_in_span: false,
					next_after_id: null,
					remaining_rows: 0,
					journal_generation: "gen-u1-1",
					journal_order_state: "ready",
				};
				setTranscript((prev) => applyHistorySpan(prev, "m4", page4));
				return page4;
			}
			return null;
		};
		return h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: null,
				transcript,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				onExpandSpan,
				containerRef: { current: container },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);
	}
	await act(async () => {
		root.render(h(Harness));
	});

	const barBefore = container.querySelector("[data-turn-summary]");
	assert.ok(barBefore);
	const slotBefore = barBefore.closest("[data-lo-entry-key]");
	assert.ok(slotBefore);
	assert.equal(slotBefore.getAttribute("data-lo-entry-key"), "tool:c1");
	const toggleBefore = barBefore.querySelector("button[aria-expanded]");
	assert.ok(toggleBefore);
	toggleBefore.focus();
	assert.equal(env.window.document.activeElement, toggleBefore);

	// Click bar toggle -> expands BOTH m1 (chunk 1) and m4!
	await act(async () => {
		toggleBefore.click();
	});
	await env.flushRaf();

	const barAfterChunk1 = container.querySelector("[data-turn-summary]");
	const slotAfterChunk1 = barAfterChunk1?.closest("[data-lo-entry-key]");
	assert.equal(
		slotAfterChunk1 === slotBefore,
		true,
		"TranscriptEntrySlot DOM node must NOT remount on lazy expand (U1-1)",
	);
	assert.equal(
		barAfterChunk1 === barBefore,
		true,
		"TurnSummary DOM node must NOT remount on lazy expand (U1-1)",
	);
	assert.equal(
		toggleBefore.getAttribute("aria-expanded"),
		"true",
		"merged bar must stay open without snapping shut (R1-3)",
	);
	assert.equal(
		env.window.document.activeElement,
		toggleBefore,
		"keyboard focus must remain on TurnSummary toggle button after chunked expand (U1-1)",
	);
	assert.deepEqual(
		expandedCalls.map((c) => c.spanStartId).sort(),
		["m1", "m4"],
		"opening a merged bar must expand ALL constituent unhydrated spans (R1-3)",
	);

	// Click "Show 1 more step" while focused -> completes final chunk and transfers
	// focus off document.body cleanly (U1-2) while keeping slot & bar nodes identical!
	const moreBtn = container.querySelector("[data-condensed-span-more]");
	assert.ok(
		moreBtn,
		"Show N more steps button must render for chunk 1 continuation",
	);
	moreBtn.focus();
	assert.equal(env.window.document.activeElement, moreBtn);
	await act(async () => {
		moreBtn.click();
	});
	await env.flushRaf();

	assert.equal(
		container.querySelector("[data-turn-summary]") === barBefore,
		true,
		"TurnSummary DOM node stays identical after final chunk completes",
	);
	assert.equal(
		container
			.querySelector("[data-turn-summary]")
			?.closest("[data-lo-entry-key]") === slotBefore,
		true,
		"TranscriptEntrySlot DOM node stays identical after final chunk completes",
	);
	assert.notEqual(
		env.window.document.activeElement,
		env.window.document.body,
		"final chunk completion must transfer focus cleanly off document.body (U1-2)",
	);
});

test("D1-1/D1-2/D1-3/U1-2/U1-4/B1: TurnSummary spanExpansion uses shared Button/Spinner/CircleAlert, persistent output live region, keeps pressed buttons mounted & focused, and handles remainingRows: null", async (t) => {
	const env = createDomEnv();
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		env.teardown();
	});

	let retryCalls = 0;
	let moreCalls = 0;
	const renderSummary = async (spanExpansion, children = null) => {
		await act(async () => {
			root.render(
				h(
					TurnSummary,
					{
						recordIds: ["u1", "tool:c1", "a1"],
						segmentIds: ["seg-span:m1", "tool:c1"],
						anchorRecordId: "tool:c1",
						durationS: 4,
						actionCount: 3,
						title: "Read 3 files",
						open: true,
						onOpenChange: () => {},
						spanExpansion,
					},
					children,
				),
			);
		});
	};

	// 1. Error state: persistent <output>, danger text + CircleAlert, ghost/sm <Button> in px-1 flex-wrap row.
	await renderSummary({
		loading: false,
		error: true,
		onRetry: () => {
			retryCalls += 1;
		},
	});
	const outputNode = container.querySelector("output");
	assert.ok(
		outputNode,
		"persistent polite <output> live region must mount (U1-4)",
	);
	assert.equal(outputNode.textContent, "Couldn't load these steps");
	const errorWrap = container.querySelector("[data-condensed-span-error]");
	assert.ok(errorWrap);
	assert.doesNotMatch(
		errorWrap.className,
		PX_1_RE,
		"no extra px-1 so action controls align with hydrated tool rows inside the rail (D4)",
	);
	assert.match(errorWrap.className, FLEX_WRAP_RE);
	assert.ok(errorWrap.querySelector(".text-danger"));
	assert.ok(errorWrap.querySelector("svg"));
	const retryBtn = container.querySelector("[data-condensed-span-retry]");
	assert.ok(retryBtn);
	assert.match(
		retryBtn.className,
		H_7_RE,
		"uses shared Button size='sm' (28px)",
	);
	assert.match(retryBtn.className, ROUNDED_SM_RE);
	retryBtn.focus();
	assert.equal(env.window.document.activeElement, retryBtn);

	// 2. Retrying state: SAME <button> & <output> DOM nodes stay mounted, aria-disabled + aria-busy + click guard!
	await renderSummary({
		loading: false,
		retrying: true,
		error: false,
		onRetry: () => {
			retryCalls += 1;
		},
	});
	assert.equal(
		container.querySelector("output"),
		outputNode,
		"same <output> DOM node persists across transitions (U1-4)",
	);
	assert.equal(outputNode.textContent, "Loading steps…");
	const retryingBtn = container.querySelector("[data-condensed-span-retry]");
	assert.equal(
		retryingBtn,
		retryBtn,
		"Retry button DOM node must stay mounted while retrying (U1-2)",
	);
	assert.equal(retryingBtn.getAttribute("aria-disabled"), "true");
	assert.equal(retryingBtn.getAttribute("aria-busy"), "true");
	assert.equal(env.window.document.activeElement, retryingBtn);
	await act(async () => {
		retryingBtn.click();
	});
	assert.equal(retryCalls, 0, "busy Retry button must guard duplicate clicks");

	// 3. B1: has_more_in_span with remainingRows: null still renders Show 1 more step!
	await renderSummary({
		loading: false,
		error: false,
		onRetry: () => {},
		continuationAfterId: "m1",
		remainingRows: null,
		onLoadMore: () => {
			moreCalls += 1;
		},
	});
	const moreBtn = container.querySelector("[data-condensed-span-more]");
	assert.ok(
		moreBtn,
		"continuationAfterId gates Load More even when remainingRows is null (B1)",
	);
	assert.equal(moreBtn.textContent, "Show 1 more step");
	moreBtn.focus();

	// 4. Loading more state: SAME <button> stays mounted, aria-disabled + aria-busy + click guard!
	await renderSummary({
		loading: false,
		loadingMore: true,
		error: false,
		onRetry: () => {},
		continuationAfterId: "m1",
		remainingRows: null,
		onLoadMore: () => {
			moreCalls += 1;
		},
	});
	assert.equal(
		container.querySelector("[data-condensed-span-more]"),
		moreBtn,
		"Show N more steps button must stay mounted while loading next chunk (U1-2)",
	);
	assert.equal(moreBtn.getAttribute("aria-disabled"), "true");
	assert.equal(moreBtn.getAttribute("aria-busy"), "true");
	assert.equal(env.window.document.activeElement, moreBtn);
	await act(async () => {
		moreBtn.click();
	});
	assert.equal(
		moreCalls,
		0,
		"busy Load More button must guard duplicate clicks",
	);

	// 5. Final chunk completes (spanExpansion -> null): focus transfers cleanly to newly appended row!
	await renderSummary(
		null,
		h(
			"div",
			{ "data-record-id": "tool:c2" },
			h("button", { type: "button", id: "hydrated-row-btn" }, "Read file"),
		),
	);
	assert.equal(
		env.window.document.activeElement?.id,
		"hydrated-row-btn",
		"focus transfers cleanly to newly hydrated row when final continuation button unmounts (U1-2)",
	);
});

for (const reading of ["answer", "retained tool", "pinned tail"]) {
	test(`remembered disclosure preserves the ${reading} at reply, not the unpressed bar`, async (t) => {
		const env = createDomEnv();
		__resetTurnCollapseOpen();
		writeRunExpanded(SID, "seg:a", true);
		const { createRoot } = await import("react-dom/client");
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, gcTime: 0 } },
		});
		t.after(async () => {
			await act(async () => root.unmount());
			client.clear();
			__resetTurnCollapseOpen();
			env.teardown();
		});
		const initial = applyHistoryPage(withOpeningUser(sparseAnswer()), {
			entries: [toolResultEntry("held", 3, 3.5, "held", "read")],
			has_more: false,
			cursor_missing: false,
		});
		const wait = Promise.withResolvers();
		const ref = { current: null };
		let requests = 0;
		function Pane() {
			const [transcript, setTranscript] = useState(initial);
			return h(CanonicalTranscript, {
				conversationId: SID,
				pagingSessionId: SID,
				transcript,
				containerRef: ref,
				frontend: null,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
				onExpandSpan: async (start, _end, _after, beforeCommit) => {
					requests++;
					const chunk = await wait.promise;
					beforeCommit?.();
					setTranscript((state) => applyHistorySpan(state, start, chunk));
					return chunk;
				},
			});
		}
		await act(async () =>
			root.render(h(QueryClientProvider, { client }, h(Pane))),
		);
		assert.equal(requests, 1);
		// Top-down flow: the bar is the first thing in the column and the answer
		// follows it, so children arriving in the bar push everything after them
		// down at a fixed offset - the answer by all of it (the new read and the
		// More control), the retained read only by the row that landed above it.
		const region = ref.current;
		const summary = () => region.querySelector("[data-turn-summary]");
		const tool = () =>
			region.querySelector(
				'[data-record-id="tool:held"]:not([data-turn-summary])',
			);
		const answer = () => region.querySelector('[data-record-id="a"]');
		const rect = (top, height) => ({
			top,
			bottom: top + height,
			height,
			width: 420,
		});
		const proto = env.window.HTMLElement.prototype;
		const original = proto.getBoundingClientRect;
		const more = () =>
			region.querySelector("[data-condensed-span-more]") ? 34 : 0;
		const barHeight = () =>
			32 +
			region.querySelectorAll(
				'[data-record-id^="tool:"]:not([data-turn-summary])',
			).length *
				24 +
			more();
		// A 483px pane over the bar and a 737px answer: the tail is the offset
		// that puts the answer's last 483px on screen, and it moves with the bar.
		const tail = () => barHeight() + 737 - 483;
		Object.defineProperties(region, {
			clientHeight: { configurable: true, get: () => 483 },
			scrollHeight: { configurable: true, get: () => barHeight() + 737 },
		});
		t.mock.method(proto, "getBoundingClientRect", function () {
			if (this === region) return rect(0, 483);
			const height = barHeight();
			const bottom = height - region.scrollTop;
			if (this === summary()) return rect(bottom - height, height);
			if (this.matches("button[aria-expanded]"))
				return rect(bottom - height, 32);
			if (this === answer()) return rect(bottom, 737);
			if (this === tool()) return rect(bottom - 24 - more(), 24);
			return original.call(this);
		});
		// The pane opened pinned; the browser has it on the tail.
		await env.deliverResize(region);
		assert.equal(region.scrollTop, tail());
		if (reading !== "pinned tail") {
			// The reader leaves the tail by their own wheel, 247px - and, for the
			// retained read, one row more while the automatic request is
			// outstanding.
			const away = reading === "retained tool" ? 247 + 24 : 247;
			await act(async () => {
				region.dispatchEvent(
					new env.window.WheelEvent("wheel", { deltaY: -away, bubbles: true }),
				);
				region.scrollTop = tail() - away;
				region.dispatchEvent(new env.window.Event("scroll"));
			});
		}
		const target = reading === "answer" ? answer : tool;
		// A follower's place is the tail itself; a reader's is their row.
		const position = () =>
			reading === "pinned tail"
				? tail() - region.scrollTop
				: target().getBoundingClientRect().top;
		const atReply = position();
		assert.equal(atReply, reading === "pinned tail" ? 0 : -7);
		const barTop = summary().getBoundingClientRect().top;
		await act(async () =>
			wait.resolve({
				entries: [toolResultEntry("m", 1, 2, "c", "read")],
				has_more_in_span: true,
				next_after_id: "m",
				remaining_rows: 1,
			}),
		);
		assert.ok(region.querySelector("[data-condensed-span-more]"));
		// The bar grew under a follower: the observer carries them to the tail.
		// A reader away from it was put back on their row in the commit itself.
		if (reading === "pinned tail") await env.deliverResize(region);
		assert.equal(position(), atReply);
		assert.ok(summary().getBoundingClientRect().top < barTop);
		assert.equal(requests, 1);
	});
}

test("U1-3: pre-opened condensed bar auto-hydrates on mount and Find/Jump expand failure records error + Retry", async (t) => {
	const env = createDomEnv();
	__resetTurnCollapseOpen();
	// Pre-open the bar in turn-collapse-open.ts before mount (simulating revisit after paint-cache trim).
	writeRunExpanded(SID, "seg:a1", true);

	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		env.teardown();
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	const state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-u1-3",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 21000, "Go"),
				assistantAnswerEntry("a1", 3, 21003, "Done"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m2",
					first_seq: 1,
					last_seq: 2,
					first_ts: 21001,
					last_ts: 21002,
					row_count: 2,
					paintable_count: 2,
					saw_work: true,
					is_step: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 2,
					complete: true,
					action_buckets: [{ name: "read", count: 2 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	const expandCalls = [];
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: { session_id: SID },
					attachmentScope: { sessionId: SID },
					transcript: state,
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: async () => false,
					onExpandSpan: async (fromId, toId) => {
						expandCalls.push({ fromId, toId });
						throw new Error("simulated span fetch failure");
					},
					containerRef: { current: container },
					isSmallView: false,
					status: "live",
					failure: null,
					awaitingHydration: false,
					onReconnect: () => {},
				}),
			),
		);
	});
	await act(async () => {
		await Promise.resolve();
	});
	assert.equal(
		expandCalls.length,
		1,
		"already-open condensed bar must auto-hydrate once on mount without retry loop (U1-3)",
	);
	assert.ok(
		container.querySelector("[data-condensed-span-error]"),
		"failed auto-hydrate renders inline error + Retry instead of blank space",
	);
});

test("R1-6 & R1-7: useCanonicalSession reloads condensed history on hideCrossSession toggle and supports aroundId jump fallback", async (t) => {
	const env = createDomEnv();
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		env.teardown();
	});

	const requests = [];
	let emitStream = null;
	env.window.api = {
		desktop: {
			request: async (req) => {
				requests.push(req);
				if (req.op === "sessions.history" && req.aroundId === "m3") {
					return {
						status: 200,
						body: {
							result: {
								condensed: true,
								condensed_state: "indexed",
								journal_generation: "gen-hook",
								journal_order_state: "ready",
								entries: [
									userEntry("u1", 0, 22000, "Go"),
									assistantCallsEntry(
										"m3",
										2,
										22002,
										[],
										"Buried interior row",
									),
									assistantAnswerEntry("a1", 4, 22004, "Done"),
								],
								collapsed_segments: [],
								has_more: false,
								cursor_missing: false,
							},
						},
					};
				}
				if (req.op === "sessions.history") {
					return {
						status: 200,
						body: {
							result: {
								condensed: true,
								condensed_state: "indexed",
								journal_generation: "gen-hook",
								journal_order_state: "ready",
								entries: [
									userEntry("u1", 0, 22000, "Go"),
									{
										id: "p_restored",
										ts: 22001,
										journal_seq: 1,
										type: "message",
										payload: {
											kind: "custom",
											custom_type: "peer_message",
											details: {
												body: "restored peer",
												sender: { conversationName: "worker" },
											},
										},
									},
									assistantAnswerEntry("a1", 4, 22004, "Done"),
								],
								collapsed_segments: [
									{
										id: collapsedSegmentId("m1"),
										run_key: "a1",
										segment_key: "seg:a1",
										first_id: "tool:c1",
										span_start_id: "m1",
										span_end_id: "m3",
										first_seq: 2,
										last_seq: 3,
										first_ts: 22002,
										last_ts: 22003,
										row_count: 2,
										paintable_count: 2,
										saw_work: true,
										is_step: true,
										action_count: 2,
										failed_count: 0,
										worked_seconds: 2,
										action_buckets: [{ name: "read", count: 2 }],
									},
								],
								has_more: false,
								cursor_missing: false,
							},
						},
					};
				}
				return { status: 200, body: { result: {} } };
			},
			stream: {
				subscribe: (_args, listener) => {
					emitStream = listener;
					return { dispose() {} };
				},
			},
		},
	};

	let handle = null;
	function Harness({ hideCrossSession }) {
		handle = useCanonicalSessionStream(SID, true, true, SID, {
			openFrame: true,
			condensedHistory: true,
			displayMode: "by-turn",
			hideCrossSession,
			journalOrder: true,
		});
		return null;
	}

	await act(async () => {
		root.render(h(Harness, { hideCrossSession: true }));
	});
	// Deliver initial condensed snapshot (with hideCrossSession: true).
	await act(async () => {
		emitStream?.({
			kind: "data",
			data: JSON.stringify({
				session_id: SID,
				epoch: "ep-hook",
				seq: 1,
				type: "snapshot",
				payload: {
					frontend: {
						epoch: "ep-hook",
						sequence: 1,
						snapshot: { pending_gate: null },
					},
					history: {
						condensed: true,
						condensed_state: "indexed",
						journal_generation: "gen-hook",
						journal_order_state: "ready",
						entries: [
							userEntry("u1", 0, 22000, "Go"),
							assistantAnswerEntry("a1", 4, 22004, "Done"),
						],
						collapsed_segments: [
							{
								id: collapsedSegmentId("m1"),
								run_key: "a1",
								segment_key: "seg:a1",
								first_id: "tool:c1",
								span_start_id: "m1",
								span_end_id: "m3",
								first_seq: 2,
								last_seq: 3,
								first_ts: 22002,
								last_ts: 22003,
								row_count: 2,
								paintable_count: 2,
								saw_work: true,
								is_step: true,
								action_count: 2,
								failed_count: 0,
								worked_seconds: 2,
								action_buckets: [{ name: "read", count: 2 }],
							},
						],
						has_more: false,
						cursor_missing: false,
					},
					cold: false,
				},
			}),
		});
	});
	await env.flushRaf();

	// R1-6: Toggle hideCrossSession true -> false in condensed mode triggers condensed reload!
	const beforeToggleCount = requests.filter(
		(r) => r.op === "sessions.history",
	).length;
	await act(async () => {
		root.render(h(Harness, { hideCrossSession: false }));
	});
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
	const historyReqs = requests.filter((r) => r.op === "sessions.history");
	assert.equal(
		historyReqs.length,
		beforeToggleCount + 1,
		"toggling hideCrossSession true -> false in condensed mode must trigger a condensed reload (R1-6)",
	);
	assert.equal(historyReqs.at(-1).condensed, true);
	assert.equal(historyReqs.at(-1).hideCrossSession, undefined);
	assert.equal(
		handle.transcript.records.some((r) => r.id === "p_restored"),
		true,
		"reloaded peer entry is merged into transcript",
	);

	// R1-7: loadAround('m3') sends sessions.history with aroundId + condensed: true and splices buried interior row!
	let loadedAround = false;
	await act(async () => {
		loadedAround = await handle.loadAround("m3");
	});
	assert.equal(loadedAround, true);
	const aroundReq = requests.find((r) => r.aroundId === "m3");
	assert.ok(
		aroundReq,
		"loadAround dispatches sessions.history with aroundId (R1-7)",
	);
	assert.equal(aroundReq.condensed, true);
	assert.equal(
		handle.transcript.records.some((r) => r.id === "m3"),
		true,
		"buried interior row m3 is spliced into transcript",
	);
	assert.equal(
		handle.transcript.records.some((r) => r.id === collapsedSegmentId("m1")),
		false,
		"overlapped placeholder is removed when aroundId pre-expands its span",
	);
});

test("R1-7 & U1-3 mounted CanonicalTranscript: jumpTo uses onLoadAround fallback for buried interior row and records error on expandCoveringCollapsedSpan reject", async (t) => {
	const env = createDomEnv();
	__resetTurnCollapseOpen();
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		env.teardown();
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	const initialState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-jump",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, 23000, "Go"),
				assistantAnswerEntry("a1", 4, 23004, "Done"),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("m1"),
					run_key: "a1",
					segment_key: "seg:a1",
					first_id: "tool:c1",
					span_start_id: "m1",
					span_end_id: "m3",
					first_seq: 1,
					last_seq: 3,
					first_ts: 23001,
					last_ts: 23003,
					row_count: 3,
					paintable_count: 3,
					saw_work: true,
					is_step: true,
					action_count: 2,
					failed_count: 0,
					worked_seconds: 2,
					complete: true,
					action_buckets: [{ name: "read", count: 2 }],
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);

	const aroundIds = [];
	let rejectExpand = false;
	function JumpHarness() {
		const [transcript, setTranscript] = useState(initialState);
		const onLoadAround = async (id) => {
			aroundIds.push(id);
			await Promise.resolve();
			setTranscript((prev) =>
				applyHistoryPage(
					prev,
					{
						condensed: true,
						condensed_state: "indexed",
						journal_generation: "gen-jump",
						journal_order_state: "ready",
						entries: [
							userEntry("u1", 0, 23000, "Go"),
							assistantCallsEntry("m2", 2, 23002, [], "Buried interior match"),
							assistantAnswerEntry("a1", 4, 23004, "Done"),
						],
						collapsed_segments: [],
						has_more: false,
						cursor_missing: false,
					},
					{ keepPaging: true },
				),
			);
			return true;
		};
		const onExpandSpan = async () => {
			if (rejectExpand) throw new Error("expand failed");
			return null;
		};
		return h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: SID },
				attachmentScope: { sessionId: SID },
				transcript,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				onExpandSpan,
				onLoadAround,
				containerRef: { current: container },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);
	}

	await act(async () => {
		root.render(h(JumpHarness));
	});

	// First test U1-3: jump targeting boundary id "tool:c1" when onExpandSpan rejects -> records error!
	rejectExpand = true;
	await act(async () => {
		useVoiceStore.setState({
			reveal: { sessionId: SID, messageId: "tool:c1", nonce: 1 },
		});
	});
	await env.flushRaf();
	assert.ok(
		container.querySelector("[data-condensed-span-error]"),
		"rejected expandCoveringCollapsedSpan during jump must record error + Retry (U1-3)",
	);

	// Now test R1-7: jump targeting buried interior id "m2" -> triggers onLoadAround("m2") and lands on m2!
	rejectExpand = false;
	await act(async () => {
		useVoiceStore.setState({
			reveal: { sessionId: SID, messageId: "m2", nonce: 2 },
		});
	});
	await env.flushRaf();
	await act(async () => {
		await Promise.resolve();
	});
	await env.flushRaf();
	assert.deepEqual(aroundIds, ["m2"]);
	assert.ok(
		container.querySelector('[data-record-id="m2"]'),
		"buried interior row m2 is mounted and reachable after aroundId jump fallback (R1-7)",
	);
	useVoiceStore.setState({ reveal: null });
});

test("B2-residual: single-receipt peer turn (internal=null, has_internal_origin=true) keeps generate_image inline between 2 bars", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b2-res-single",
		journal_order_state: "ready",
		entries: [
			{
				id: "img1",
				ts: 12004,
				journal_seq: 4,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "img1",
					tool_name: "generate_image",
					is_error: false,
					content: [
						{ type: "text", text: "Generated image." },
						{ type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" },
					],
					provider_payload: { duration_s: 1.5 },
				},
			},
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("p1"),
				run_key: "p1",
				segment_key: "seg:tool:img1",
				first_id: "p1",
				span_start_id: "p1",
				span_end_id: "p3",
				first_seq: 1,
				last_seq: 3,
				first_ts: 12001,
				last_ts: 12003,
				row_count: 3,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				after_answer: false,
				completed: false,
				carries_turn_head: true,
				label_kind: { kind: "peer" },
				action_count: 2,
				failed_count: 0,
				worked_seconds: 2.0,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				internal: null,
				has_internal_origin: true,
				exits_receipt_context: true,
			},
			{
				id: collapsedSegmentId("nr1"),
				run_key: "p1",
				segment_key: "qg:nr1",
				first_id: "nr1",
				span_start_id: "nr1",
				span_end_id: "nr1",
				first_seq: 5,
				last_seq: 5,
				first_ts: 12005,
				last_ts: 12005,
				row_count: 1,
				paintable_count: 1,
				saw_work: false,
				is_step: false,
				after_answer: false,
				completed: false,
				closes_quietly: true,
				label_kind: null,
				action_count: 0,
				failed_count: 0,
				worked_seconds: 0,
				complete: true,
				action_buckets: [],
				internal: null,
				has_internal_origin: false,
				exits_receipt_context: false,
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const state = applyHistoryPage(EMPTY_TRANSCRIPT, page, {
		authoritative: true,
	});
	const seg1 = state.records.find((r) => r.id === collapsedSegmentId("p1"));
	const seg2 = state.records.find((r) => r.id === collapsedSegmentId("nr1"));
	assert.equal(seg1?.kind, "collapsed_segment");
	assert.equal(seg1.hasInternalOrigin, true);
	assert.equal(seg1.exitsReceiptContext, true);
	assert.equal(seg2?.kind, "collapsed_segment");
	assert.equal(seg2.hasInternalOrigin, false);
	assert.equal(seg2.exitsReceiptContext, false);

	// Paint cache must preserve both flags intact across cold restore.
	__resetPaintCache();
	writePaint("b2-res-paint", {
		transcript: state,
		scroll: null,
	});
	const restored = readPaint("b2-res-paint");
	const restoredSeg1 = restored?.transcript.records.find(
		(r) => r.id === collapsedSegmentId("p1"),
	);
	assert.equal(restoredSeg1?.kind, "collapsed_segment");
	assert.equal(restoredSeg1.hasInternalOrigin, true);
	assert.equal(restoredSeg1.exitsReceiptContext, true);
	__resetPaintCache();

	const rows = buildRows(state.records, []);
	const plan = collapsePlan(rows, { mode: "by-turn" });
	assert.equal(plan.runs.length, 1);
	const run = plan.runs[0];
	assert.equal(
		run.segments.length,
		2,
		"single-receipt peer turn must keep two bars split around generate_image",
	);
	const hiddenIds = new Set(run.hidden.map((r) => r.record.id));
	assert.equal(
		hiddenIds.has("tool:img1"),
		false,
		"generate_image must stay visible inline between the 2 bars when seg1 has internal=null and has_internal_origin=true",
	);
	assert.equal(
		run.hidden.some((r) => r.record.id === collapsedSegmentId("p1")),
		true,
	);
	assert.equal(
		run.hidden.some((r) => r.record.id === collapsedSegmentId("nr1")),
		true,
	);

	// Verify post-boundary seg2 (has_internal_origin=false, exits_receipt_context=false)
	// does NOT spuriously re-enable receiptContext for a subsequent failed tool.
	const withTrailingFailure = {
		...page,
		entries: [
			...page.entries,
			{
				id: "t_late_fail",
				ts: 12006,
				journal_seq: 6,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "latefail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			assistantAnswerEntry("a_late", 7, 12007, "Recovered."),
		],
	};
	const lateState = applyHistoryPage(EMPTY_TRANSCRIPT, withTrailingFailure, {
		authoritative: true,
	});
	const latePlan = collapsePlan(buildRows(lateState.records, []), {
		mode: "by-turn",
	});
	assert.equal(latePlan.runs.length, 1);
	const lateHidden = new Set(latePlan.runs[0].hidden.map((r) => r.record.id));
	assert.equal(
		lateHidden.has("tool:img1"),
		false,
		"generate_image remains pinned inline",
	);
	assert.equal(
		lateHidden.has("tool:latefail"),
		true,
		"post-boundary no_reply segment must not spuriously re-enable receiptContext",
	);
});

test("B2-residual: chained peer episode after no_reply (internal=null) pins ask boundary while rolling failed bash into group", () => {
	const page = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b2-res-chained",
		journal_order_state: "ready",
		entries: [
			{
				id: "t_fail",
				ts: 13004,
				journal_seq: 4,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "cfail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			{
				id: "t_ask",
				ts: 13005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "cask",
					tool_name: "ask",
					is_error: false,
					content: [{ type: "text", text: "Approved." }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			assistantAnswerEntry("a1", 6, 13006, "Handled peer failure."),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("nr0"),
				run_key: "a1",
				segment_key: "seg:tool:cask",
				first_id: "nr0",
				span_start_id: "nr0",
				span_end_id: "p2",
				first_seq: 1,
				last_seq: 3,
				first_ts: 13001,
				last_ts: 13003,
				row_count: 3,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				after_answer: false,
				completed: false,
				carries_turn_head: true,
				label_kind: { kind: "peer" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 2.0,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				internal: null,
				has_internal_origin: true,
				exits_receipt_context: true,
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const state = applyHistoryPage(EMPTY_TRANSCRIPT, page, {
		authoritative: true,
	});
	const plan = collapsePlan(buildRows(state.records, []), { mode: "by-turn" });
	assert.equal(plan.runs.length, 1);
	const run = plan.runs[0];
	assert.equal(run.answerId, "a1");
	const hiddenIds = new Set(run.hidden.map((r) => r.record.id));
	assert.equal(
		hiddenIds.has("tool:cfail"),
		true,
		"ordinary failed bash rolls cleanly into the tool group instead of splitting it",
	);
	assert.equal(
		hiddenIds.has("tool:cask"),
		false,
		"ask tool after chained peer episode with internal=null + exits_receipt_context=true stays visible inline",
	);
	assert.equal(run.facts.failed, 1);
	assert.equal(run.facts.actions, 3);

	// Asymmetric case: has_internal_origin=true, exits_receipt_context=false
	// still pins material artifacts (via firstOrigin) without pinning non-artifact boundaries.
	const asymmetricPage = {
		...page,
		entries: [
			page.entries[0],
			{
				id: "img2",
				ts: 13005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "img2",
					tool_name: "generate_image",
					is_error: false,
					content: [{ type: "text", text: "Generated." }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			assistantAnswerEntry("a1", 6, 13006, "Handled peer failure."),
		],
		collapsed_segments: [
			{
				...page.collapsed_segments[0],
				has_internal_origin: true,
				exits_receipt_context: false,
			},
		],
	};
	const asymState = applyHistoryPage(EMPTY_TRANSCRIPT, asymmetricPage, {
		authoritative: true,
	});
	const asymPlan = collapsePlan(buildRows(asymState.records, []), {
		mode: "by-turn",
	});
	const asymHidden = new Set(asymPlan.runs[0].hidden.map((r) => r.record.id));
	assert.equal(
		asymHidden.has("tool:img2"),
		false,
		"has_internal_origin=true keeps material artifact pinned even when exits_receipt_context=false",
	);
	assert.equal(
		asymHidden.has("tool:cfail"),
		true,
		"exits_receipt_context=false does not pin non-artifact failed tool",
	);
});

test("B2-residual: older Core without has_internal_origin/exits_receipt_context falls back cleanly to internal !== null", () => {
	// 1. Older Core emitting internal != null without the new booleans still pins ask & generate_image while rolling failed bash into group.
	const legacyEpisodePage = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b2-res-legacy-ep",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 14000, "Start"),
			assistantAnswerEntry("a0", 1, 14001, "Initial."),
			{
				id: "t_fail",
				ts: 14004,
				journal_seq: 4,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "legacyfail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			{
				id: "t_ask_legacy",
				ts: 14005,
				journal_seq: 5,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "legacyask",
					tool_name: "ask",
					is_error: false,
					content: [{ type: "text", text: "Approved." }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			{
				id: "img_legacy",
				ts: 14006,
				journal_seq: 6,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "imglegacy",
					tool_name: "generate_image",
					is_error: false,
					content: [{ type: "text", text: "Generated." }],
					provider_payload: { duration_s: 1.0 },
				},
			},
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("p1"),
				run_key: "a0",
				segment_key: "qg:p1",
				first_id: "p1",
				span_start_id: "p1",
				span_end_id: "p2",
				first_seq: 2,
				last_seq: 3,
				first_ts: 14002,
				last_ts: 14003,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				after_answer: true,
				completed: false,
				label_kind: { kind: "peer" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1.0,
				complete: true,
				action_buckets: [{ name: "read", count: 1 }],
				internal: {
					receipts: 1,
					first_ts: 14002,
					live: false,
					unsettled: false,
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const epState = applyHistoryPage(EMPTY_TRANSCRIPT, legacyEpisodePage, {
		authoritative: true,
	});
	const epSeg = epState.records.find((r) => r.id === collapsedSegmentId("p1"));
	assert.equal(epSeg?.kind, "collapsed_segment");
	assert.equal(epSeg.hasInternalOrigin, undefined);
	assert.equal(epSeg.exitsReceiptContext, undefined);

	const epPlan = collapsePlan(buildRows(epState.records, []), {
		mode: "by-turn",
	});
	const epHidden = new Set(epPlan.runs[0].hidden.map((r) => r.record.id));
	assert.equal(epHidden.has("tool:legacyfail"), true);
	assert.equal(epHidden.has("tool:legacyask"), false);
	assert.equal(epHidden.has("tool:imglegacy"), false);

	// 2. Older Core emitting internal: null without the new booleans does NOT falsely pin ordinary work.
	const legacyOrdinaryPage = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-b2-res-legacy-ord",
		journal_order_state: "ready",
		entries: [
			userEntry("u1", 0, 15000, "Run build"),
			{
				id: "t_fail",
				ts: 15003,
				journal_seq: 3,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "ordfail",
					tool_name: "bash",
					is_error: true,
					content: [{ type: "text", text: "exit 1" }],
					provider_payload: { duration_s: 1.0 },
				},
			},
			assistantAnswerEntry("a1", 4, 15004, "Build failed."),
		],
		collapsed_segments: [
			{
				id: collapsedSegmentId("m1"),
				run_key: "a1",
				segment_key: "seg:a1",
				first_id: "m1",
				span_start_id: "m1",
				span_end_id: "m2",
				first_seq: 1,
				last_seq: 2,
				first_ts: 15001,
				last_ts: 15002,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				after_answer: false,
				completed: true,
				label_kind: null,
				action_count: 2,
				failed_count: 0,
				worked_seconds: 1.5,
				complete: true,
				action_buckets: [{ name: "read", count: 2 }],
				internal: null,
			},
		],
		has_more: false,
		cursor_missing: false,
	};

	const ordState = applyHistoryPage(EMPTY_TRANSCRIPT, legacyOrdinaryPage, {
		authoritative: true,
	});
	const ordSeg = ordState.records.find(
		(r) => r.id === collapsedSegmentId("m1"),
	);
	assert.equal(ordSeg?.kind, "collapsed_segment");
	assert.equal(ordSeg.hasInternalOrigin, undefined);
	assert.equal(ordSeg.exitsReceiptContext, undefined);

	const ordPlan = collapsePlan(buildRows(ordState.records, []), {
		mode: "by-turn",
	});
	const ordHidden = new Set(ordPlan.runs[0].hidden.map((r) => r.record.id));
	assert.equal(
		ordHidden.has("tool:ordfail"),
		true,
		"ordinary human turn with internal=null and omitted flags keeps failed tool folded inside the turn bar",
	);
});

test("readCurrentTranscriptDisplayMode uses registered reader and falls back cleanly to localStorage", () => {
	const hadLocalStorage = Object.hasOwn(globalThis, "localStorage");
	const originalDesc = Object.getOwnPropertyDescriptor(
		globalThis,
		"localStorage",
	);
	try {
		// 1. Registered reader takes precedence over localStorage.
		let liveMode = "by-response";
		registerTranscriptDisplayModeReader(() => liveMode);
		assert.equal(readCurrentTranscriptDisplayMode(), "by-response");
		liveMode = "by-turn";
		assert.equal(readCurrentTranscriptDisplayMode(), "by-turn");
		liveMode = "unknown-mode";
		assert.equal(readCurrentTranscriptDisplayMode(), "by-turn");

		// 2. Unregistered falls back to persisted localStorage safely.
		registerTranscriptDisplayModeReader(null);
		let stored = JSON.stringify({
			state: { transcriptDisplayMode: "by-response" },
		});
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (key) => (key === "ui-preferences-storage" ? stored : null),
			},
		});
		assert.equal(readCurrentTranscriptDisplayMode(), "by-response");

		// Malformed JSON and missing/throwing storage default safely to by-turn.
		stored = "{not-valid-json";
		assert.equal(readCurrentTranscriptDisplayMode(), "by-turn");
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: () => {
					throw new Error("storage blocked");
				},
			},
		});
		assert.equal(readCurrentTranscriptDisplayMode(), "by-turn");
	} finally {
		registerTranscriptDisplayModeReader(null);
		if (hadLocalStorage && originalDesc) {
			Object.defineProperty(globalThis, "localStorage", originalDesc);
		} else {
			Reflect.deleteProperty(globalThis, "localStorage");
		}
	}
});

test("ephemeral nested eval retirement and generation-rotated condensed pruning preserve running eval, diff bindings, and same-gen hydrated-wins", () => {
	const hexLive = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const hexBind = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

	// 1. Live running eval keeps its nested sub-call across an authoritative snapshot;
	// settling outer eval retires the ephemeral nested sub-call while keeping a
	// durable diff_binding_v1 intact.
	let live = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-eval-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [userEntry("u1", 0, 100, "run eval")],
			collapsed_segments: [],
		},
		{ authoritative: true },
	);
	live = applyEvent(
		live,
		{
			type: "tool_execution_start",
			tool_call_id: "eval-run",
			tool_name: "eval",
			args: { code: "tool('read')" },
		},
		101_000,
	);
	live = applyEvent(
		live,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-run:${hexLive}`,
			tool_name: "read",
			args: { path: "README.md" },
		},
		101_100,
	);
	live = applyEvent(
		live,
		{
			type: "tool_execution_end",
			tool_call_id: `eval-run:${hexLive}`,
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
		},
		101_200,
	);
	// Mid-turn authoritative snapshot while outer eval is STILL running keeps nested sub-call.
	const midTurn = applyHistoryPage(
		live,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-eval-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [userEntry("u1", 0, 100, "run eval")],
			collapsed_segments: [],
		},
		{ authoritative: true },
	);
	assert.equal(
		midTurn.index.has(`tool:eval-run:${hexLive}`),
		true,
		"nested eval sub-call stays visible while outer eval is still running",
	);

	// Durable page settles outer eval and includes a durable diff_binding_v1 row.
	const bindingPayload = {
		custom_type: "tool_call_diff_binding_v1",
		details: {
			v: 1,
			session_id: SID,
			outer_call_id: "eval-run",
			call_id: `eval-run:${hexBind}`,
			tool: "write",
			diff_full: { v: 1, state: "archived", rows: 5 },
		},
	};
	admitVerifiedDiffBinding(bindingPayload, SID);
	const settled = applyHistoryPage(
		midTurn,
		{
			condensed: false,
			journal_generation: "gen-eval-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [
				userEntry("u1", 0, 100, "run eval"),
				{
					id: "e-bind",
					type: "custom",
					ts: 101.5,
					journal_seq: 1,
					payload: bindingPayload,
				},
				{
					id: "e-eval-run",
					type: "message",
					ts: 102,
					journal_seq: 2,
					payload: {
						id: "e-eval-run",
						role: "tool",
						tool_call_id: "eval-run",
						tool_name: "eval",
						content: [{ type: "text", text: "done" }],
					},
				},
			],
		},
		{ authoritative: true },
	);
	assert.equal(
		settled.index.has(`tool:eval-run:${hexLive}`),
		false,
		"ephemeral nested eval sub-call retires when durable page delivers settled outer eval",
	);
	assert.equal(
		settled.index.has(`tool:eval-run:${hexBind}`),
		true,
		"durable nested write/edit diff_binding_v1 stays preserved when outer eval settles",
	);

	// 2. Generation rotation on a non-replace authoritative condensed reopen prunes
	// stale old-gen durable raw rows, restores new-gen collapsed_segments (even
	// when old-gen rows were previously hydrated), preserves in-flight rows, and
	// leaves zero stale old-gen IDs in journalLookupIds.
	const gen1Condensed = {
		condensed: true,
		condensed_state: "indexed",
		journal_generation: "gen-rot-1",
		journal_order_state: "ready",
		has_more: false,
		cursor_missing: false,
		entries: [
			userEntry("u-old", 0, 100, "old question"),
			assistantAnswerEntry("a-old", 3, 103, "old answer"),
		],
		collapsed_segments: [
			{
				id: "seg-span:m-mid-1",
				run_key: "a-old",
				segment_key: "seg:a-old",
				span_start_id: "m-mid-1",
				span_end_id: "m-mid-2",
				first_id: "m-mid-1",
				first_seq: 1,
				last_seq: 2,
				first_ts: 101,
				last_ts: 102,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				closes_quietly: false,
				quiet_close_id: null,
				after_answer: false,
				completed: false,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: null,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				partial: false,
				complete: true,
				cross_session_action_count: 0,
				cross_session_worked_seconds: null,
				action_buckets: [{ name: "read", count: 1 }],
				group: null,
				internal: null,
				media: [],
				media_count: 0,
				stamp_ts: 103,
				carries_turn_head: true,
			},
		],
	};
	let rotState = applyHistoryPage(EMPTY_TRANSCRIPT, gen1Condensed, {
		authoritative: true,
	});
	rotState = applyHistorySpan(rotState, "m-mid-1", {
		journal_generation: "gen-rot-1",
		journal_order_state: "ready",
		has_more_in_span: false,
		entries: [
			assistantCallsEntry(
				"m-mid-1",
				1,
				101,
				[{ id: "c-mid", name: "read", arguments: { path: "a.ts" } }],
				"checking",
			),
			toolResultEntry("m-mid-2", 2, 102, "c-mid", "read", {
				output: "contents",
			}),
		],
	});
	// Same-generation reconnect still obeys hydrated-wins.
	const sameGen = applyHistoryPage(rotState, gen1Condensed, {
		authoritative: true,
	});
	assert.equal(sameGen.index.has("seg-span:m-mid-1"), false);
	assert.deepEqual(
		sameGen.records.map((r) => r.id),
		["u-old", "m-mid-1", "tool:c-mid", "a-old"],
	);

	// Add a live in-flight tool before generation rotation to verify it stays safe.
	const withInFlight = applyEvent(
		sameGen,
		{
			type: "tool_execution_start",
			tool_call_id: "still-running",
			tool_name: "bash",
			args: { command: "sleep 1" },
		},
		200_000,
	);
	// Same-projection (`replace: false`) authoritative condensed snapshot under gen-rot-2.
	const afterRotation = applyHistoryPage(
		withInFlight,
		{
			...gen1Condensed,
			journal_generation: "gen-rot-2",
			entries: [
				userEntry("u-old", 0, 100, "old question"),
				assistantAnswerEntry("a-old", 3, 103, "old answer"),
				userEntry("u-new", 4, 150, "new question"),
			],
		},
		{ authoritative: true },
	);
	assert.equal(afterRotation.hydratedSpans, undefined);
	assert.deepEqual(
		afterRotation.records.map((r) => r.id),
		["u-old", "seg-span:m-mid-1", "a-old", "tool:still-running", "u-new"],
		"generation rotation without replace restores collapsed_segments, prunes stale old-gen raw rows, and preserves in-flight tools at their arrival anchor",
	);
	assert.deepEqual(
		journalLookupIds(afterRotation),
		[],
		"pruned old-generation raw rows must not trigger order_ids repair lookups",
	);
});

test("B2a: generationRotated + has_more=true prunes interior old-gen raw rows inside collapsed segment with zero inversion or duplication after order_ids repair", () => {
	const makeSegment = (
		spanStartId,
		spanEndId,
		firstId,
		firstSeq,
		lastSeq,
		firstTs,
		lastTs,
		runKey,
	) => ({
		id: collapsedSegmentId(spanStartId),
		run_key: runKey,
		segment_key: `seg:${runKey}`,
		span_start_id: spanStartId,
		span_end_id: spanEndId,
		first_id: firstId,
		first_seq: firstSeq,
		last_seq: lastSeq,
		first_ts: firstTs,
		last_ts: lastTs,
		row_count: lastSeq - firstSeq + 1,
		paintable_count: lastSeq - firstSeq + 1,
		saw_work: true,
		is_step: true,
		closes_quietly: false,
		quiet_close_id: null,
		after_answer: false,
		completed: false,
		has_narration_rows: false,
		all_cross_session: false,
		label_kind: null,
		action_count: 2,
		failed_count: 0,
		worked_seconds: 2,
		partial: false,
		complete: true,
		cross_session_action_count: 0,
		cross_session_worked_seconds: null,
		action_buckets: [{ name: "read", count: 2 }],
		group: null,
		internal: null,
		media: [],
		media_count: 0,
		stamp_ts: lastTs,
		carries_turn_head: true,
	});

	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2a-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-189",
			entries: [
				userEntry("u-189", 189, 1890, "Check build"),
				assistantAnswerEntry("a-195", 195, 1950, "Build verified."),
			],
			collapsed_segments: [
				makeSegment("m-190", "m-192", "m-190", 190, 192, 1900, 1920, "a-195"),
			],
		},
		{ authoritative: true },
	);

	// Hydrate the span so m-190 (start), m-191 (interior!), and m-192 (end) live in gen-1.
	state = applyHistorySpan(state, "m-190", {
		journal_generation: "gen-b2a-1",
		journal_order_state: "ready",
		has_more_in_span: false,
		entries: [
			assistantCallsEntry(
				"m-190",
				190,
				1900,
				[{ id: "c-190", name: "read", arguments: { path: "a.ts" } }],
				"reading a",
			),
			toolResultEntry("m-191", 191, 1910, "c-190", "read", { output: "a" }),
			toolResultEntry("m-192", 192, 1920, "c-192", "bash", { output: "ok" }),
		],
	});
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-189", "m-190", "tool:c-190", "tool:c-192", "a-195"],
	);

	// Generation rotates to gen-2 with has_more: true and a newer turn u-196/a-197.
	const rotated = applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2a-2",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-189",
			entries: [
				userEntry("u-189", 189, 1890, "Check build"),
				assistantAnswerEntry("a-195", 195, 1950, "Build verified."),
				userEntry("u-196", 196, 1960, "Next check"),
				assistantAnswerEntry("a-197", 197, 1970, "All green."),
			],
			collapsed_segments: [
				makeSegment("m-190", "m-192", "m-190", 190, 192, 1900, 1920, "a-195"),
			],
		},
		{ authoritative: true },
	);
	assert.deepEqual(
		rotated.records.map((r) => r.id),
		["u-189", "seg-span:m-190", "a-195", "u-196", "a-197"],
		"interior raw row tool:c-190 (m-191) must be pruned on gen rotation even when has_more is true",
	);
	assert.deepEqual(
		journalLookupIds(rotated),
		[],
		"no stale interior raw rows remain to trigger order_ids lookups",
	);

	// Even if a subsequent order_ids / journal_order_ready correction mentions
	// m-191, no duplicate row appears alongside seg-span:m-190.
	const afterOrderRepair = applyEvent(rotated, {
		type: "journal_order_ready",
		journal_generation: "gen-b2a-2",
		rows: [
			{ id: "m-191", journal_seq: 191, role: "tool", tool_call_id: "c-190" },
		],
	});
	assert.deepEqual(
		afterOrderRepair.records.map((r) => r.id),
		["u-189", "seg-span:m-190", "a-195", "u-196", "a-197"],
	);
});

test("B2b: generationRotated + has_more=true preserves older continuation history (sourcePrecedes) above reloaded window while pruning shifted old-gen segments and advancing oldestId", () => {
	const makeSegment = (
		spanStartId,
		spanEndId,
		firstId,
		firstSeq,
		lastSeq,
		firstTs,
		lastTs,
		runKey,
	) => ({
		id: collapsedSegmentId(spanStartId),
		run_key: runKey,
		segment_key: `seg:${runKey}`,
		span_start_id: spanStartId,
		span_end_id: spanEndId,
		first_id: firstId,
		first_seq: firstSeq,
		last_seq: lastSeq,
		first_ts: firstTs,
		last_ts: lastTs,
		row_count: lastSeq - firstSeq + 1,
		paintable_count: lastSeq - firstSeq + 1,
		saw_work: true,
		is_step: true,
		closes_quietly: false,
		quiet_close_id: null,
		after_answer: false,
		completed: false,
		has_narration_rows: false,
		all_cross_session: false,
		label_kind: null,
		action_count: 1,
		failed_count: 0,
		worked_seconds: 1,
		partial: false,
		complete: true,
		cross_session_action_count: 0,
		cross_session_worked_seconds: null,
		action_buckets: [{ name: "read", count: 1 }],
		group: null,
		internal: null,
		media: [],
		media_count: 0,
		stamp_ts: lastTs,
		carries_turn_head: true,
	});

	// 1. Initial gen-1 tail window starts at u-189 with seg-span:m-190 and a-195.
	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2b-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-189",
			entries: [
				userEntry("u-189", 189, 1890, "Turn 189"),
				assistantAnswerEntry("a-195", 195, 1950, "Answer 195"),
			],
			collapsed_segments: [
				makeSegment(
					"m-190",
					"m-192",
					"tool:c-190",
					190,
					192,
					1900,
					1920,
					"a-195",
				),
			],
		},
		{ authoritative: true },
	);

	// User pages up ("Load earlier") to fetch older continuation history u-180..a-180.
	state = applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2b-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-180",
			entries: [
				userEntry("u-180", 180, 1800, "Older turn 180"),
				assistantAnswerEntry("a-180", 183, 1830, "Older answer 180"),
			],
			collapsed_segments: [
				makeSegment(
					"m-180",
					"m-181",
					"tool:c-180",
					181,
					182,
					1810,
					1820,
					"a-180",
				),
			],
		},
		{ pagedBefore: "u-189" },
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-180", "seg-span:m-180", "a-180", "u-189", "seg-span:m-190", "a-195"],
	);
	assert.equal(state.oldestId, "u-180");

	// Generation rotates to gen-2 with has_more: true; seg-span:m-190 shifted to seg-span:m-188.
	// Also add an in-flight tool at the tail to prove live rows survive.
	const withLive = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "live-tail",
			tool_name: "bash",
			args: { command: "pwd" },
		},
		1_980_000,
	);
	const rotated = applyHistoryPage(
		withLive,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2b-2",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-189",
			entries: [
				userEntry("u-189", 187, 1890, "Turn 189"),
				assistantAnswerEntry("a-195", 195, 1950, "Answer 195"),
				userEntry("u-196", 196, 1960, "Turn 196"),
				assistantAnswerEntry("a-197", 197, 1970, "Answer 197"),
			],
			collapsed_segments: [
				makeSegment(
					"m-188",
					"m-192",
					"tool:c-188",
					188,
					192,
					1880,
					1920,
					"a-195",
				),
			],
		},
		{ authoritative: true },
	);
	// `tool:live-tail` arrived when `a-195` was the tail, so its
	// `sourceAdmissionAnchor` is `"a-195"`: it survives generation-rotated
	// pruning and remains anchored right after `a-195` ahead of `u-196`/`a-197`.
	assert.deepEqual(
		rotated.records.map((r) => r.id),
		[
			"u-180",
			"seg-span:m-180",
			"a-180",
			"u-189",
			"seg-span:m-188",
			"a-195",
			"tool:live-tail",
			"u-196",
			"a-197",
		],
		"older paged-up continuation history stays above reloaded window while shifted seg-span:m-190 is pruned and in-flight live row survives at its anchor",
	);
	assert.equal(
		rotated.oldestId,
		"u-180",
		"oldestId stays valid at the preserved older continuation cursor",
	);

	// 2. When state.oldestId matches a pruned shifted collapsed_segment's spanStartId
	// ("m-190") and the page starts directly at the shifted segment ("m-188"),
	// oldestId must advance cleanly to "m-188".
	const segHeadGen1 = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2b-head-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "m-190",
			entries: [assistantAnswerEntry("a-195", 195, 1950, "Answer 195")],
			collapsed_segments: [
				makeSegment(
					"m-190",
					"m-192",
					"tool:c-190",
					190,
					192,
					1900,
					1920,
					"a-195",
				),
			],
		},
		{ authoritative: true },
	);
	assert.equal(segHeadGen1.oldestId, "m-190");
	const segHeadGen2 = applyHistoryPage(
		segHeadGen1,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b2b-head-2",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "m-188",
			entries: [
				assistantAnswerEntry("a-195", 195, 1950, "Answer 195"),
				userEntry("u-196", 196, 1960, "Turn 196"),
			],
			collapsed_segments: [
				makeSegment(
					"m-188",
					"m-194",
					"tool:c-188",
					188,
					194,
					1880,
					1940,
					"a-195",
				),
			],
		},
		{ authoritative: true },
	);
	assert.deepEqual(
		segHeadGen2.records.map((r) => r.id),
		["seg-span:m-188", "a-195", "u-196"],
		"shifted leading collapsed_segment seg-span:m-190 is pruned even when next_before_id shifted to m-188",
	);
	assert.equal(
		segHeadGen2.oldestId,
		"m-188",
		"prunedOldGenIds includes spanStartId so oldestId advances to the new leading segment cursor",
	);
});

test("B3: partially hydrated gen-1 collapsed_segment resets cleanly to full un-hydrated gen-2 segment on generationRotated", () => {
	const segSpec = {
		id: collapsedSegmentId("m-1"),
		run_key: "a-1",
		segment_key: "seg:a-1",
		span_start_id: "m-1",
		span_end_id: "m-4",
		first_id: "tool:c-1",
		first_seq: 1,
		last_seq: 4,
		first_ts: 1001,
		last_ts: 1004,
		row_count: 4,
		paintable_count: 4,
		saw_work: true,
		is_step: true,
		action_count: 4,
		failed_count: 0,
		worked_seconds: 4,
		complete: true,
		action_buckets: [{ name: "read", count: 4 }],
	};
	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b3-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-1",
			entries: [
				userEntry("u-1", 0, 1000, "Audit"),
				assistantAnswerEntry("a-1", 5, 1005, "Audited."),
			],
			collapsed_segments: [segSpec],
		},
		{ authoritative: true },
	);

	// Partially hydrate chunk 1 (m-1, m-2) so continuationAfterId is set on seg-span:m-1.
	state = applyHistorySpan(state, "m-1", {
		journal_generation: "gen-b3-1",
		journal_order_state: "ready",
		has_more_in_span: true,
		next_after_id: "m-2",
		remaining_rows: 2,
		entries: [
			toolResultEntry("m-1", 1, 1001, "c-1", "read", { output: "1" }),
			toolResultEntry("m-2", 2, 1002, "c-2", "read", { output: "2" }),
		],
	});
	const partialBefore = state.records.find((r) => r.id === "seg-span:m-1");
	assert.equal(partialBefore?.kind, "collapsed_segment");
	assert.equal(partialBefore.continuationAfterId, "m-2");
	assert.equal(partialBefore.remainingRows, 2);

	// Same-generation reconnect must still preserve partial hydration progress.
	const sameGen = applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b3-1",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-1",
			entries: [
				userEntry("u-1", 0, 1000, "Audit"),
				assistantAnswerEntry("a-1", 5, 1005, "Audited."),
			],
			collapsed_segments: [segSpec],
		},
		{ authoritative: true },
	);
	assert.equal(
		sameGen.records.find((r) => r.id === "seg-span:m-1")?.continuationAfterId,
		"m-2",
	);

	// Generation rotation resets hydratedSpans AND prunes old hydrated rows m-1, m-2,
	// so the placeholder MUST reset to the full un-hydrated gen-2 collapsed_segment.
	const rotated = applyHistoryPage(
		sameGen,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-b3-2",
			journal_order_state: "ready",
			has_more: true,
			cursor_missing: false,
			next_before_id: "u-1",
			entries: [
				userEntry("u-1", 0, 1000, "Audit"),
				assistantAnswerEntry("a-1", 5, 1005, "Audited."),
			],
			collapsed_segments: [segSpec],
		},
		{ authoritative: true },
	);
	assert.deepEqual(
		rotated.records.map((r) => r.id),
		["u-1", "seg-span:m-1", "a-1"],
		"old-gen partially hydrated rows m-1 and m-2 are pruned alongside full reset",
	);
	const resetPlaceholder = rotated.records.find((r) => r.id === "seg-span:m-1");
	assert.equal(resetPlaceholder?.kind, "collapsed_segment");
	assert.equal(
		resetPlaceholder.continuationAfterId,
		undefined,
		"gen-2 placeholder must not retain stale gen-1 continuationAfterId",
	);
	assert.equal(resetPlaceholder.rowCount, 4);
	assert.equal(resetPlaceholder.journalGeneration, "gen-b3-2");
});

test("M1 & m1: unbound live nested edit retires on collapse/rotation while durable diff_binding_v1 survives, and still-running nested call before outer survives authoritative page", () => {
	const hexUnbound = "11111111111111111111111111111111";
	const hexDurable = "22222222222222222222222222222222";
	const hexEarly = "33333333333333333333333333333333";

	let state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-m1-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [userEntry("u-1", 0, 100, "Edit file")],
			collapsed_segments: [],
		},
		{ authoritative: true },
	);

	// m1: A still-running nested call arriving BEFORE outer tool_execution_start
	// must NOT be deleted by an authoritative snapshot.
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-early:${hexEarly}`,
			tool_name: "read",
			args: { path: "early.ts" },
		},
		100_500,
	);
	const afterEarlyAuth = applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-m1-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [userEntry("u-1", 0, 100, "Edit file")],
			collapsed_segments: [],
		},
		{ authoritative: true },
	);
	assert.equal(
		afterEarlyAuth.index.has(`tool:eval-early:${hexEarly}`),
		true,
		"still-running nested call arriving before outerRec must survive authoritative page (m1)",
	);

	// Now create an unbound live nested edit (diff != null, no sourceEntryId/journalSeq)
	// alongside a settled outer eval and a durable diff_binding_v1 nested edit.
	let editState = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "eval-edit",
			tool_name: "eval",
			args: { code: "tool('edit')" },
		},
		101_000,
	);
	editState = applyEvent(
		editState,
		{
			type: "tool_execution_start",
			tool_call_id: `eval-edit:${hexUnbound}`,
			tool_name: "edit",
			args: { path: "app.ts" },
		},
		101_100,
	);
	editState = applyEvent(
		editState,
		{
			type: "tool_execution_end",
			tool_call_id: `eval-edit:${hexUnbound}`,
			tool_name: "edit",
			result: {
				content: [{ type: "text", text: "updated" }],
				details: { diff: ["-old", "+new"] },
			},
		},
		101_200,
	);
	const unboundRec = editState.records.find(
		(r) => r.id === `tool:eval-edit:${hexUnbound}`,
	);
	assert.ok(unboundRec && unboundRec.diff !== null);
	assert.equal(unboundRec.sourceEntryId, undefined);
	assert.equal(unboundRec.captureOnly, undefined);

	// Settling outer eval in an uncollapsed page keeps unbound live nested edit alive
	// beside outerRec AND admits durable diff_binding_v1.
	const bindingPayload = {
		custom_type: "tool_call_diff_binding_v1",
		details: {
			v: 1,
			session_id: SID,
			outer_call_id: "eval-edit",
			call_id: `eval-edit:${hexDurable}`,
			tool: "edit",
			diff_full: { v: 1, state: "archived", rows: 2 },
		},
	};
	admitVerifiedDiffBinding(bindingPayload, SID);
	const uncollapsed = applyHistoryPage(
		editState,
		{
			condensed: false,
			journal_generation: "gen-m1-1",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [
				userEntry("u-1", 0, 100, "Edit file"),
				{
					id: "e-bind-m1",
					type: "custom",
					ts: 101.5,
					journal_seq: 1,
					payload: bindingPayload,
				},
				{
					id: "e-eval-edit",
					type: "message",
					ts: 102,
					journal_seq: 2,
					payload: {
						id: "e-eval-edit",
						role: "tool",
						tool_call_id: "eval-edit",
						tool_name: "eval",
						content: [{ type: "text", text: "done" }],
					},
				},
			],
		},
		{ authoritative: true },
	);
	assert.equal(
		uncollapsed.index.has(`tool:eval-edit:${hexUnbound}`),
		true,
		"unbound live nested edit stays visible beside uncollapsed settled outer eval",
	);
	assert.equal(uncollapsed.index.has(`tool:eval-edit:${hexDurable}`), true);

	// On generationRotated collapse, unbound live nested edit MUST retire, while
	// durable diff_binding_v1 included in the new generation survives!
	const afterRotateCollapse = applyHistoryPage(
		uncollapsed,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-m1-2",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
			entries: [
				userEntry("u-1", 0, 100, "Edit file"),
				{
					id: "e-bind-m1",
					type: "custom",
					ts: 101.5,
					journal_seq: 1,
					payload: bindingPayload,
				},
				assistantAnswerEntry("a-1", 3, 103, "Edited."),
			],
			collapsed_segments: [
				{
					id: collapsedSegmentId("e-eval-edit"),
					run_key: "a-1",
					segment_key: "seg:a-1",
					span_start_id: "e-eval-edit",
					span_end_id: "e-eval-edit",
					first_id: "tool:eval-edit",
					first_seq: 2,
					last_seq: 2,
					first_ts: 102,
					last_ts: 102,
					row_count: 1,
					paintable_count: 1,
					saw_work: true,
					is_step: true,
					action_count: 1,
					failed_count: 0,
					worked_seconds: 1,
					complete: true,
					action_buckets: [{ name: "eval", count: 1 }],
				},
			],
		},
		{ authoritative: true },
	);
	assert.equal(
		afterRotateCollapse.index.has(`tool:eval-edit:${hexUnbound}`),
		false,
		"unbound live nested edit must retire on generationRotated collapse (M1)",
	);
	assert.equal(
		afterRotateCollapse.index.has(`tool:eval-edit:${hexDurable}`),
		true,
		"durable diff_binding_v1 nested edit must survive generationRotated collapse (M1)",
	);
	assert.deepEqual(
		afterRotateCollapse.records.map((r) => r.id),
		["u-1", `tool:eval-edit:${hexDurable}`, "seg-span:e-eval-edit", "a-1"],
	);
});

/* "Show progress updates" off, mounted: `count` notes, each ahead of one
 * unloaded span of a single call, then the answer. */
async function mountProgressNotes(
	t,
	count,
	{
		refuse = () => false,
		notes = [],
		mode = "by-turn",
		toolName = "read",
	} = {},
) {
	const env = createDomEnv();
	__resetTurnCollapseOpen();
	const priorMode = useUiPreferencesStore.getState().transcriptDisplayMode;
	useUiPreferencesStore.setState({ transcriptDisplayMode: mode });
	const { createRoot } = await import("react-dom/client");
	const container = env.window.document.createElement("div");
	env.window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
			useUiPreferencesStore.setState({
				showProgressUpdates: true,
				transcriptDisplayMode: priorMode,
			});
			useVoiceStore.setState({ reveal: null });
		});
		container.remove();
		env.teardown();
	});
	const at = 30_000;
	const steps = Array.from({ length: count }, (_, i) => ({
		note: `n${i}`,
		call: `c${i}`,
		result: `r${i}`,
		seq: 1 + i * 2,
	}));
	const initial = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "indexed",
			journal_generation: "gen-notes",
			journal_order_state: "ready",
			entries: [
				userEntry("u1", 0, at, "Check the samples"),
				...steps.map(({ note, call, seq }, index) =>
					assistantCallsEntry(
						note,
						seq,
						at + seq,
						[{ id: call, name: toolName, arguments: {} }],
						notes[index] ?? `Checking sample ${note}.`,
					),
				),
				assistantAnswerEntry(
					"a1",
					1 + count * 2,
					at + 1 + count * 2,
					"All samples match.",
				),
			],
			collapsed_segments: steps.map(({ call, result, seq }, i) => ({
				id: collapsedSegmentId(result),
				run_key: "a1",
				segment_key: `seg:${steps[i + 1]?.note ?? "a1"}`,
				first_id: `tool:${call}`,
				span_start_id: result,
				span_end_id: result,
				first_seq: seq + 1,
				last_seq: seq + 1,
				first_ts: at + seq + 1,
				last_ts: at + seq + 1,
				row_count: 1,
				paintable_count: 1,
				saw_work: true,
				is_step: true,
				action_count: 1,
				failed_count: 0,
				worked_seconds: 1,
				complete: true,
				action_buckets: [{ name: toolName, count: 1 }],
			})),
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	const requests = [];
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	let reviseNote;
	function Harness() {
		const [transcript, setTranscript] = useState(initial);
		reviseNote = (id, text) =>
			setTranscript((prev) => ({
				...prev,
				records: prev.records.map((record) =>
					record.id === id ? { ...record, text } : record,
				),
			}));
		const onExpandSpan = async (start) => {
			requests.push(start);
			await Promise.resolve();
			if (refuse(start)) throw new Error("refused");
			const { call, seq } = steps.find((step) => step.result === start);
			setTranscript((prev) =>
				applyHistorySpan(prev, start, {
					entries: [
						toolResultEntry(start, seq + 1, at + seq + 1, call, toolName, {
							output: `stdout-${call}`,
						}),
					],
					has_more_in_span: false,
					next_after_id: null,
					remaining_rows: 0,
					journal_generation: "gen-notes",
					journal_order_state: "ready",
				}),
			);
			return null;
		};
		return h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: SID },
				attachmentScope: { sessionId: SID },
				transcript,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				onExpandSpan,
				containerRef: { current: container },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);
	}
	await act(async () => root.render(h(Harness)));
	const show = (on) =>
		act(async () =>
			useUiPreferencesStore.getState().setShowProgressUpdates(on),
		);
	const bars = () => [...container.querySelectorAll("[data-turn-summary]")];
	const rowIds = () =>
		[...container.querySelectorAll("[data-record-id][data-record-kind]")].map(
			(row) => row.getAttribute("data-record-id"),
		);
	const press = (index = 0) =>
		act(async () => {
			bars()[index].querySelector("button").click();
			await Promise.resolve();
		});
	const revise = (id, text) => act(async () => reviseNote(id, text));
	return { env, container, steps, requests, show, bars, rowIds, press, revise };
}

test("progress updates: switching the setting repaints an open pane at once, both ways", async (t) => {
	const pane = await mountProgressNotes(t, 3);
	const shipped = ["u1", "n0", "n1", "n2", "a1"];
	assert.deepEqual(pane.rowIds(), shipped);
	assert.equal(pane.bars().length, 3);
	await pane.show(false);
	assert.deepEqual(pane.rowIds(), ["u1", "a1"]);
	assert.equal(pane.bars().length, 1);
	await pane.show(true);
	assert.deepEqual(pane.rowIds(), shipped);
	const anchors = pane.bars().map((bar) => bar.getAttribute("data-record-id"));
	assert.equal(new Set(anchors).size, 3);
	assert.deepEqual(pane.requests, [], "neither switch reads history");
	// Rehydration bypasses the setter, so the pane itself must read junk as On.
	for (const junk of [undefined, null, "false", 0]) {
		await act(async () =>
			useUiPreferencesStore.setState({ showProgressUpdates: junk }),
		);
		assert.deepEqual(pane.rowIds(), shipped, `stored ${junk}`);
	}
});

test("progress toggle regression: rendered media stays visible but Markdown literals fold", async (t) => {
	for (const mode of ["by-turn", "by-response"]) {
		await t.test(mode, async (t) => {
			const pane = await mountProgressNotes(t, 4, {
				mode,
				notes: [
					"![sample plot](https://example.com/plot.png)",
					"```mermaid\nflowchart LR\n A-->B\n```",
					"`![literal](https://example.com/not-an-image.png)`\n\n````text\n```mermaid\nnot a diagram\n```\n````",
				],
			});
			const image = () =>
				pane.container.querySelector('img[alt="sample plot"]');
			// jsdom cannot lay out SVG text; the viewer may show its error card.
			const diagram = () =>
				pane.container.querySelector(
					'[data-record-id="n1"] :is(.mermaid, [role="alert"])',
				);
			assert.ok(image(), "On renders the Markdown image");
			assert.ok(diagram(), "On renders the Mermaid viewer");
			await pane.show(false);
			assert.ok(image(), "Off keeps the rendered image");
			assert.ok(diagram(), "Off keeps the Mermaid viewer");
			assert.deepEqual(pane.rowIds(), ["u1", "n0", "n1", "a1"]);
			// Replacing nonempty prose with nonempty prose normally preserves the
			// structural memo key, but a media change can move an Off boundary.
			await pane.revise("n3", "![late sample](https://example.com/late.png)");
			assert.ok(pane.container.querySelector('img[alt="late sample"]'));
			await pane.revise("n3", "Checking sample n3.");
			assert.deepEqual(pane.rowIds(), ["u1", "n0", "n1", "a1"]);
			assert.deepEqual(pane.requests, []);
		});
	}
});

test("progress toggle regression: preserves exactly the activity the reader opened", async (t) => {
	for (const mode of ["by-turn", "by-response"]) {
		for (const open of [0, 2, "merged"]) {
			await t.test(`${mode}: ${open}`, async (t) => {
				const pane = await mountProgressNotes(t, 3, { mode });
				const tools = () =>
					pane.rowIds().filter((id) => id.startsWith("tool:"));
				const merged = open === "merged";
				const indices = merged ? [0, 1, 2] : [open];
				if (merged) await pane.show(false);
				await pane.press(merged ? 0 : open);
				for (const on of [null, merged, !merged]) {
					if (on !== null) await pane.show(on);
					assert.deepEqual(
						tools(),
						indices.map((i) => `tool:c${i}`),
					);
					assert.deepEqual(
						pane.requests,
						indices.map((i) => `r${i}`),
					);
					assert.equal(
						pane
							.bars()
							.filter((bar) =>
								bar.querySelector('button[aria-expanded="true"]'),
							).length,
						merged && on === true ? 3 : 1,
					);
				}
				if (merged) {
					await pane.show(true);
					await pane.press(1);
					await pane.show(false);
					assert.deepEqual(tools(), ["tool:c0", "tool:c2"]);
					assert.deepEqual(pane.requests, ["r0", "r1", "r2"]);
				}
			});
		}
	}
});

test("progress identity regression: nested stdout stays explicitly open or closed", async (t) => {
	for (const mode of ["by-turn", "by-response"])
		for (const position of ["first", "last", "merged"])
			await t.test(`${mode}: ${position}`, async (t) => {
				const pane = await mountProgressNotes(t, 3, { mode, toolName: "eval" });
				const merged = position === "merged";
				const bar = position === "last" ? 2 : 0;
				const call = merged ? 1 : bar;
				if (merged) await pane.show(false);
				await pane.press(bar);
				const tool = () =>
					pane.container.querySelector(
						`[data-record-id="tool:c${call}"][data-record-kind]`,
					);
				const pressTool = () =>
					act(async () => {
						const trigger = tool()?.querySelector("button[aria-expanded]");
						assert.ok(trigger, "tool detail trigger mounted");
						trigger.click();
					});
				const assertOutput = (open) => {
					assert.equal(
						tool()
							?.querySelector("button[aria-expanded]")
							?.getAttribute("aria-expanded"),
						String(open),
					);
					assert.deepEqual(
						[
							...pane.container.querySelectorAll(
								'[data-detail-section="output"]',
							),
						].map((node) => node.lastElementChild?.textContent),
						open ? [`stdout-c${call}`] : [],
					);
					assert.deepEqual(
						pane.requests,
						merged ? ["r0", "r1", "r2"] : [`r${call}`],
					);
				};
				await pressTool();
				assertOutput(true);
				for (const on of [merged, !merged]) {
					await pane.show(on);
					assertOutput(true);
				}
				await pressTool();
				for (const on of [merged, !merged]) {
					await pane.show(on);
					assertOutput(false);
				}
			});
});

test("progress updates off: one press on a merged bar loads every span once, in order", async (t) => {
	for (const count of [2, 50])
		await t.test(`${count} spans`, async (t) => {
			const pane = await mountProgressNotes(t, count);
			await pane.show(false);
			await pane.press();
			assert.deepEqual(
				pane.requests,
				pane.steps.map((step) => step.result),
			);
			assert.deepEqual(pane.rowIds(), [
				"u1",
				...pane.steps.flatMap(({ note, call }) => [note, `tool:${call}`]),
				"a1",
			]);
			assert.equal(pane.bars().length, 1, "the pressed bar is still the bar");
		});
});

test("progress updates off: a refused span offers a retry without costing the others", async (t) => {
	let down = true;
	const pane = await mountProgressNotes(t, 4, {
		refuse: (start) => down && start === "r1",
	});
	await pane.show(false);
	await pane.press();
	assert.deepEqual(
		pane.rowIds().filter((id) => id.startsWith("tool:")),
		["tool:c0", "tool:c2", "tool:c3"],
	);
	const retry = pane.container.querySelector("[data-condensed-span-retry]");
	assert.ok(retry);
	down = false;
	await act(async () => {
		retry.click();
		await Promise.resolve();
	});
	assert.deepEqual(pane.requests, ["r0", "r1", "r2", "r3", "r1"]);
	assert.ok(pane.rowIds().includes("tool:c1"));
});

test("progress updates off: a jump to a folded note opens its bar", async (t) => {
	const pane = await mountProgressNotes(t, 3);
	await pane.show(false);
	assert.equal(pane.rowIds().includes("n1"), false);
	await act(async () => {
		useVoiceStore.setState({
			reveal: { sessionId: SID, messageId: "n1", nonce: 101 },
		});
	});
	await pane.env.flushRaf();
	assert.ok(pane.rowIds().includes("n1"));
});

test("progress updates off: a wake reply's page shows the same notes raw and condensed", () => {
	const at = 40_000;
	const call = (id) => [{ id, name: "read", arguments: {} }];
	const work = [
		wakeEntry("w1", 2, at + 2),
		assistantCallsEntry("n1", 3, at + 3, call("c1"), "Checking the first."),
		toolResultEntry("r1", 4, at + 4, "c1", "read"),
		assistantCallsEntry("n2", 5, at + 5, call("c2"), "Checking the second."),
		toolResultEntry("r2", 6, at + 6, "c2", "read"),
	];
	const raw = [
		userEntry("u1", 0, at, "Check the samples"),
		assistantAnswerEntry("a1", 1, at + 1, "Waiting for the timer."),
		...work,
		assistantAnswerEntry("a2", 7, at + 7, "Both checked."),
	];
	// The shape core serves: every span of the reply is labelled `wake`, and only
	// the one holding the wake states an internal origin.
	const spans = work
		.filter(({ id }) => !id.startsWith("n"))
		.map(({ id, journal_seq: seq, ts }) => {
			const step = id !== "w1";
			return {
				id: collapsedSegmentId(id),
				run_key: "a2",
				segment_key: `seg:${id}`,
				first_id: step ? `tool:c${id.slice(1)}` : id,
				span_start_id: id,
				span_end_id: id,
				first_seq: seq,
				last_seq: seq,
				first_ts: ts,
				last_ts: ts,
				row_count: 1,
				paintable_count: 1,
				saw_work: step,
				is_step: step,
				closes_quietly: false,
				after_answer: false,
				completed: step,
				label_kind: { kind: "wake" },
				has_internal_origin: !step,
				exits_receipt_context: !step,
				internal: step
					? null
					: { receipts: 1, first_ts: ts, live: false, unsettled: false },
				group: null,
				action_count: step ? 1 : 0,
				failed_count: 0,
				worked_seconds: step ? 1 : null,
				action_buckets: step ? [{ name: "read", count: 1 }] : [],
			};
		});
	const spanIds = new Set(spans.map((span) => span.span_start_id));
	const pages = {
		raw: { entries: raw },
		condensed: {
			condensed: true,
			entries: raw.filter(({ id }) => !spanIds.has(id)),
			collapsed_segments: spans,
		},
	};
	for (const mode of ["by-turn", "by-response"])
		for (const [name, page] of Object.entries(pages)) {
			const { records } = applyHistoryPage(
				EMPTY_TRANSCRIPT,
				{ ...page, has_more: false, cursor_missing: false },
				{ authoritative: true },
			);
			const prose = (foldProgressNotes) => {
				const plan = collapsePlan(buildRows(records, []), {
					live: false,
					mode,
					foldProgressNotes,
				});
				const folded = new Set(
					plan.runs.flatMap((run) =>
						run.segments
							.filter((segment) => segment.collapsed)
							.flatMap((segment) => segment.rows.map((row) => row.record.id)),
					),
				);
				return records
					.filter(({ kind, id }) => kind === "assistant" && !folded.has(id))
					.map(({ id }) => id);
			};
			assert.deepEqual(prose(true), ["a1", "a2"], `Off ${mode} ${name}`);
			assert.deepEqual(
				prose(false),
				["a1", "n1", "n2", "a2"],
				`On ${mode} ${name}`,
			);
		}
});
