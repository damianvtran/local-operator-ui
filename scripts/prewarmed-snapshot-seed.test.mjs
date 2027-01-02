import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { build } from "esbuild";

/*
 * THE PREWARMED-SNAPSHOT SEED (`prewarmed-snapshot-seed.ts` +
 * `use-canonical-session.ts` + `desktop-api.ts`'s snapshot peek).
 *
 * Why these cases. A conversation switch used to pay TWO commits: the
 * paint-seeded mount, then the prewarmed stream's snapshot fold a microtask +
 * rAF later (the open trace's `routed`/`content`/`painted` land on that second
 * commit). The fix lets the FIRST commit be the snapshot's state when the held
 * prewarm already buffered its snapshot at mount, and makes the replay's
 * snapshot frame a no-op (its cursor is covered by the seed's). This suite pins
 * the rules that make that safe:
 *
 *   A. the peek (`peekPrewarmedSnapshot`): returns the buffered snapshot without
 *      consuming the prewarm, refuses a buffer with state-bearing frames before
 *      the snapshot (a replayed event must be folded first), refuses a
 *      delta-resume prewarm, refuses an adopted/ended record;
 *   B. the seed builder (`buildPrewarmedSnapshotSeed`) and the covered-cursor
 *      predicate (`prewarmedSnapshotCovered`): the cursor equal / behind / ahead /
 *      other-epoch cases, and the cold/attaching/empty/unverified refusals;
 *   C. the hook: mounts with the snapshot's state in its FIRST commit, the
 *      covered replay's snapshot does NOT setState again (no second commit, no
 *      second snapshot fold), a snapshot the seed does NOT cover (ahead, or
 *      another epoch) is still applied, and a peek that does not match the
 *      pane's negotiation/cursor is refused (today's path, byte-for-byte);
 *   D. the hover prewarm: `scheduleHoverPrewarm` waits a short dwell
 *      (`HOVER_PREWARM_DWELL_MS = 45 ms`) so fast pointer sweeps across rows
 *      open nothing, while sustained hovers prewarm and `cancelHoverPrewarm`
 *      clears both timer and unclaimed stream; `prewarmConversationNow`
 *      (`pointerdown`) still fires immediately with zero dwell.
 */

const QUERY_HOOKS =
	/^@shared\/hooks\/use-optional-query-client$|^@tanstack\/react-query$/;
const ANY_HOOK = /.*/;
const ALIASES = {
	"@shared": "./src/renderer/src/shared",
	"@shared/i18n": "./src/i18n",
	"@features": "./src/renderer/src/features",
};
const DEFINE = { "import.meta.env": "{}", "import.meta.env.DEV": "false" };

/* ------------------------------------------------------------------ */
/* A + B: desktop-api peek, seed builder, covered predicate            */
/* ------------------------------------------------------------------ */

const SESSION = "aabbccddeeff";

