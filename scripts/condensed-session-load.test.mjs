import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "condensed-session-load");
const READ_ONLY_DEADLINE_RE = /Nothing was read/;

const bundle = await build({
	stdin: {
		contents: `
export {
	desktopEndpoint,
	desktopRequestDeadlineDetail,
	desktopRequestSchema,
} from "./src/shared/desktop-contract";
export {
	EMPTY_TRANSCRIPT,
	applyHistoryPage,
	applyHistorySpan,
	collapsedSegmentId,
	reanchorCandidate,
} from "./src/renderer/src/features/chat/canonical/transcript-reducer";
export {
	agentTurnHeads,
	buildRows,
	runsOf,
} from "./src/renderer/src/features/chat/canonical/transcript-rows";
export {
	cyclesOf,
	partitionRun,
} from "./src/renderer/src/features/chat/canonical/turn-segments";
export { collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";
export { visibleRecords } from "./src/renderer/src/features/chat/canonical/cross-session-visibility";
export { openFrameCoversHeld } from "./src/renderer/src/features/chat/canonical/open-frame";
export {
	__resetPaintCache,
	readPaint,
	writePaint,
} from "./src/renderer/src/shared/store/paint-cache";
export { needsNarrationModeReload } from "./src/renderer/src/shared/hooks/use-canonical-session";
export {
	prewarmSessionStream,
	subscribeDesktopStream,
} from "./src/renderer/src/shared/api/local-operator/desktop-api";
export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	external: ["react"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".png": "dataurl", ".svg": "dataurl" },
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
	EMPTY_TRANSCRIPT,
	applyHistoryPage,
	applyHistorySpan,
	collapsedSegmentId,
	reanchorCandidate,
	agentTurnHeads,
	buildRows,
	runsOf,
	collapsePlan,
	visibleRecords,
	openFrameCoversHeld,
	__resetPaintCache,
	readPaint,
	writePaint,
	needsNarrationModeReload,
	prewarmSessionStream,
	subscribeDesktopStream,
	recordStreamCapabilityFlags,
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