const coreBundle = await build({
	stdin: {
		contents: `
			export { prewarmSessionStream, discardPrewarmedStream, subscribeDesktopStream } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
			export { peekPrewarmedSnapshot, probePrewarmedSnapshot } from "./src/renderer/src/shared/api/local-operator/stream-prewarm-seam";
			export { parsePrewarmedSnapshotFrame, buildPrewarmedSnapshotSeed, tryBuildPrewarmedSnapshotSeed, prewarmedSnapshotCovered, seedHeldFromTranscript, snapshotPageIsPaintedTail, subordinateColdMetadata, snapshotSeedRefusal, deliveredPrewarmedSnapshotProof } from "./src/renderer/src/shared/hooks/prewarmed-snapshot-seed";
			export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: ALIASES,
	define: DEFINE,
	loader: { ".png": "dataurl", ".svg": "dataurl" },
	plugins: [
		{
			name: "capture-capabilities-query",
			setup(builder) {
				builder.onResolve({ filter: QUERY_HOOKS }, ({ path }) => ({
					path,
					namespace: "hook",
				}));
				builder.onLoad({ filter: ANY_HOOK, namespace: "hook" }, () => ({
					contents: `
						export const useOptionalQueryClient = () => ({ client: window.queryClient, provided: true });
						export const useQuery = options => options;
					`,
				}));
			},
		},
	],
});

const {
	prewarmSessionStream,
	discardPrewarmedStream,
	subscribeDesktopStream,
	recordStreamCapabilityFlags,
	peekPrewarmedSnapshot,
	probePrewarmedSnapshot,
	parsePrewarmedSnapshotFrame,
	buildPrewarmedSnapshotSeed,
	tryBuildPrewarmedSnapshotSeed,
	subordinateColdMetadata,
	prewarmedSnapshotCovered,
	seedHeldFromTranscript,
	snapshotPageIsPaintedTail,
	snapshotSeedRefusal,
	deliveredPrewarmedSnapshotProof,
	EMPTY_TRANSCRIPT,
} = await import(
	`data:text/javascript;base64,${Buffer.from(coreBundle.outputFiles[0].text).toString("base64")}`
);

function desktopRig() {
	recordStreamCapabilityFlags(null);
	const calls = [];
	const handlers = [];
	const disposed = [];
	globalThis.window = {
		api: {
			desktop: {
				stream: {
					subscribe(args, onEvent) {
						calls.push(args);
						handlers.push(onEvent);
						return {
							dispose() {
								disposed.push(args);
							},
						};
					},
				},
			},
		},
	};
	return { calls, handlers, disposed };
}

function makeFrontend(overrides = {}) {
	return {
		state_version: 1,
		session_id: SESSION,
		epoch: "owner-ep-1",
		sequence: 10,
		cwd: "/repo/work",
		conversation_title: "Prewarmed",
		conversation_title_user_set: false,
		conversation_title_forked: false,
		goal: "",
		active_agent: "coder",
		active_team: "",
		selected_model: null,
		effective_model: null,
		streaming: false,
		generation: 1,
		pending_gate: null,
		history_cursor: "e1",
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		model_catalogue: [],
		context_tokens: 4000,
		context_is_estimate: false,
		context_window: 200000,
		context_breakdown: null,
		cumulative_parent_cost: 0.1,
		subagent_cost: null,
		cost_knowledge: "exact",
		approval_mode: "auto",
		approval_provenance: "session",
		approval_global_mode: "ask",
		...overrides,
	};
}

function makeDurableEntry(id, text, ts = 1_700_000_000_000) {
	return {
		id,
		type: "message",
		ts,
		payload: { id, role: "user", content: text },
	};
}

function openFrame(seq, { gap = false, epoch = "bridge-1" } = {}) {
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "open",
		payload: {
			subscription_id: `sub-${seq}`,
			gap,
			watch_ttl_seconds: 45,
		},
	};
}

function eventFrame(seq, epoch = "bridge-1") {
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "event",
		payload: { type: "message_update", message: { id: "m1" }, delta: "x" },
	};
}

function snapshotFrame(
	seq,
	{
		cold = false,
		attaching = false,
		cursorMissing = false,
		entries = [makeDurableEntry("e1", "hello")],
		hasMore = false,
		journalGeneration,
		frontendOverrides = {},
		epoch = "bridge-1",
	} = {},
) {
	const frontend = makeFrontend(frontendOverrides);
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "snapshot",
		payload: {
			frontend: {
				state_version: 1,
				epoch: frontend.epoch,
				sequence: frontend.sequence,
				live_cursor: "",
				snapshot: frontend,
			},
			history: {
				entries,
				has_more: hasMore,
				cursor_missing: cursorMissing,
				...(journalGeneration !== undefined
					? { journal_generation: journalGeneration }
					: {}),
			},
			cold,
			cold_reason: null,
			attaching,
		},
	};
}

const IDLE_NEGOTIATION = {
	inlineUi: false,
	inlineUiProviderLogin: false,
	openFrame: false,
	journalOrder: false,
	peerJournalSource: false,
	condensed: false,
	displayMode: "by-turn",
	hideCrossSession: false,
};

function emit(handler, frame) {
	handler({ kind: "data", data: JSON.stringify(frame) });
}

test("A1 peek returns the buffered snapshot of a hover prewarm without consuming it", () => {
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "hover" });
	assert.equal(rig.calls.length, 1);
	assert.equal(rig.calls[0].sessionId, SESSION);
	const handler = rig.handlers[0];
	emit(handler, openFrame(10));
	emit(handler, snapshotFrame(12));
	const peek = peekPrewarmedSnapshot(SESSION);
	assert.ok(peek, "buffered snapshot is visible to the peek");
	assert.equal(JSON.parse(peek.data).type, "snapshot");
	assert.deepEqual(peek.negotiation, IDLE_NEGOTIATION);
	assert.equal(peek.epoch, undefined);
	assert.equal(peek.afterSeq, undefined);
	// The peek did not consume: a second read still sees it and adoption still works.
	assert.ok(peekPrewarmedSnapshot(SESSION));
	const adopted = [];
	const unsubscribe = subscribeDesktopStream({ sessionId: SESSION }, (e) =>
		adopted.push(e),
	);
	assert.equal(
		peekPrewarmedSnapshot(SESSION),
		null,
		"after adoption nothing is peekable",
	);
	unsubscribe();
	assert.equal(
		rig.calls.length,
		1,
		"the peek never opened a second connection",
	);
});

test("A2 peek refuses a buffer with a state-bearing frame before the snapshot", () => {
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "hover" });
	const handler = rig.handlers[0];
	emit(handler, openFrame(10));
	emit(handler, eventFrame(11));
	emit(handler, snapshotFrame(12));
	assert.equal(peekPrewarmedSnapshot(SESSION), null);
	discardPrewarmedStream(SESSION);
});

test("A3 peek refuses a delta-resume prewarm and an unrelated session", () => {
	const rig = desktopRig();
	prewarmSessionStream(SESSION, {
		slot: "hover",
		epoch: "cached-ep",
		afterSeq: 3,
		deltaResume: true,
	});
	assert.equal(rig.calls.length, 1);
	emit(rig.handlers[0], openFrame(4));
	emit(rig.handlers[0], snapshotFrame(5));
	assert.equal(peekPrewarmedSnapshot(SESSION), null);
	assert.equal(peekPrewarmedSnapshot("000000000000"), null);
	discardPrewarmedStream(SESSION);
});

test("B1 covered predicate: equal and behind same-epoch snapshots are covered; ahead and other epoch are not", () => {
	const seed = { epoch: "bridge-1", seq: 12 };
	assert.equal(
		prewarmedSnapshotCovered(seed, { epoch: "bridge-1", seq: 12 }),
		true,
	);
	assert.equal(
		prewarmedSnapshotCovered(seed, { epoch: "bridge-1", seq: 11 }),
		true,
	);
	assert.equal(
		prewarmedSnapshotCovered(seed, { epoch: "bridge-1", seq: 13 }),
		false,
	);
	assert.equal(
		prewarmedSnapshotCovered(seed, { epoch: "bridge-2", seq: 12 }),
		false,
	);
	assert.equal(
		prewarmedSnapshotCovered(seed, { epoch: "bridge-2", seq: 3 }),
		false,
	);
	assert.equal(
		prewarmedSnapshotCovered(null, { epoch: "bridge-1", seq: 12 }),
		false,
	);
});

test("B2 parse refuses a foreign or unverifiable snapshot frame", () => {
	const good = snapshotFrame(12);
	assert.ok(parsePrewarmedSnapshotFrame(SESSION, JSON.stringify(good)));
	assert.equal(
		parsePrewarmedSnapshotFrame("000000000000", JSON.stringify(good)),
		null,
	);
	const innerMismatch = snapshotFrame(12, {
		frontendOverrides: { session_id: "000000000000" },
	});
	assert.equal(
		parsePrewarmedSnapshotFrame(SESSION, JSON.stringify(innerMismatch)),
		null,
	);
	assert.equal(parsePrewarmedSnapshotFrame(SESSION, "{not json"), null);
	assert.equal(
		parsePrewarmedSnapshotFrame(
			SESSION,
			JSON.stringify({ ...good, type: "event" }),
		),
		null,
	);
});

test("B3 build seeds cold and attaching snapshots (flush parity) and refuses empty/cursor-missing with labels", () => {
	const buildSeed = (frame, extra = {}) =>
		buildPrewarmedSnapshotSeed({
			sessionId: SESSION,
			frame,
			projection: "raw",
			baseTranscript: EMPTY_TRANSCRIPT,
			peerSource: false,
			...extra,
		});
	const labelled = (frame, extra = {}) =>
		tryBuildPrewarmedSnapshotSeed({
			sessionId: SESSION,
			frame,
			projection: "raw",
			baseTranscript: EMPTY_TRANSCRIPT,
			peerSource: false,
			...extra,
		});
	// A cold snapshot is no longer refused: it seeds with the fold's own fields.
	const cold = buildSeed(snapshotFrame(12, { cold: true }));
	assert.ok(cold, "a cold snapshot is seedable");
	assert.equal(cold.cold, true);
	assert.equal(cold.attaching, false);
	assert.equal(cold.hydrated, true);
	assert.equal(cold.paintBusy, false);
	assert.equal(cold.cachedFrontend, null);
	// A bare `attaching` flag is NOT published as attaching: the fold publishes
	// `attaching` only for `cold && attaching`, and the seed mirrors it.
	const attachingOnly = buildSeed(snapshotFrame(12, { attaching: true }));
	assert.ok(attachingOnly);
	assert.equal(attachingOnly.cold, false);
	assert.equal(attachingOnly.attaching, false);
	// cold + attaching keeps the paint's busy claim and cached frontend, and
	// carries blank header metadata from the cached frontend (fold parity).
	const cachedFrontend = {
		conversation_title: "Cached title",
		cwd: "~/prior-cwd",
	};
	const coldAttachingFrame = snapshotFrame(12, {
		cold: true,
		attaching: true,
		frontendOverrides: { conversation_title: "", cwd: "" },
	});
	const coldAttaching = buildSeed(coldAttachingFrame, {
		cachedFrontend,
		paintBusy: true,
	});
	assert.ok(coldAttaching);
	assert.equal(coldAttaching.cold, true);
	assert.equal(coldAttaching.attaching, true);
	assert.equal(coldAttaching.paintBusy, true);
	assert.equal(coldAttaching.cachedFrontend, cachedFrontend);
	assert.equal(coldAttaching.frontend.conversation_title, "Cached title");
	assert.equal(coldAttaching.frontend.cwd, "~/prior-cwd");
	assert.deepEqual(
		subordinateColdMetadata(
			cachedFrontend,
			coldAttachingFrame.payload.frontend.snapshot,
			true,
		),
		{ conversation_title: "Cached title", cwd: "~/prior-cwd" },
	);
	// A cold snapshot with streaming false does not keep the paint's busy claim.
	const coldSettled = buildSeed(
		snapshotFrame(12, { cold: true, attaching: true }),
		{
			cachedFrontend,
			paintBusy: true,
		},
	);
	assert.equal(
		coldSettled.paintBusy,
		true,
		"streaming false keeps busy while cold+attaching",
	);
	// The refused shapes name their label.
	assert.deepEqual(labelled(snapshotFrame(12, { entries: [] })), {
		refusal: "page-empty",
	});
	assert.deepEqual(labelled(snapshotFrame(12, { cursorMissing: true })), {
		refusal: "cursor-missing",
	});
	assert.equal(buildSeed(snapshotFrame(12, { entries: [] })), null);
	assert.equal(buildSeed(snapshotFrame(12, { cursorMissing: true })), null);
});

test("B7 deliveredPrewarmedSnapshotProof vouches only for a delivered snapshot that names this session and will seed", () => {
	const good = snapshotFrame(12);
	assert.equal(
		deliveredPrewarmedSnapshotProof(SESSION, JSON.stringify(good)),
		SESSION,
		"a valid, seedable snapshot for this exact session is proof",
	);
	// Another session id: the frame's identity is checked, not just the record's.
	assert.equal(
		deliveredPrewarmedSnapshotProof("000000000000", JSON.stringify(good)),
		null,
	);
	// The inner frontend id contradicts the open: the seed would refuse it too.
	const foreignInner = snapshotFrame(12, {
		frontendOverrides: { session_id: "000000000000" },
	});
	assert.equal(
		deliveredPrewarmedSnapshotProof(SESSION, JSON.stringify(foreignInner)),
		null,
	);
	// Malformed / wrong-typed payload.
	assert.equal(deliveredPrewarmedSnapshotProof(SESSION, "not json"), null);
	assert.equal(
		deliveredPrewarmedSnapshotProof(
			SESSION,
			JSON.stringify({ ...good, type: "event" }),
		),
		null,
	);
	// Seed pre-fold refusals the pane would hit: the window must stay open.
	const refusals = [
		[snapshotFrame(12, { entries: [] }), "page-empty"],
		[snapshotFrame(12, { cursorMissing: true }), "cursor-missing"],
		[snapshotFrame(12, { epoch: "" }), "parse"],
	];
	for (const [frame, label] of refusals) {
		const data = JSON.stringify(frame);
		assert.equal(
			deliveredPrewarmedSnapshotProof(SESSION, data),
			null,
			`${label} snapshot must not prove a seeded open`,
		);
	}
	assert.equal(
		snapshotSeedRefusal(snapshotFrame(12, { entries: [] })),
		"page-empty",
	);
	assert.equal(
		snapshotSeedRefusal(snapshotFrame(12, { cursorMissing: true })),
		"cursor-missing",
	);
	assert.equal(snapshotSeedRefusal(snapshotFrame(12)), null);
	// Missing frontend / history payloads refuse as their own labels.
	const full = snapshotFrame(12);
	const noFrontend = {
		...full,
		payload: { ...full.payload, frontend: undefined },
	};
	assert.equal(snapshotSeedRefusal(noFrontend), "no-frontend");
	assert.equal(
		deliveredPrewarmedSnapshotProof(SESSION, JSON.stringify(noFrontend)),
		null,
	);
	const noHistory = {
		...full,
		payload: { ...full.payload, history: undefined },
	};
	assert.equal(snapshotSeedRefusal(noHistory), "no-history");
	assert.equal(
		deliveredPrewarmedSnapshotProof(SESSION, JSON.stringify(noHistory)),
		null,
	);
});

test("A-probe: the seed read's peek refusal carries its one-label reason", () => {
	const rig = desktopRig();
	// No prewarm held at all.
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "no-record",
	});
	// A held prewarm whose snapshot has not arrived yet.
	prewarmSessionStream(SESSION, { slot: "click" });
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "no-snapshot",
	});
	// The snapshot arrives: the probe answers ok with the same peek.
	emit(rig.handlers[0], openFrame(10));
	emit(rig.handlers[0], snapshotFrame(12));
	const probe = probePrewarmedSnapshot(SESSION);
	assert.equal(probe.ok, true);
	assert.equal(peekPrewarmedSnapshot(SESSION).data, probe.peek.data);
	discardPrewarmedStream(SESSION);
	// A state-bearing frame ahead of the snapshot refuses with its own label.
	prewarmSessionStream(SESSION, { slot: "click" });
	emit(rig.handlers[1], openFrame(10));
	emit(rig.handlers[1], eventFrame(11));
	emit(rig.handlers[1], snapshotFrame(12));
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "buffer-prefix",
	});
	discardPrewarmedStream(SESSION);
	// A delta-resume prewarm is refused with its own label.
	prewarmSessionStream(SESSION, {
		slot: "hover",
		epoch: "cached-ep",
		afterSeq: 3,
		deltaResume: true,
	});
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "delta-resume",
	});
	discardPrewarmedStream(SESSION);
});

test("B4 build folds the snapshot into the snapshot-applied seed", () => {
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello"), makeDurableEntry("e2", "world")],
		frontendOverrides: { conversation_title: "Seeded title" },
	});
	const seed = buildPrewarmedSnapshotSeed({
		sessionId: SESSION,
		frame,
		projection: "raw",
		baseTranscript: EMPTY_TRANSCRIPT,
		peerSource: false,
	});
	assert.ok(seed);
	assert.deepEqual(seed.cursor, { epoch: "bridge-1", seq: 12 });
	assert.equal(seed.hydrated, true);
	assert.equal(seed.pageProvesHistory, true);
	assert.equal(seed.cold, false);
	assert.equal(seed.attaching, false);
	assert.equal(seed.verifiedSessionId, SESSION);
	assert.equal(seed.ownerEpoch, "owner-ep-1");
	assert.equal(seed.frontend.session_id, SESSION);
	assert.equal(seed.frontend.conversation_title, "Seeded title");
	assert.equal(seed.history, frame.payload.history);
	assert.ok(seed.transcript.records.some((r) => r.id === "e1"));
	assert.ok(seed.transcript.records.some((r) => r.id === "e2"));
	assert.deepEqual(seed.subagentPulses, {});
});

test("B5 the seed fold mirrors the snapshot arm's flags: peerSource rides the pane's declaration", () => {
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	const local = buildPrewarmedSnapshotSeed({
		sessionId: SESSION,
		frame,
		projection: "raw",
		baseTranscript: EMPTY_TRANSCRIPT,
		peerSource: false,
	});
	const peer = buildPrewarmedSnapshotSeed({
		sessionId: SESSION,
		frame,
		projection: "raw",
		baseTranscript: EMPTY_TRANSCRIPT,
		peerSource: true,
	});
	assert.ok(local && peer);
	assert.notEqual(local.transcript.journalPeerSource, true);
	assert.equal(peer.transcript.journalPeerSource, true);
});

test("B6 the seed page flags match the flush's pageIsPaintedTail rule (shared helper)", () => {
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	const held = seedHeldFromTranscript(EMPTY_TRANSCRIPT);
	assert.equal(held.ids.size, 0);
	// Over held rows the page is the painted tail; over an empty base the
	// journal-tail arm also answers painted (heldIds.size === 0).
	const claim = snapshotPageIsPaintedTail(frame.payload, held);
	assert.equal(claim.paintedTail, true);
	assert.equal(claim.bridgeTail, false);
	// Someone else's held rows + has_more + a journal generation: a disjoint
	// journal tail is a BRIDGE page, not a painted tail.
	const disjoint = {
		ids: new Set(["other-row"]),
		instants: new Map([["other-row", null]]),
	};
	const bridgeFrame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
		hasMore: true,
		journalGeneration: "gen-1",
	});
	const bridgeClaim = snapshotPageIsPaintedTail(bridgeFrame.payload, disjoint);
	assert.equal(bridgeClaim.paintedTail, false);
	assert.equal(bridgeClaim.bridgeTail, true);
});

/* ------------------------------------------------------------------ */
/* D: hover prewarm starts immediately on pointerenter, cancels on leave */
/* ------------------------------------------------------------------ */

globalThis.__ocPrewarms = [];
globalThis.__ocDiscarded = [];
globalThis.__ocActive = null;

const openConversationBundle = await build({
	stdin: {
		contents: `
			export {
				HOVER_PREWARM_DWELL_MS,
				openConversation,
				scheduleHoverPrewarm,
				cancelHoverPrewarm,
				prewarmConversationNow,
			} from "./src/renderer/src/features/chat/open-conversation";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: ALIASES,
	define: DEFINE,
	plugins: [
		{
			name: "hover-fixture",
			setup(builder) {
				const stubs = [
					{
						filter: /local-operator\/desktop-api$/,
						contents: `
							export const prewarmSessionStream = (sessionId, options) => globalThis.__ocPrewarms.push({ sessionId, options });
							export const discardHoverPrewarmedStream = (sessionId) => globalThis.__ocDiscarded.push(sessionId);
							export const discardPrewarmedStream = (sessionId) => globalThis.__ocDiscarded.push(sessionId);
							export const prewarmedSessionStreamId = () => null;
						`,
					},
					{
						filter: /desktop-stream-capabilities$/,
						contents:
							"export const recordedStreamCapabilityFlags = () => null;",
					},
					{
						filter: /local-operator\/stream-prewarm-seam$/,
						contents: `
							export const probePrewarmedSnapshot = (sessionId) => {
								if (globalThis.__ocProbeThrows) throw new Error("probe failed");
								return globalThis.__ocProbe ?? { ok: false, reason: "no-record" };
							};
						`,
					},
					{
						filter: /hooks\/prewarmed-snapshot-seed$/,
						contents: `
							export const deliveredPrewarmedSnapshotProof = (sessionId, data) =>
								globalThis.__ocProof ? globalThis.__ocProof(sessionId, data) : null;
						`,
					},
					{
						filter: /store\/canonical-sessions-store$/,
						contents: `
							export const remoteOwnedId = () => false;
							export const useCanonicalSessionsStore = {
								getState: () => ({ activeSessionId: globalThis.__ocActive, sessions: [], placementFacts: null, openSession: async (sessionId, validationTicket, replyToken, callout, liveProof) => { (globalThis.__ocOpened ??= []).push({ sessionId, liveProof }); return true; }, subscribe: () => () => {}, drafts: {}, activeDraftKey: null }),
								subscribe: () => () => {},
							};
						`,
					},
					{
						filter: /store\/paint-cache$/,
						contents: `
							export const readCompatiblePaint = () => null;
							export const readPaintCursor = () => null;
							export const requestedHistoryProjection = () => "raw";
						`,
					},
					{
						filter: /utils\/path-utils$/,
						contents: 'export const getCurrentPath = () => "/chat";',
					},
					{
						filter: /open-trace$/,
						contents:
							"export const openTrace = { begin: () => 1, note: () => {}, activeSessionId: () => null, currentToken: () => null, onEnd: () => {} }; export const watchSendable = () => {};",
					},
					{
						filter: /transcript-display-mode$/,
						contents:
							'export const readCurrentTranscriptDisplayMode = () => "by-turn";',
					},
					{
						filter: /display-settings$/,
						contents:
							'export const HIDE_CROSS_SESSION_KEY = "hideCrossSession"; export const readDisplaySeed = () => ({});',
					},
				];
				for (const [index, stub] of stubs.entries()) {
					builder.onResolve({ filter: stub.filter }, () => ({
						path: `stub-${index}`,
						namespace: "oc-fixture",
					}));
				}
				const byPath = new Map(
					stubs.map((stub, index) => [`stub-${index}`, stub.contents]),
				);
				builder.onLoad({ filter: /.*/, namespace: "oc-fixture" }, (args) => ({
					contents: byPath.get(args.path),
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});

const {
	HOVER_PREWARM_DWELL_MS,
	openConversation,
	scheduleHoverPrewarm,
	cancelHoverPrewarm,
	prewarmConversationNow,
} = await import(
	`data:text/javascript;base64,${Buffer.from(openConversationBundle.outputFiles[0].text).toString("base64")}`
);

test("D1 pointerenter arms a 45 ms hover dwell; transient leaves open nothing, sustained hovers prewarm once, pointerdown opens immediately", async () => {
	assert.equal(HOVER_PREWARM_DWELL_MS, 45);
	globalThis.__ocPrewarms = [];
	globalThis.__ocDiscarded = [];
	globalThis.__ocActive = null;

	// Deterministic timer clock so dwell boundaries (< 45 ms vs >= 45 ms) are exact.
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	let nowMs = 0;
	let nextTimerId = 1;
	const timers = new Map();
	globalThis.setTimeout = (fn, delay = 0) => {
		const id = nextTimerId++;
		timers.set(id, { fn, due: nowMs + Math.max(0, Number(delay) || 0) });
		return id;
	};
	globalThis.clearTimeout = (id) => {
		timers.delete(id);
	};
	const advance = (ms) => {
		nowMs += ms;
		while (true) {
			let earliestId = null;
			let earliest = null;
			for (const [id, entry] of timers) {
				if (entry.due <= nowMs && (!earliest || entry.due < earliest.due)) {
					earliestId = id;
					earliest = entry;
				}
			}
			if (earliestId === null || earliest === null) break;
			timers.delete(earliestId);
			earliest.fn();
		}
	};

	try {
		// 1. Transient hover cancelled before 45 ms fires ZERO prewarms and cleans up timer.
		scheduleHoverPrewarm(SESSION);
		assert.equal(
			globalThis.__ocPrewarms.length,
			0,
			"nothing opens synchronously on pointerenter",
		);
		assert.equal(timers.size, 1, "one dwell timer is armed");
		advance(HOVER_PREWARM_DWELL_MS - 1);
		assert.equal(
			globalThis.__ocPrewarms.length,
			0,
			"still zero prewarms right before dwell boundary",
		);
		cancelHoverPrewarm(SESSION);
		assert.equal(timers.size, 0, "pointerleave cancels the dwell timer");
		assert.deepEqual(globalThis.__ocDiscarded, [SESSION]);
		advance(HOVER_PREWARM_DWELL_MS * 2);
		assert.equal(
			globalThis.__ocPrewarms.length,
			0,
			"a transient hover cancelled before 45 ms never fires",
		);

		// 2. Sustained hover >= 45 ms fires prewarmSessionStream exactly once.
		scheduleHoverPrewarm(SESSION);
		advance(HOVER_PREWARM_DWELL_MS);
		assert.equal(globalThis.__ocPrewarms.length, 1);
		assert.equal(globalThis.__ocPrewarms[0].sessionId, SESSION);
		assert.equal(globalThis.__ocPrewarms[0].options.slot, "hover");
		assert.equal(timers.size, 0);

		// 3. Fast pointer sweep across multiple rows within < 45 ms opens ONLY the resting row.
		globalThis.__ocPrewarms = [];
		scheduleHoverPrewarm("111111111111");
		advance(15);
		scheduleHoverPrewarm("222222222222");
		advance(15);
		scheduleHoverPrewarm(SESSION);
		assert.equal(timers.size, 1, "each new target cancels the prior row timer");
		advance(HOVER_PREWARM_DWELL_MS - 1);
		assert.equal(globalThis.__ocPrewarms.length, 0);
		advance(1);
		assert.deepEqual(
			globalThis.__ocPrewarms.map((p) => p.sessionId),
			[SESSION],
		);

		// 4. Re-entering the same row while pending does not arm a duplicate timer.
		scheduleHoverPrewarm(SESSION);
		scheduleHoverPrewarm(SESSION);
		assert.equal(timers.size, 1);
		cancelHoverPrewarm(SESSION);
		assert.equal(timers.size, 0);

		// 5. pointerdown opens IMMEDIATELY without waiting for 45 ms AND cancels pending dwell.
		globalThis.__ocPrewarms = [];
		scheduleHoverPrewarm(SESSION);
		advance(10);
		prewarmConversationNow(SESSION);
		assert.equal(
			globalThis.__ocPrewarms.length,
			1,
			"pointerdown opens at once",
		);
		assert.equal(globalThis.__ocPrewarms[0].options.slot, "hover");
		assert.equal(timers.size, 0, "pending hover dwell timer was cancelled");
		advance(HOVER_PREWARM_DWELL_MS * 2);
		assert.equal(
			globalThis.__ocPrewarms.length,
			1,
			"cancelled dwell timer does not fire a second prewarm",
		);

		// 5b. pointerdown on row B cancels row A's pending hover dwell timer.
		globalThis.__ocPrewarms = [];
		scheduleHoverPrewarm("111111111111");
		advance(10);
		prewarmConversationNow(SESSION);
		assert.deepEqual(
			globalThis.__ocPrewarms.map((p) => p.sessionId),
			[SESSION],
			"pointerdown on B prewarms B immediately",
		);
		assert.equal(timers.size, 0, "A's pending hover timer was cancelled");
		advance(HOVER_PREWARM_DWELL_MS * 2);
		assert.deepEqual(
			globalThis.__ocPrewarms.map((p) => p.sessionId),
			[SESSION],
			"A never prewarms after pointerdown on B",
		);

		// 5c. openConversation on a Cloud target cancels any pending local hover timer.
		globalThis.__ocPrewarms = [];
		scheduleHoverPrewarm("111111111111");
		advance(10);
		await openConversation(() => {}, "cloud:abc");
		assert.equal(timers.size, 0, "openConversation(cloud) cancels local hover");
		advance(HOVER_PREWARM_DWELL_MS * 2);
		assert.equal(
			globalThis.__ocPrewarms.length,
			0,
			"cancelled local hover timer never fires after opening a cloud chat",
		);

		// 6. The conversation already on screen is never prewarmed speculatively.
		globalThis.__ocPrewarms = [];
		globalThis.__ocActive = SESSION;
		scheduleHoverPrewarm(SESSION);
		assert.equal(timers.size, 0);
		prewarmConversationNow(SESSION);
		assert.equal(globalThis.__ocPrewarms.length, 0);
		globalThis.__ocActive = null;

		// 7. Cloud conversations stream from the cloud plane, not the desktop prewarm.
		globalThis.__ocPrewarms = [];
		scheduleHoverPrewarm("cloud:abc");
		advance(HOVER_PREWARM_DWELL_MS);
		assert.equal(globalThis.__ocPrewarms.length, 0);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
	}
});

test("D2 the sidebar row wires pointerenter/pointerleave/pointerdown and open-conversation enforces the 45 ms dwell", () => {
	const sidebar = readFileSync(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
		"utf8",
	);
	assert.match(
		sidebar,
		/onPointerEnter=\{\(event\) => \{[\s\S]{0,260}?event\.pointerType !== "touch"[\s\S]{0,120}?scheduleHoverPrewarm\(row\.session_id\);/,
	);
	assert.match(
		sidebar,
		/onPointerLeave=\{\(\) => \{\s*cancelHoverPrewarm\(row\.session_id\);\s*\}\}/,
	);
	assert.match(
		sidebar,
		/onPointerDown=\{\(event\) => \{\s*if \(event\.button === 0\) prewarmConversationNow\(row\.session_id\);/,
	);
	const openConversation = readFileSync(
		"src/renderer/src/features/chat/open-conversation.ts",
		"utf8",
	);
	assert.match(
		openConversation,
		/export const HOVER_PREWARM_DWELL_MS = 45;/,
		"45 ms hover dwell constant exported",
	);
	const start = openConversation.indexOf(
		"export function scheduleHoverPrewarm",
	);
	const body = openConversation.slice(start, start + 1200);
	assert.match(body, /prewarmConversationNow\(sessionId\)/);
	assert.match(
		body,
		/setTimeout\([\s\S]*?HOVER_PREWARM_DWELL_MS\)/,
		"armed with the 45 ms dwell timer",
	);
	assert.match(body, /clearTimeout\(id\)/, "and cancellable on leave");
});

/* ------------------------------------------------------------------ */
/* E: the click rule's liveProof wiring                                 */
/* ------------------------------------------------------------------ */

test("E1 openConversation hands openSession a liveProof only when the prewarm holds a delivered seedable snapshot", async () => {
	globalThis.__ocActive = null;
	globalThis.__ocProbe = { ok: true, peek: { data: "{}" } };
	globalThis.__ocProof = (sessionId) => sessionId;
	globalThis.__ocProbeThrows = false;
	globalThis.__ocOpened = [];
	try {
		await openConversation(() => {}, "aaaa1111");
		assert.deepEqual(globalThis.__ocOpened.at(-1), {
			sessionId: "aaaa1111",
			liveProof: { source: "prewarmed-snapshot", sessionId: "aaaa1111" },
		});
		// Every probe refusal keeps today's validated open (no proof passed).
		for (const reason of [
			"no-record",
			"no-snapshot",
			"ended",
			"adopted",
			"delta-resume",
			"buffer-prefix",
			"bad-frame",
		]) {
			globalThis.__ocProbe = { ok: false, reason };
			await openConversation(() => {}, "aaaa2222");
			assert.equal(
				globalThis.__ocOpened.at(-1).liveProof,
				undefined,
				`probe refusal ${reason} must not carry a proof`,
			);
		}
		// Probe ok but the snapshot does not prove this session / will not seed.
		globalThis.__ocProbe = { ok: true, peek: { data: "{}" } };
		globalThis.__ocProof = () => null;
		await openConversation(() => {}, "aaaa3333");
		assert.equal(globalThis.__ocOpened.at(-1).liveProof, undefined);
		// The proof helper receives the probe's snapshot data.
		let seen = null;
		globalThis.__ocProof = (sessionId, data) => {
			seen = { sessionId, data };
			return sessionId;
		};
		globalThis.__ocProbe = { ok: true, peek: { data: "snapshot-raw" } };
		await openConversation(() => {}, "aaaa4444");
		assert.deepEqual(seen, { sessionId: "aaaa4444", data: "snapshot-raw" });
		// A throwing probe is uncertainty: validate as today.
		globalThis.__ocProbeThrows = true;
		await openConversation(() => {}, "aaaa5555");
		assert.equal(globalThis.__ocOpened.at(-1).liveProof, undefined);
	} finally {
		globalThis.__ocProbeThrows = false;
		globalThis.__ocProbe = undefined;
		globalThis.__ocProof = undefined;
		globalThis.__ocOpened = [];
	}
});
