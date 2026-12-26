import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { build, transform } from "esbuild";

const ROOT = process.cwd();

/** The picker namespace's English strings, for the `t` seam below. */
const PICKERS_ENGLISH = JSON.parse(
	readFileSync(
		join(ROOT, "src/i18n/catalogues/en/ui.chat.pickers.json"),
		"utf8",
	),
);

/** The shipped picker module, for the call-site facts this file pins as source. */
const PICKERS =
	"src/renderer/src/features/chat/pickers/destination-pickers.tsx";
/** The dispatcher, for the two sessionless doors and the premium flag they carry. */
const DISPATCH = "src/renderer/src/features/chat/components/slash-dispatch.ts";

/*
 * A NEW conversation's model and effort pick: what it resolves through, what it
 * records, and what it sends.
 *
 * `composer-readings.test.mjs` pins what the draft's chips RENDER (inert where
 * the backend cannot select, controls where it can, and the copy each state
 * gets). This file pins the other half, which no markup can show: that a pick is
 * resolved by the backend before it is recorded, that the resolution the strip
 * shows is the CHOSEN model's, and that the first turn is created on it — while a
 * pane nobody picked on sends the request body it always sent.
 *
 * Why the store rather than the strip: the selection's whole journey is draft
 * state -> `sessions.preview` -> `sessions.create`, and only the store performs
 * the second and third legs. The transport is stubbed at `window.api.desktop`,
 * which is the real IPC seam the renderer uses in Electron; the requests it
 * records are then projected through the SHIPPED `desktopEndpoint`, so what is
 * asserted about the wire is the app's own projection rather than a fixture's
 * idea of it.
 *
 * The byte-identity claim in requirement 6 is asserted literally: the body of a
 * create from a pane that never picked is deep-equal to the body this app sent
 * before the draft's chips could open, and it carries no `model` key at all —
 * absent, never null.
 */

/** One recorded desktop request, with the wire request it projects to. */
const calls = [];
let reply = () => ({ result: null });
// Browser imports now subscribe to storage events. Use a real event target,
// not a partial Window lookalike that crashes before draft assertions run.
globalThis.window = Object.assign(new EventTarget(), {
	api: {
		desktop: {
			request: async (request) => {
				calls.push(request);
				return { status: 200, body: reply(request) };
			},
		},
	},
});
// `persist` reads the default storage at store creation; Node has no
// localStorage, and zustand warns without one. An in-memory stub keeps the
// import quiet without changing what the store does with it.
const persisted = new Map();
globalThis.localStorage = {
	getItem: (key) => persisted.get(key) ?? null,
	setItem: (key, value) => persisted.set(key, value),
	removeItem: (key) => persisted.delete(key),
};

const bundle = await build({
	stdin: {
		contents: `
			export {
				fastUnavailableSentence,
				NO_DRAFT_TARGET,
				draftModelForWire,
				draftPreviewKey,
				draftPreviewQuery,
				effortCarry,
				fastModelPickNotice,
				fastPickFailure,
				fetchDraftPreview,
				pickResultText,
				selectionFromModel,
				selectionSelector,
			} from "./src/renderer/src/features/chat/draft-selection";
			export {
				DesktopControlError,
			} from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract";
			export {
				bandReadings,
				effortDisplay,
				effortLadder,
				effortLevel,
				effortState,
				modelSelector,
				specUnresolved,
			} from "./src/renderer/src/features/chat/session-status/session-model";
			export { errorText } from "./src/renderer/src/features/chat/pickers/use-picker-backend";
			/*
			 * The REAL negotiation predicate, for the picker harness below: the
			 * shipped pickers now ask it whether the backend carries a draft's dial,
			 * and a hand-written stub would be the second copy of a rule that drifts.
			 * The capability DOCUMENT is the harness's (one fixture), the predicate is
			 * the app's.
			 */
			export { desktopFeatureEnabled } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export {
				admitChatDraft,
				useCanonicalSessionsStore,
			} from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { panePlacement } from "./src/renderer/src/features/chat/device/chat-device-model";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export {
				draftRouteRefusal,
				sessionlessActionData,
			} from "./src/renderer/src/features/chat/components/slash-dispatch";
			export { draftFastReading } from "./src/renderer/src/features/chat/pickers/destination-pickers";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	// Same bounded boundary as appearance-picker-dom: real app modules are
	// bundled; installed third-party packages are required once, not embedded.
	// No theme/store implementation is stubbed to hide a browser contract.
	packages: "external",
	format: "cjs",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	write: false,
});

const fixtureModule = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	createRequire(import.meta.url),
	fixtureModule,
	fixtureModule.exports,
);
const {
	NO_DRAFT_TARGET,
	DesktopControlError,
	fastUnavailableSentence,
	admitChatDraft,
	bandReadings,
	draftModelForWire,
	desktopEndpoint,
	desktopFeatureEnabled,
	desktopRequestSchema,
	draftFastReading,
	draftPreviewKey,
	draftPreviewQuery,
	draftRouteRefusal,
	effortCarry,
	effortDisplay,
	effortLadder,
	effortLevel,
	effortState,
	errorText,
	fastModelPickNotice,
	fastPickFailure,
	fetchDraftPreview,
	modelSelector,
	pickResultText,
	panePlacement,
	selectionFromModel,
	selectionSelector,
	sessionlessActionData,
	specUnresolved,
	useConversationInputStore,
	useCanonicalSessionsStore,
} = fixtureModule.exports;

const CWD = "/tmp/example";
const UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

/** The pick a chip records: a catalogue row's provider/model and no rung. */
const PICKED = {
	provider: "openrouter",
	model_id: "openai/gpt-5-mini",
	reasoning_effort: null,
};
const PICKED_RUNG = { ...PICKED, reasoning_effort: "high" };
/**
 * The same pick with the FAST dial on (issue #1265): the third field the draft's
 * selection can carry, recorded by `FastPicker`'s draft branch.
 */
const PICKED_FAST = { ...PICKED, fast_mode: true };

/** The canonical state `sessions.preview` answers with, for whatever was asked. */
const frame = (model) => ({
	state_version: 1,
	epoch: "epoch",
	sequence: 0,
	snapshot: {
		session_id: "",
		selected_model: model,
		effective_model: model,
		context_tokens: null,
		context_window: 400_000,
	},
	live_cursor: null,
});

const SPEC = {
	provider: "openrouter",
	model_id: "openai/gpt-5-mini",
	display_name: "OpenAI: GPT-5 Mini",
	reasoning: true,
	reasoning_effort: null,
	reasoning_efforts: ["minimal", "low", "medium", "high"],
	context_window: 400_000,
};

/** Every recorded request, projected to the HTTP call it would make. */
function wire() {
	return calls.map((request) => desktopEndpoint(request));
}

function lastWire() {
	return wire().at(-1);
}

/* ---- the pick is resolved by the backend, for the CHOSEN selection -------- */

test("a pick is resolved through sessions.preview with the chosen model, not the picker's row", async () => {
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.preview"
			? { result: { frontend: frame(request.model ? SPEC : null) } }
			: { result: null };

	const resolved = await fetchDraftPreview({ cwd: CWD, model: PICKED_RUNG });

	// The request: the preview op, the pane's directory, and the selection.
	assert.deepEqual(lastWire(), {
		path: "/v1/desktop/sessions/preview",
		method: "POST",
		body: {
			request_id: lastWire().body.request_id,
			cwd: CWD,
			model: PICKED_RUNG,
		},
	});
	assert.match(lastWire().body.request_id, /^[0-9a-f-]{36}$/);
	// The answer the pane will read: the backend's own resolution for that model.
	assert.deepEqual(resolved.snapshot.selected_model, SPEC);
});

test("the query key carries the selection, so the pane cannot keep the previous model's readings", () => {
	const base = { cwd: CWD, target: { kind: "agent", name: "reviewer" } };
	const none = draftPreviewKey(base);
	const picked = draftPreviewKey({ ...base, model: PICKED });
	const rung = draftPreviewKey({ ...base, model: PICKED_RUNG });
	const fast = draftPreviewKey({ ...base, model: PICKED_FAST });
	const dialOff = draftPreviewKey({
		...base,
		model: { ...PICKED, fast_mode: false },
	});
	assert.notDeepEqual(none, picked);
	assert.notDeepEqual(picked, rung, "a rung is part of what is being asked");
	/*
	 * The dial too (issue #1265): `sessions.preview` publishes the fast state the
	 * body asked for (`_preview_birth_model`), so a pick on the same model must not
	 * reuse the entry whose snapshot says the dial is off — the mark would stay on
	 * the old state and the pick would look like it did nothing.
	 */
	assert.notDeepEqual(picked, fast, "the dial is part of what is being asked");
	assert.notDeepEqual(
		picked,
		dialOff,
		"`off` is a choice, not the absence of one",
	);
	// The same selection is the same entry: the picker's re-read and the pane's
	// reading must be ONE cache entry, which is what makes them one answer.
	assert.deepEqual(picked, draftPreviewKey({ ...base, model: { ...PICKED } }));
	assert.ok(picked.includes("openrouter/openai/gpt-5-mini"));
	// The empty target differs from a staged one: a draft re-staged onto another
	// agent is a different question.
	assert.notDeepEqual(draftPreviewKey({ cwd: CWD }), none);
});

test("an unpicked draft asks with no model field at all", () => {
	assert.deepEqual(
		desktopEndpoint({
			op: "sessions.preview",
			requestId: UUID,
			cwd: CWD,
		}).body,
		{ request_id: UUID, cwd: CWD },
	);
	assert.deepEqual(draftPreviewKey({ ...NO_DRAFT_TARGET, model: null }), [
		"desktop",
		"session-preview",
		"",
		null,
		null,
		null,
		null,
		// The fast dial (issue #1265) is a slot of its own, because the preview's
		// identity publishes the dial the body asked for. `null` here is "nobody
		// asked", the same absence an unpicked pane's request body carries.
		null,
	]);
});

/* ---- what a selection IS, spelled once ----------------------------------- */

test("a selection is read off the spec, and a blank rung is no rung", () => {
	assert.deepEqual(selectionFromModel(SPEC), {
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		reasoning_effort: null,
	});
	assert.deepEqual(selectionFromModel({ ...SPEC, reasoning_effort: " low " }), {
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		reasoning_effort: "low",
	});
	// The word `auto` is the picker's vocabulary for a state, not a rung: the wire
	// says `null` and the backend resolves the model's own default.
	assert.equal(
		selectionFromModel({ ...SPEC, reasoning_effort: "" })?.reasoning_effort,
		null,
	);
	// Two empty halves name nothing rather than interpolating `/`.
	assert.equal(selectionFromModel({ provider: "", model_id: "x" }), null);
	assert.equal(selectionSelector(PICKED), "openrouter/openai/gpt-5-mini");
	assert.equal(selectionSelector(null), null);
	// A ladder is what the wire carried, and nothing is invented for it.
	assert.deepEqual(effortLadder(SPEC), ["minimal", "low", "medium", "high"]);
	assert.deepEqual(effortLadder({ ...SPEC, reasoning_efforts: [] }), []);
	assert.deepEqual(effortLadder(null), []);
});

/* ---- the fast dial rides the selection (issue #1265) ---------------------- */

/*
 * The draft half of the fix, driven through the SHIPPED store actions: the
 * picker's `select` is `setDraftModel` (`chat-page.tsx` hands it the pane), and
 * `admitChatDraft` is the send that performs the create. So recording
 * `{...selection, fast_mode: true}` and sending it are the two legs the dialog
 * depends on, and both are asserted on the projected WIRE rather than on the
 * store's memory of them.
 */
test("a fast pick rides the create, and a pane that never picked one sends no dial", async () => {
	const store = useCanonicalSessionsStore.getState();
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.create"
			? { result: { session_id: "abcdef123456", binding: { kind: "none" } } }
			: { result: {} };

	/*
	 * The capability the pane publishes (`setDraftFastCarries`). Stated here
	 * because the create now asks it (round 2's F1 follow-up): this half is the
	 * backend that CARRIES the field, which is the only one the dial may reach.
	 */
	store.setDraftFastCarries(true);
	const key = store.stageDraft();
	// What FastPicker's draft branch records: the pane's selection, dial on.
	store.setDraftModel(key, PICKED_FAST);
	await admitChatDraft(key, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	const create = wire().find((call) => call.path === "/v1/desktop/sessions");
	assert.deepEqual(create?.body.model, PICKED_FAST);
	assert.equal(
		create?.body.model.fast_mode,
		true,
		"the dial has to reach sessions.create, or the conversation is born standard",
	);

	// A pane whose model was picked but whose dial was never touched still omits
	// the key: `false` would be a tier choice the user never made.
	calls.length = 0;
	const plainKey = store.stageDraft();
	store.setDraftModel(plainKey, PICKED);
	await admitChatDraft(plainKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	const plainCreate = wire().find(
		(call) => call.path === "/v1/desktop/sessions",
	);
	assert.deepEqual(plainCreate?.body.model, PICKED);
	assert.ok(
		!("fast_mode" in plainCreate.body.model),
		"an untouched dial must be absent, never `false`",
	);

	/*
	 * ROUND 2'S F1 FOLLOW-UP, end to end: the same row, sent by a backend that
	 * cannot carry the field. The dial is dropped from the REQUEST (the core's
	 * `DraftModel` is `extra="forbid"`, so keeping it would refuse the model and
	 * the effort rung with it) and the ROW keeps the user's choice untouched.
	 */
	calls.length = 0;
	store.setDraftFastCarries(false);
	const replayKey = store.stageDraft();
	store.setDraftModel(replayKey, PICKED_FAST);
	assert.deepEqual(
		useCanonicalSessionsStore.getState().drafts[replayKey].model,
		PICKED_FAST,
		"the strip must not be what discards the choice: only the request is filtered",
	);
	await admitChatDraft(replayKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	const replayCreate = wire().find(
		(call) => call.path === "/v1/desktop/sessions",
	);
	assert.deepEqual(replayCreate?.body.model, PICKED);
	assert.ok(
		!("fast_mode" in replayCreate.body.model),
		"an older core would 422 the WHOLE body, so the field cannot be sent",
	);
	// And the sentence the pane shows for it is the exported one, not a literal
	// somewhere else: the strip and the pick cannot name two different facts.
	assert.equal(
		fastUnavailableSentence(),
		"Fast mode is off: this version of the Local Operator service cannot carry it.",
	);
	// Back to the fail-closed default the store ships with, for the tests below.
	store.setDraftFastCarries(false);
});

test("a draft's preview resolves the dial it was asked for", async () => {
	calls.length = 0;
	reply = () => ({ result: { frontend: frame({ ...SPEC, fast_mode: true }) } });
	const resolved = await fetchDraftPreview({
		cwd: CWD,
		model: PICKED_FAST,
	});
	const preview = lastWire();
	assert.equal(preview.path, "/v1/desktop/sessions/preview");
	assert.equal(preview.body.model.fast_mode, true);
	/*
	 * The reading the picker paints comes back off the RESOLUTION, not off the
	 * request: `draftFastReading` reads `fastModeState` of the resolved identity,
	 * which is also the spec the strip's chip badges. A model that reports no tier
	 * answers `null` there, and the pick is refused rather than claimed.
	 */
	assert.equal(bandReadings(resolved.snapshot, null).identity.fast_mode, true);
});

test("a backend without draft_fast is never SENT the dial, and a capable one is (round 2's F1 replay half)", async () => {
	/*
	 * A row persisted on a capable build replays `fast_mode: true` into the preview
	 * and the create. The core's draft model is `extra="forbid"`, so an older
	 * backend refuses the WHOLE body - the pane would not even resolve a model. The
	 * filter lives at the senders (`draftPreviewQuery`, and the store's create),
	 * and this drives the SHIPPED query rather than the helper alone.
	 */
	calls.length = 0;
	reply = () => ({
		result: { frontend: frame({ ...SPEC, fast_mode: false }) },
	});
	await draftPreviewQuery({ cwd: CWD, model: PICKED_FAST }, false).queryFn();
	const filtered = lastWire();
	assert.equal(filtered.path, "/v1/desktop/sessions/preview");
	assert.deepEqual(filtered.body.model, PICKED);
	assert.ok(
		!("fast_mode" in filtered.body.model),
		"the field must not reach a backend that would 422 the whole body",
	);
	/*
	 * ONE CACHE ENTRY, and it is the same one the filtered selection has. A key
	 * built from the unfiltered model would cache two answers to one question, and
	 * the pickers read the pane's entry by key.
	 */
	assert.deepEqual(
		draftPreviewQuery({ cwd: CWD, model: PICKED_FAST }, false).queryKey,
		draftPreviewQuery({ cwd: CWD, model: PICKED }, true).queryKey,
	);

	calls.length = 0;
	await draftPreviewQuery({ cwd: CWD, model: PICKED_FAST }, true).queryFn();
	assert.equal(
		lastWire().body.model.fast_mode,
		true,
		"a capable backend still gets the dial - the guard is not a feature removal",
	);
});

test("the wire filter drops a dial only when it has one to drop", () => {
	/* Identity, not a copy: the ordinary body stays byte-for-byte what every
	 * caller sent before the field existed. */
	assert.equal(draftModelForWire(PICKED, false), PICKED);
	assert.equal(draftModelForWire(PICKED_FAST, true), PICKED_FAST);
	assert.deepEqual(draftModelForWire(PICKED_FAST, false), PICKED);
	assert.equal(draftModelForWire(null, false), null);
	assert.equal(draftModelForWire(undefined, false), null);
});

/* ---- the first turn is created on the selection --------------------------- */

test("the first turn is created on the picked model, and an unpicked pane sends the same body as always", async () => {
	const store = useCanonicalSessionsStore.getState();

	// PICKED: the pane's chips were used.
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.create"
			? { result: { session_id: "abcdef123456", binding: { kind: "none" } } }
			: { result: {} };
	const pickedKey = store.stageDraft();
	store.setDraftModel(pickedKey, PICKED);
	const pickedId = await admitChatDraft(pickedKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(pickedId, "abcdef123456");
	const create = wire().find((call) => call.path === "/v1/desktop/sessions");
	assert.deepEqual(create?.body.model, PICKED);
	// And the message itself is addressed to the session that create returned.
	assert.ok(
		wire().some(
			(call) => call.path === `/v1/desktop/sessions/${pickedId}/messages`,
		),
	);

	// NEVER PICKED: the body is the one this app sent before a chip could open.
	calls.length = 0;
	const plainKey = store.stageDraft();
	const plainId = await admitChatDraft(plainKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(plainId, "abcdef123456");
	const plainCreate = wire().find(
		(call) => call.path === "/v1/desktop/sessions",
	);
	assert.deepEqual(plainCreate?.body, {
		request_id: plainCreate.body.request_id,
		cwd: CWD,
	});
	assert.ok(
		!("model" in plainCreate.body),
		"an unpicked draft must omit `model` rather than send null",
	);
});

test("a changed create body gets a fresh at-most-once key, and only before a session exists", () => {
	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	const before = useCanonicalSessionsStore.getState().drafts[key];

	store.setDraftModel(key, PICKED);
	const after = useCanonicalSessionsStore.getState().drafts[key];
	assert.deepEqual(after.model, PICKED);
	// The create body changed, so re-sending the old request id would be a 409
	// from a receipt that hashes the whole body: a changed pick is a new intent.
	assert.notEqual(after.createRequestId, before.createRequestId);
	// The admission id addresses the message, not the model: it must not move.
	assert.equal(after.admissionRequestId, before.admissionRequestId);

	// Once a session exists the create is behind us, and its id stays pinned so a
	// replay of that request remains an idempotent replay.
	store.updateDraft(key, { sessionId: "abcdef123456" });
	const pinned =
		useCanonicalSessionsStore.getState().drafts[key].createRequestId;
	store.setDraftModel(key, PICKED_RUNG);
	assert.deepEqual(
		useCanonicalSessionsStore.getState().drafts[key].model,
		PICKED_RUNG,
	);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].createRequestId,
		pinned,
	);
});

test("a changed DESTINATION gets a fresh at-most-once key too, and a same-value pick does not", () => {
	/*
	 * Agent review round 2, R2-2, and it is the rule directly above one field over:
	 * `peer` rides the create body (`desktop-contract.ts`), and the server keys its
	 * receipt on a hash of that WHOLE body. Two mesh refusals KEEP the claim rather
	 * than releasing it (`relay_unavailable`, `peer_unreachable`), so a destination
	 * change after one of them used to re-send the same `createRequestId` with a
	 * different body - a `ReceiptConflict` for the life of that pane, against the
	 * app's own advice to retry with the same draft. This is the action's test; the
	 * call site is pinned in `chat-device-model.test.mjs`.
	 */
	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	const unpicked = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(unpicked.peer, undefined);
	store.setDraftPeer(key, "d_build");
	const aimed = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(aimed.peer, "d_build");
	assert.notEqual(aimed.createRequestId, unpicked.createRequestId);
	// The admission id addresses the message, not the destination: it must not move.
	assert.equal(aimed.admissionRequestId, unpicked.admissionRequestId);

	/*
	 * THE WARM INTENT GOES WITH THE KEY: the mint engaged a runtime on THIS device
	 * (`sessions.draft`) and v1 does not re-aim one at a peer, so a stale `warmId`
	 * would have the next send adopt a draft for the destination the row just left.
	 */
	store.updateDraft(key, { warmId: "w_1", draftRequestId: "d_req" });
	store.setDraftPeer(key, "d_pixel");
	const reaimed = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(reaimed.peer, "d_pixel");
	assert.equal(reaimed.warmId, undefined);
	assert.notEqual(reaimed.draftRequestId, "d_req");

	/*
	 * THE SAME DESTINATION IS NOT A CHANGE. The self row is a real press that means
	 * "this device", so a guard is what keeps a press that picked nothing new from
	 * re-minting the id and dropping a warm intent for a request that has not changed.
	 */
	const settled = reaimed.createRequestId;
	store.setDraftPeer(key, "d_pixel");
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].createRequestId,
		settled,
	);

	// Clearing it IS a change: this device is a different body.
	store.setDraftPeer(key, null);
	const home = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(home.peer, undefined);
	assert.notEqual(home.createRequestId, settled);

	// And once a session exists the create is behind us: its id stays pinned.
	store.updateDraft(key, { sessionId: "abcdef123456" });
	const pinned =
		useCanonicalSessionsStore.getState().drafts[key].createRequestId;
	store.setDraftPeer(key, "d_build");
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].peer,
		"d_build",
	);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].createRequestId,
		pinned,
	);
});

test("a create that named a peer stamps the peer on the session row; a local create's row says nothing new", async () => {
	/*
	 * THE STORE HALF OF THE REVERT DEFECT (operator report, 2026-09-30). On create
	 * success the send patches `sessionId` and, once the message lands,
	 * `finishDraft` retires the row the destination lived on - so the placement
	 * fact the chip needs after the send must be ON THE SESSION ROW, written by
	 * the one action that knows the create named a peer. The fields are the
	 * wire's own (`SessionCatalogueRow.locality`/`owner_device`), which is what
	 * the chat header's slot reads back (`chat-device-slot.tsx`).
	 */
	const store = useCanonicalSessionsStore.getState();

	// AIMED: the peer pick rides the create body (the destination test above)
	// AND lands on the row that create mints.
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.create"
			? { result: { session_id: "facefeed0001", binding: { kind: "none" } } }
			: { result: {} };
	const aimedKey = store.stageDraft();
	store.setDraftPeer(aimedKey, "d_build");
	const aimedId = await admitChatDraft(aimedKey, {
		text: "what OS are you on",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(aimedId, "facefeed0001");
	const aimedRow = useCanonicalSessionsStore
		.getState()
		.sessions.find((row) => row.session_id === aimedId);
	assert.equal(aimedRow?.locality, "remote");
	assert.equal(aimedRow?.owner_device, "d_build");

	// NEVER PICKED: no placement fields AT ALL - absent, not null - so the row is
	// the one every pre-peer create has always written.
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.create"
			? { result: { session_id: "facefeed0002", binding: { kind: "none" } } }
			: { result: {} };
	const plainKey = store.stageDraft();
	const plainId = await admitChatDraft(plainKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(plainId, "facefeed0002");
	const plainRow = useCanonicalSessionsStore
		.getState()
		.sessions.find((row) => row.session_id === plainId);
	assert.ok(plainRow, "the create's row is on the list");
	assert.ok(
		!("locality" in plainRow),
		"a local create's row carries no locality",
	);
	assert.ok(!("owner_device" in plainRow), "...and no owner");
});

test("a move's receipt settles the row it lands on, so a dismissal cannot resurrect the old placement", () => {
	/*
	 * AGENT REVIEW ROUND 1, F1 - the reproducing chain, at the seam that missed
	 * it: pick a peer, send, RECALL the conversation home, dismiss the arrival
	 * notice. The dismissal drops the pane's move record; what the chip falls to
	 * is this row, and before `settlePlacement` nothing ever rewrote the create
	 * stamp - so the chip claimed `On cloud-node-1` over a conversation already
	 * back on this device. The store half is asserted here; the call sites are
	 * the two `moved` branches (`chat-device-slot.tsx`, `chat-device-notice.tsx`)
	 * and the chain itself is driven end to end by the evidence rig.
	 */
	const store = useCanonicalSessionsStore.getState();
	const rowOf = (id) =>
		useCanonicalSessionsStore
			.getState()
			.sessions.find((row) => row.session_id === id);
	/* The slot's own gate, rebuilt from the code it runs (`chat-device-slot.tsx`). */
	const slotHost = (row) =>
		row?.locality === "remote" &&
		typeof row.owner_device === "string" &&
		row.owner_device
			? { deviceId: row.owner_device, name: "build-box" }
			: null;
	const placementFor = (row) =>
		panePlacement({
			draft: null,
			host: slotHost(row),
			move: undefined,
			reachableFor: () => true,
		}).kind;

	// A conversation born on the peer, exactly as the create stamp writes it.
	store.upsertSession({
		session_id: "5e771ed0001",
		title: "a recalled conversation",
		locality: "remote",
		owner_device: "d_build",
	});
	assert.equal(placementFor(rowOf("5e771ed0001")), "remote");

	// The RECALL's receipt - the wire's own "where it lives NOW" - settles it.
	store.settlePlacement("5e771ed0001", {
		locality: "local",
		owner_device: "d_self0001",
	});
	const home = rowOf("5e771ed0001");
	assert.equal(home?.locality, "local");
	assert.equal(home?.owner_device, "d_self0001");
	// ...with the dismissal (no move record) the chip now reads home, not the stale mark.
	assert.equal(placementFor(home), "local");
	// The settle is a SETTLE: the row's other facts are its own.
	assert.equal(home?.title, "a recalled conversation");

	// A MOVE-OUT settles the other way: same action, opposite receipt.
	store.settlePlacement("5e771ed0001", {
		locality: "remote",
		owner_device: "d_build",
	});
	assert.equal(placementFor(rowOf("5e771ed0001")), "remote");

	// A ROW THE LIST DOES NOT CARRY IS NOT INVENTED by a receipt.
	const before = useCanonicalSessionsStore.getState().sessions.length;
	store.settlePlacement("n0t0nth3l1st", {
		locality: "local",
		owner_device: "d_self0001",
	});
	assert.equal(useCanonicalSessionsStore.getState().sessions.length, before);
});

test('every transfer "moved" branch settles the row it lands on (agent review round 2, R2-1)', () => {
	/*
	 * THE GUARD THE MISS NEEDED. R2-1 was a THIRD move site - the Mesh tab's own
	 * `run` - that landed a recall without settling the row, so the chat header's
	 * chip kept claiming the peer for a conversation that was home (and the
	 * offload direction mirrored it). The rule the fix states - "the receipt owns
	 * the row's placement once a move lands" - holds at every site that lands a
	 * move, not only the two the operator's report happened to flow through, so
	 * this enumerates them instead of trusting a list to stay right.
	 *
	 * THE DISCRIMINATOR IS `outcome.kind === "moved"`, the transfer outcome's own
	 * branch: the placement model's `move?.kind` and the Mesh report's
	 * `moveReport.kind` read `"moved"` too, and neither lands a move, so keying on
	 * a bare `"moved"` would demand settling from the wrong places. A site that
	 * answers a receipt is exactly a site that must correct the row.
	 */
	const root = join(ROOT, "src/renderer/src");
	const walk = (dir) => {
		const out = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) out.push(...walk(full));
			else if (/\.tsx?$/.test(entry.name)) out.push(full);
		}
		return out;
	};
	const carriers = walk(root).filter((file) =>
		/outcome\.kind === "moved"/.test(readFileSync(file, "utf8")),
	);
	assert.ok(
		carriers.length >= 3,
		`expected the chat's two move sites and the Mesh tab's, found ${carriers.length}`,
	);
	const missing = carriers
		.filter((file) => !/settlePlacement\(/.test(readFileSync(file, "utf8")))
		.map((file) => file.replace(`${root}/`, ""));
	assert.deepEqual(
		missing,
		[],
		"these files answer a transfer receipt without settling the row it landed on - the chip keeps the old placement until a dismissal loses it",
	);
});

test("a pick on a discarded pane records nothing, and never resurrects the row", () => {
	const store = useCanonicalSessionsStore.getState();
	const gone = "draft:00000000-0000-4000-8000-000000000000";
	assert.equal(useCanonicalSessionsStore.getState().drafts[gone], undefined);
	store.setDraftModel(gone, PICKED);
	assert.equal(useCanonicalSessionsStore.getState().drafts[gone], undefined);
	store.setDraftPeer(gone, "d_build");
	assert.equal(useCanonicalSessionsStore.getState().drafts[gone], undefined);
});

/* ---- the pickers' draft branch ------------------------------------------- */

test("each picker routes a draft's pick through one resolver, and never through a session command", () => {
	/*
	 * Asserted on the source, and the reason is the instrument's limit rather than
	 * a preference: the interaction this pins needs a DOM, and this repo ships no
	 * DOM test environment (the read-only render checks use `renderToStaticMarkup`,
	 * which cannot click). What the source CAN prove is the shape the defects would
	 * have to change first: one resolver for both readings, the store written only
	 * after the backend answered, the rung cleared on a model pick and kept on an
	 * effort pick, no session command anywhere in draft mode, and no default-writing
	 * control on a draft at all.
	 */
	const picker = readFileSync(
		join(
			ROOT,
			"src/renderer/src/features/chat/pickers/destination-pickers.tsx",
		),
		"utf8",
	);

	// One resolver, mounted by all three draft-capable pickers: the model and effort
	// dialogs the strip's chips open, and `/fast` (issue #1265).
	assert.equal([...picker.matchAll(/useDraftPick\(draft, note\)/g)].length, 3);
	// Resolved by the backend BEFORE it is recorded: the strip must never paint a
	// choice the backend refused, and the readings must be the resolved ones.
	const resolve = picker.slice(
		picker.indexOf("const pick = useCallback"),
		picker.indexOf("return { pick, busy, result, selection, target, refuse }"),
	);
	const preview = resolve.indexOf(
		"const resolved = await queryClient.fetchQuery",
	);
	const select = resolve.search(/draft\.select\(\s*chosen,/);
	assert.ok(
		preview > 0 && select > preview,
		"the selection is recorded only after the candidate preview answered (not just the carry probe)",
	);
	assert.match(resolve, /refused: /);
	/*
	 * Review round 1, R2 and R6.
	 *
	 * A confirmed pick is remembered until the pane publishes its own model.
	 * The later overlap tests drive this distinction; this assertion also pins
	 * the receipt coming only after the owner preview and pane accepted it.
	 */
	assert.ok(
		resolve.indexOf("setPicked({ base: seed, selection: chosen })") > select,
	);
	assert.match(
		picker,
		/draftPreviewQuery\(\s*draftPick\.target \?\? NO_DRAFT_TARGET,\s*draftPick\.carriesFast,?\s*\)/,
		"both dialogs resolve for the selection in force, not the prop they opened on - and through the wire filter (round 2's F1 follow-up)",
	);
	/*
	 * R6: an effort rung with no model behind it is refused OUT LOUD. `pick` takes a
	 * null selection and says so ("This pane has not resolved a model to change") rather
	 * than the click doing nothing, and the effort caller passes null explicitly
	 * instead of an early `return`.
	 */
	assert.match(resolve, /if \(!next\)/);
	assert.match(
		resolve,
		/ui\.chat\.pickers\.destination_pickers\.this_pane_has_not_resolved_a_model_to_change/,
		"the refusal reads the extracted sentence rather than a literal",
	);
	assert.doesNotMatch(
		picker,
		/draft\.target\.model \?\? selectionFromModel\(model\)/,
		"the effort pick reads the remembered selection, not the prop",
	);

	/*
	 * A model pick no longer SILENTLY discards the effort rung the user chose
	 * (UX U1, design D7 - the same defect from the copy side).
	 *
	 * The candidate still starts with no rung, because that is the wire's only
	 * spelling of "the new model's own default", and the previous model's rung is
	 * still not a level the new model agreed to. What changed is that the pick
	 * asks whether it IS offered before recording it: the candidate is replaced by
	 * the carried selection only where the new model's own resolved ladder
	 * contains the level, and BOTH branches name in the confirmation which level
	 * the conversation will actually run - `Its effort is now <level>`, which
	 * claims no direction (design round 5, D21).
	 */
	assert.match(picker, /model_id: modelId,\s*reasoning_effort: null/);
	/*
	 * Review round 5, M1. The QUESTION is the dialog's LIVE selection -
	 * `draftPick.selection`, which the hook advances on every pick - and not
	 * `draft.target.model`, the snapshot the dialog opened on and never moves.
	 * Read from the snapshot, a second pick in the SAME open dialog carried a rung
	 * the first pick had already dropped. This assertion previously pinned the
	 * snapshot in its old form, which is why the defect survived it; the
	 * behavioural half is the M1 test in section 7, driven through the shipped
	 * hook.
	 */
	assert.match(
		picker,
		/const carried = carriedRung\(draftPick\.selection\);/,
		"the rung question is read from the pane's own live pick, not a frozen prop",
	);
	assert.match(resolve, /effortCarry\(reading\.carry, \{/);
	assert.match(resolve, /ladder: effortLadder\(offered\)/);
	/*
	 * The level the clearing sentence names is the NEW model's resolved one, read
	 * off the same resolution through `effortLevel` - the two fields that carry a
	 * LEVEL - so a category word (`auto`, `reasoning`, `unknown`) can never land in
	 * a level slot; and `null` when the resolution reports none, which is the
	 * non-reasoning target QA round 4 (Q-R4-1) filed. What cannot be read at all
	 * is `checked: false` - the ladder's shape, not just its presence, since
	 * review round 5's F4 (`specUnresolved` beside it) - and the PICK is refused
	 * rather than recording a rung-less selection (review round 4, F1), driven end
	 * to end in the tests at the bottom of this file, not pinned as source text.
	 */
	assert.match(resolve, /level: effortLevel\(offered\)/);
	assert.match(resolve, /if \(!decision\.checked\)/);
	// Candidate behaviour is exercised below through the actual hook/adapter.
	// A regex here previously required the very null branch that broke effort-first
	// picks on a resolved default, while every source assertion stayed green (R7).

	// Draft mode never reaches the session command path.
	assert.doesNotMatch(
		picker,
		/if \(draft\) \{[\s\S]{0,200}command\.run/,
		"a draft has no owner to command: the pick must not call sessions.command",
	);
	// The machine's default is not this control's to change, so a draft has no
	// checkbox to change it with: the model persist checkbox sits in the toolbar
	// behind a `!draft` guard (one fixed-label control, no separate button).
	const persistChecks = picker.indexOf('data-model-picker-checks=""');
	assert.ok(persistChecks > 0, "the model persist toolbar wrapper is present");
	assert.match(
		picker.slice(Math.max(0, persistChecks - 1200), persistChecks),
		/!draft \? \(/,
		"a draft's model toolbar carries no persist-default control",
	);
	const persistControl = picker.indexOf("<Switch", persistChecks);
	assert.ok(
		persistControl > persistChecks && persistControl - persistChecks < 2400,
		"the guarded wrapper holds the persist Switch",
	);
	assert.match(
		picker.slice(persistControl, persistControl + 200),
		/<Switch\s+id=\{persistSwitchId\}\s+checked=\{persistDefault\}/,
		"the guarded control is the shared Switch",
	);
	assert.match(
		picker,
		/ui\.chat\.pickers\.models\.set_current_default/,
		"the model persist label is the one fixed catalogue sentence",
	);
	assert.match(
		picker,
		/ui\.chat\.pickers\.models\.set_default_compact/,
		"and its compact narrow-width sibling, both already translated",
	);
	assert.match(
		picker,
		/ui\.chat\.pickers\.destination_pickers\.picks_here_also_set_the_default_(?:effort_)?for_new_sessions/,
		"the default-writing sentences are catalogue keys, not literals",
	);

	/*
	 * THE FAST DIAL'S DRAFT BRANCH (issue #1265), pinned as the shape it has to
	 * keep. The defect was that this picker had NO branch: `onPick` always ran
	 * `command.run("fast", value)` on a session id the pane does not have, and the
	 * dispatcher refused the row before it could be opened. Three facts make the
	 * branch correct, and each is a line a later edit would have to delete first:
	 *   - the pick goes through the shared resolver, never the session command;
	 *   - it names the model the pane is SHOWING when the pane never picked one,
	 *     so a first message on the configured default can still be born fast;
	 *   - the backend's own resolution has to show the dial applied before the
	 *     pane records it (the `applied` gate), which is what stops an older
	 *     backend's silent drop from becoming a claim on the draft row.
	 */
	assert.match(picker, /function dialSelection\(/);
	assert.match(
		picker,
		/const selection = dialSelection\(draftPick\.selection, draftIdentity\)/,
		"a dial pick names the model the pane shows, even when the pane picked none",
	);
	/*
	 * The handler's FIRST statement is the draft short-circuit. Durable settings
	 * intents added a second session path (`submitSettingsIntent`) beside
	 * `command.run`; both address `sessionId`, which a draft does not have, so
	 * the invariant is that the draft branch returns before EITHER is reachable -
	 * not the exact ternary the handler used to be.
	 */
	const fastPick = picker.slice(
		picker.indexOf("export const FastPicker:"),
		picker.indexOf(
			"picksWhileBusy",
			picker.indexOf("export const FastPicker:"),
		),
	);
	assert.match(
		fastPick,
		/onPick=\{\(value\) => \{\s*if \(draft\) return draftFast\(value\);/,
		"draft mode must not post /fast to a session that does not exist",
	);
	const draftReturn = fastPick.indexOf("if (draft) return draftFast(value);");
	for (const sessionPath of [
		'command.run("fast", value)',
		"submitSettingsIntent(sessionId",
	]) {
		assert.ok(
			fastPick.indexOf(sessionPath) > draftReturn,
			`the fast dial's ${sessionPath} must sit after the draft short-circuit`,
		);
	}
	assert.ok(
		resolve.indexOf("reading.applied") > preview &&
			resolve.indexOf("reading.applied") < select,
		"a resolution that does not show the pick applied must be refused BEFORE it is recorded",
	);
	/*
	 * THE PREMIUM ACKNOWLEDGEMENT'S REAL CARRIER (agent review round 1, F3).
	 *
	 * The two assertions that stood here matched `const premium = Boolean(` and
	 * `premium_acknowledgement` - pre-existing lines of the SESSION path - so the
	 * gate could have been deleted with this suite green. A draft cannot ask the
	 * owner for the flag, and exactly one thing supplies it: `sessionlessActionData`,
	 * which the dispatcher puts on the `action.data` BOTH sessionless doors pass.
	 * Asserted as an executable value, because it is a pure function of the
	 * destination - and then as the two call sites that carry it, because a row
	 * that gained the flag through one door and lost it through the other is the
	 * drift that function's own note exists to prevent.
	 */
	assert.deepEqual(
		sessionlessActionData("session.fast"),
		{ premium_pricing: true },
		"a draft's /fast must carry the flag a session's owner answer would",
	);
	for (const destination of [
		"session.model",
		"session.effort",
		"help",
		"theme",
	]) {
		assert.deepEqual(
			sessionlessActionData(destination),
			{},
			`${destination} states no premium flag`,
		);
	}
	const dispatchSource = readFileSync(join(ROOT, DISPATCH), "utf8");
	assert.equal(
		[...dispatchSource.matchAll(/data: sessionlessActionData\(/g)].length,
		2,
		"both sessionless doors (the typed command and openDraftPicker) carry the flag",
	);
	/*
	 * And the picker HELDS the one row that costs more until it is ticked: this is
	 * the gate expression, not a mention of the checkbox's label key.
	 */
	assert.match(
		picker,
		/option\.value === "on" && premium && !acknowledged/,
		"the On row must stay disabled until the premium acknowledgement is ticked",
	);
	assert.match(picker, /premium_acknowledgement/);
});

test("a draft's refusal names the form that works, and only where it would work (design round 1, D2; agent round 1, F1)", () => {
	/*
	 * `/fast on` on a new chat used to answer "needs an open conversation. Start one
	 * first" - a diagnosis the pane contradicts (it has everything the bare form
	 * needs) and an instruction that IS the dummy-message workaround issue #1265
	 * exists to remove (design review round 1, D2).
	 *
	 * The sentence now points at the form that works, and only does so where
	 * `draftSelectionRoute` would accept that form: the same capability that closes
	 * the door is what suppresses the advice, so a core older than the field says
	 * to update instead of naming a command it would also refuse (agent review
	 * round 1, F1).
	 */
	const draft = { target: { cwd: "/tmp/example" }, select: () => undefined };
	const CAPABLE = {
		desktop_available: true,
		features: { draft_selection: 1, draft_fast: 1 },
	};
	const NO_FAST = {
		desktop_available: true,
		features: { draft_selection: 1 },
	};
	assert.equal(
		draftRouteRefusal("fast", "session.fast", draft, CAPABLE, undefined),
		"/fast takes no argument on a new chat. Type /fast on its own to set it for the first message.",
	);
	assert.equal(
		draftRouteRefusal("fast", "session.fast", draft, NO_FAST, undefined),
		"/fast is not available on this version of the Local Operator service. Update Local Operator, then try again.",
	);
	/*
	 * THE OTHER TWO STATES ARE NOT "UPDATE" (round 2, N3): `desktopFeatureEnabled`
	 * answers false for all three, and the repair is different for each. An
	 * unanswered probe is transient; unpaired is a credential fact, and the app's
	 * own words for it are `moveGateReason`'s.
	 */
	const UNPAIRED = { desktop_available: false, features: {} };
	assert.equal(
		draftRouteRefusal("fast", "session.fast", draft, UNPAIRED, undefined),
		"/fast is not available: this app is not paired with the backend.",
	);
	assert.equal(
		draftRouteRefusal("fast", "session.fast", draft, undefined, undefined),
		"/fast is waiting for the local service to answer. Try again in a moment.",
	);
	/*
	 * THE PRE-PREVIEW WINDOW (round 2, D7): no draft context yet, but the pane is
	 * resolving, so "needs an open conversation" is a diagnosis of the wrong pane.
	 * The wording follows the strip's own reading ("Resolving the model").
	 */
	assert.equal(
		draftRouteRefusal("fast", "session.fast", undefined, CAPABLE, {
			status: "pending",
		}),
		"/fast is waiting for this conversation's model to resolve. Try again in a moment.",
	);
	assert.equal(
		draftRouteRefusal("fast", "session.fast", undefined, CAPABLE, {
			status: "failed",
			retry: () => undefined,
		}),
		"/fast needs this conversation's model, which was not resolved. Press Retry, then try again.",
	);
	/*
	 * AND ONLY THE ROWS THAT DECLARE THE ROUTE ANSWER WITH THE MODEL (design
	 * review round 3, D8). The resolution copy ran before the capability check, so
	 * `/rename hello` on a resolving new chat was told its MODEL was resolving -
	 * a fact about a command that needs a conversation, not a model. The row is
	 * asked first now; the session-addressed rows keep their own sentence in every
	 * resolution state.
	 */
	for (const status of ["pending", "failed"]) {
		const resolution =
			status === "pending"
				? { status: "pending" }
				: { status: "failed", retry: () => undefined };
		assert.equal(
			draftRouteRefusal(
				"rename",
				"session.rename",
				undefined,
				CAPABLE,
				resolution,
			),
			"/rename needs an open conversation. Start one first.",
			`/rename must not inherit the model-resolution copy (${status})`,
		);
		assert.equal(
			draftRouteRefusal("goal", "session.goal", undefined, CAPABLE, resolution),
			"/goal needs an open conversation. Start one first.",
			`/goal must not inherit the model-resolution copy (${status})`,
		);
	}
	/* No draft context, and a row that declares no draft route: the ordinary
	 * refusal is still the honest one. */
	assert.equal(
		draftRouteRefusal("fast", "session.fast", undefined, CAPABLE, undefined),
		"/fast needs an open conversation. Start one first.",
	);
	assert.equal(
		draftRouteRefusal("goal", "session.goal", draft, CAPABLE, undefined),
		"/goal needs an open conversation. Start one first.",
	);
	/* And the sentence names the command the user actually typed: nothing about
	 * `/fast` may appear for another row. */
	assert.doesNotMatch(
		draftRouteRefusal("goal", "session.goal", draft, CAPABLE, undefined),
		/fast/,
	);
});

/* ---- 3b. a model pick may not silently discard the chosen effort rung ------ */

/*
 * UX U1, and design D7 read from the other side: the same defect, one a flow
 * finding and one a copy finding.
 *
 * The wire cannot say "keep the previous rung" - `null` means "the new model's
 * own default" - so a pick that always sent it discarded an explicit choice in
 * silence, and every signal on screen said the pick had succeeded. These are the
 * three outcomes `effortCarry` decides from the NEW model's own resolved ladder,
 * and each one is asserted on the sentence the confirmation prints, because a
 * clearing that is not stated is the defect rather than the rule.
 */
test("a model that offers the chosen rung carries it, and the confirmation says so", () => {
	const carry = effortCarry("high", {
		ladder: ["low", "medium", "high", "xhigh", "max"],
		ladderKnown: true,
		level: "low",
	});
	assert.equal(carry.checked, true);
	assert.equal(carry.rung, "high");
	assert.equal(
		carry.confirmation("openrouter/openai/gpt-6-astra"),
		"This conversation will run openrouter/openai/gpt-6-astra at high effort.",
	);
});

test("a model that does not offer it clears the rung AND names the level that will run", () => {
	const carry = effortCarry("high", {
		ladder: ["low", "medium"],
		ladderKnown: true,
		level: "low",
	});
	assert.equal(carry.checked, true);
	assert.equal(carry.rung, null);
	const sentence = carry.confirmation("openrouter/meta/llama-4");
	assert.match(
		sentence,
		/This conversation will run openrouter\/meta\/llama-4\./,
	);
	/*
	 * Design round 5 (D21): the sentence names the level in force and claims no
	 * DIRECTION, which the copy cannot know - a `low` carried onto a model whose
	 * no-rung level is `high` printed "falls to high".
	 */
	assert.match(
		sentence,
		/Its effort is now low/,
		"the level that will actually run",
	);
	assert.match(
		sentence,
		/high is not one of that model's levels/,
		"the level dropped",
	);
});

test("a pane that never chose a rung is unchanged, and claims no level", () => {
	const carry = effortCarry("", {
		ladder: ["low", "medium"],
		ladderKnown: true,
		level: "low",
	});
	assert.equal(carry.checked, true);
	assert.equal(carry.rung, null);
	assert.equal(
		carry.confirmation("openrouter/openai/gpt-5"),
		"This conversation will run openrouter/openai/gpt-5.",
	);
});

test("a target that reports no level says so, rather than naming one it does not have", () => {
	/*
	 * QA round 4, Q-R4-1: the degradation used to print "its own default", which
	 * asserts a level on a target that reports none - a non-reasoning model, where
	 * the pane shows no effort reading at all. Saying that no level is set is the
	 * honest form, and it is still a clearing that is STATED.
	 */
	const carry = effortCarry("xhigh", {
		ladder: ["low"],
		ladderKnown: true,
		level: null,
	});
	assert.equal(carry.rung, null);
	assert.match(
		carry.confirmation("openrouter/openai/gpt-5"),
		/No effort level is set on it, because xhigh is not one of that model's levels/,
	);
});

test("a ladder that was never reported is a check that could not be made, not an empty ladder", () => {
	/*
	 * Review round 4, F4. `!ladder.includes(...)` is also true when the resolution
	 * reported no ladder at all, and the old branch then asserted "belongs to the
	 * other model's ladder" about a model whose ladder nobody had read (the class
	 * UX round 3's U12 named). `checked: false` is what makes the caller refuse
	 * instead of recording a rung-less selection under a claim it cannot support.
	 */
	const carry = effortCarry("high", {
		ladder: [],
		ladderKnown: false,
		level: "low",
	});
	assert.equal(carry.checked, false);
	assert.equal(carry.rung, null);
	/*
	 * Design round 5 (D19): the refusal carries its OWN sentence - what happened,
	 * what it means, and the act - and it is `refusal` rather than a
	 * `confirmation` the caller could never print. It names no model, because the
	 * resolution that would produce one is the step this refusal replaces.
	 */
	assert.match(
		carry.refusal,
		/^Nothing was changed, because that model's effort levels could not be read\. Try again\.$/,
	);
});

test("the comparison is case-insensitive and padded, and the ladder's own spelling is recorded", () => {
	// QA round 4, Q-R4-2: the trim used to live at the call site and the compare was
	// exact, so a padded or differently-cased rung silently stopped carrying. The
	// helper owns both now, and it records the string the wire will be asked about
	// again - the ladder's - rather than the caller's.
	const carry = effortCarry("  High ", {
		ladder: ["low", "medium", "high"],
		ladderKnown: true,
		level: "low",
	});
	assert.equal(carry.rung, "high");
	assert.equal(carry.checked, true);
});

/* ---- 3c. a model pick may not silently discard the chosen fast dial ------ */
/*
 * Agent review round 1, F2 and design review round 1, D1 - one defect read from
 * the flow side and the copy side. A draft's model pick builds a fresh selection
 * (`{provider, model_id, reasoning_effort: null}`) because a new model has its
 * own ladder and its own fast tier, so the dial does not ride it. Carrying
 * `fast_mode: true` unconditionally is not the fix (a model without the tier
 * refuses the whole pick with `fast_mode_unsupported`), so the pick says what
 * happened instead - read off the RESOLVED dial, the one the first turn will
 * actually get.
 */
test("a model pick that resets the fast dial says so, in the resolved dial's own terms", () => {
	assert.equal(
		fastModelPickNotice(null, "off"),
		null,
		"a pane that never picked a dial has nothing to report",
	);
	assert.equal(
		fastModelPickNotice(false, "off"),
		null,
		"an explicit Off was not a choice lost by the pick",
	);
	assert.equal(
		fastModelPickNotice(true, "off"),
		"Changing the model turned fast mode off.",
		"the outcome AND the cause, in the article the rest of the strip uses",
	);
	assert.equal(
		fastModelPickNotice(true, null),
		"This model does not support fast mode, so it stays off.",
		"a model with no tier says that rather than claiming an off dial",
	);
	assert.equal(
		fastModelPickNotice(true, "on"),
		"Fast mode stays on for this model.",
		"nothing is reported as lost when the resolution kept the dial",
	);
});

test("the model pick's notice is COMPOSED onto whichever confirmation wins (round 2, D6 and N2)", () => {
	/*
	 * The helper above is pure, so a suite can be green over a call site that never
	 * reaches it - which is exactly what round 2 found: the notice lived inside
	 * `describe`, `describe` does not run when an effort rung is carried, and the
	 * old guard matched the call site whether that branch executed or not.
	 *
	 * The executable half is `pickResultText`'s (both bases, with and without a
	 * notice, asserted below). These pins are the other half: the result sentence
	 * goes through that composition, the notice is one of its inputs, and the dial
	 * it reads is the RESOLUTION's rather than the request's - the substitution
	 * `fastModeState(bandReadings(...))` -> a constant would otherwise keep every
	 * assertion green while the copy claimed a reading it no longer made (N2).
	 */
	const picker = readFileSync(join(ROOT, PICKERS), "utf8");
	assert.match(
		picker,
		/const carriedFast = draftPick\.selection\?\.fast_mode \?\? null;/,
		"the dial is read off the LIVE selection, not the snapshot the dialog opened on",
	);
	assert.match(
		picker,
		/const notice = reading\.notice\?\.\(resolved\) \?\? null;\s*(?:\/\/[^\n]*\n\s*)*const text = pickResultText\(\{[^}]*\bnotice,\s*\}\);\s*setResult\(\{ tone: "success", text \}\);/,
		"the successful strip uses the shared composition with the caller's notice",
	);
	/*
	 * ONE EXPRESSION, MATCHED WHOLE (code review round 3, minor 1). The dial read
	 * used to be pinned on its own, and `fastModeState(bandReadings(...))` also
	 * occurs in `FastPicker`'s own reading - so substituting the CALL SITE's
	 * argument with a constant kept the suite green. The closure is matched as one
	 * line here: it occurs exactly once, and `"off"` in place of the read fails.
	 */
	assert.match(
		picker,
		/notice: \(resolved\) =>\s*fastModelPickNotice\(\s*carriedFast,\s*fastModeState\(bandReadings\(resolved\.snapshot, null\)\.identity\),/,
		"the model pick states the dial it reset, read off the RESOLUTION",
	);
});

test("a pick's result sentence carries the notice on EITHER branch (round 2, D6)", () => {
	/*
	 * The defect round 2 filed, executable: with an effort rung carried, `pick`
	 * printed `carry.confirmation` and skipped `describe` - and the dial notice
	 * lived in `describe`. These are the four shapes the composition now covers,
	 * and the carry-with-a-notice one is the regression: it must contain BOTH the
	 * rung's sentence and the dial's.
	 */
	const carried = effortCarry("high", {
		ladder: ["low", "high"],
		ladderKnown: true,
		level: "low",
	});
	assert.equal(carried.checked, true);

	const withCarry = pickResultText({
		carried,
		selector: "openrouter/b",
		described: "This conversation will run openrouter/b.",
		notice: "Changing the model turned fast mode off.",
	});
	assert.equal(
		withCarry,
		"This conversation will run openrouter/b at high effort. Changing the model turned fast mode off.",
		"the carry branch must state the dial too; this is the round-2 defect",
	);

	const withoutNotice = pickResultText({
		carried,
		selector: "openrouter/b",
		described: "This conversation will run openrouter/b.",
		notice: null,
	});
	assert.equal(
		withoutNotice,
		"This conversation will run openrouter/b at high effort.",
	);

	const noCarry = pickResultText({
		carried: null,
		selector: "openrouter/b",
		described: "This conversation will run openrouter/b.",
		notice: "Changing the model turned fast mode off.",
	});
	assert.equal(
		noCarry,
		"This conversation will run openrouter/b. Changing the model turned fast mode off.",
	);
});

/* ---- 3d. a failed fast pick says what the reader can do ------------------- */
/*
 * Design review round 1, D4. The catch printed `${refused} ${errorText(error)}`,
 * so the one state a capture against today's core can produce read "The fast
 * dial could not be set. The request has invalid fields." - the daemon's words,
 * naming nothing the reader can act on. Three outcomes, told apart by what the
 * backend said.
 */
test("a failed fast pick names the reader's next act, never the daemon's words", () => {
	const unsupported = new DesktopControlError(
		422,
		"The request has invalid fields.",
		undefined,
		"fast_mode_unsupported",
	);
	assert.equal(
		fastPickFailure(unsupported),
		"This model cannot run fast mode. Pick a model that can.",
	);
	/*
	 * The cross-repo state: a core older than `DraftModel.fast_mode` refuses the
	 * whole body with a 422 that carries a STRING detail and no vetted code.
	 */
	const oldCore = new DesktopControlError(
		422,
		"The request has invalid fields.",
	);
	assert.equal(
		fastPickFailure(oldCore),
		"Fast mode is not available on this version of the Local Operator service. Update Local Operator, then try again.",
	);
	const unreachable = new DesktopControlError(
		null,
		"Desktop controls could not reach the backend process.",
	);
	assert.equal(
		fastPickFailure(unreachable),
		"Fast mode was not changed. Try again.",
	);
	for (const error of [unsupported, oldCore, unreachable]) {
		assert.doesNotMatch(
			fastPickFailure(error),
			/invalid fields|Desktop controls/i,
			"the transport's own words are never the product's",
		);
	}
});

test("the fast pick reaches that mapping, so a failure cannot fall back to the raw message", () => {
	const picker = readFileSync(join(ROOT, PICKERS), "utf8");
	assert.match(
		picker,
		/failure: fastPickFailure,/,
		"the draft's fast pick must own its failure sentence",
	);
	/*
	 * And the hook honours it BEFORE appending the transport text: the `refused`
	 * prefix with `errorText` is the fallback for the picks whose reason is the
	 * useful half (model, effort), not the fast dial's path.
	 */
	assert.match(
		picker,
		/reading\.failure\s*\? reading\.failure\(error\)\s*: reading\.refused\s*\? `\$\{reading\.refused\} \$\{errorText\(error\)\}`\s*: errorText\(error\)/,
		"the prefixed sentence is the fallback for the picks that still bring one; the fast dial brings its own",
	);
});

test("a fast pick's refusal names the resolved dial, and the direction it failed in", () => {
	/*
	 * Design review round 1, D4's other half: the sentences the `applied` gate
	 * refuses with. The direction is read from BOTH dials, because a pick of `off`
	 * that resolved `on` must not be told it "was not turned on" - the class of
	 * sentence that is false in the one state nobody photographs.
	 */
	const off = draftFastReading(
		frame({ ...SPEC, supports_fast_mode: true, fast_mode: false }),
		"on",
	);
	assert.equal(off.applied, false);
	assert.equal(
		off.sentence,
		"Fast mode is off for this model, so it was not turned on.",
	);
	const on = draftFastReading(
		frame({ ...SPEC, supports_fast_mode: true, fast_mode: true }),
		"off",
	);
	assert.equal(on.applied, false);
	assert.equal(
		on.sentence,
		"Fast mode is on for this model, so it was not turned off.",
	);
	const noTier = draftFastReading(
		frame({ ...SPEC, supports_fast_mode: false }),
		"on",
	);
	assert.equal(noTier.applied, false);
	assert.equal(
		noTier.sentence,
		"This model does not support fast mode, so it stays off.",
	);
	const applied = draftFastReading(
		frame({ ...SPEC, supports_fast_mode: true, fast_mode: true }),
		"on",
	);
	assert.equal(applied.applied, true);
	assert.equal(applied.sentence, "Fast mode is on for the first message.");
});

test("the affordance is gated on all three capabilities the pickers depend on", () => {
	/*
	 * Review round 1, R3: the gate was pinned by nothing, so a regression that
	 * dropped a conjunct would ship silently - and it is a conjunction of three for
	 * a reason, each one a real dependency (see the block in `chat-page.tsx`): the
	 * capability itself (`sessions.create`/`preview` accepting a `model`), the
	 * command surface every live pane beside it carries, and the catalogue the
	 * picker's rows come from. The second assertion is the one that makes the gate
	 * load-bearing rather than decorative: the picker context is handed out only
	 * where it holds.
	 */
	const page = readFileSync(
		join(ROOT, "src/renderer/src/features/chat/components/chat-page.tsx"),
		"utf8",
	);
	const gate = page.slice(page.indexOf("const draftPickable ="));
	const conjunction = gate.slice(0, gate.indexOf(";"));
	for (const flag of ["draft_selection", "commands", "catalogues"])
		assert.ok(
			conjunction.includes(
				`desktopFeatureEnabled(capabilities.data, "${flag}")`,
			),
			`the gate must require ${flag}`,
		);
	assert.equal(
		[...conjunction.matchAll(/desktopFeatureEnabled\(/g)].length,
		3,
		"all three conjuncts and nothing else: a fourth capability folded in here would be a different decision",
	);
	assert.match(
		page,
		/draftPicker:\s*draftPickable && draftIdentity && preview\.data/,
		"and no picker is handed a target the gate refused",
	);
});

test("create and preview accept the same selection shape, and refuse anything else", () => {
	for (const op of ["sessions.create", "sessions.preview"]) {
		const ok = desktopRequestSchema.safeParse({
			op,
			requestId: UUID,
			cwd: CWD,
			model: PICKED_RUNG,
		});
		assert.equal(ok.success, true, `${op} must accept a selection`);
		// A null rung is legal — that is what "no rung chosen" IS on this wire.
		assert.equal(
			desktopRequestSchema.safeParse({
				op,
				requestId: UUID,
				cwd: CWD,
				model: PICKED,
			}).success,
			true,
		);
		// Omitted stays legal too: the capability is strictly additive.
		assert.equal(
			desktopRequestSchema.safeParse({ op, requestId: UUID, cwd: CWD }).success,
			true,
		);
		// The fast dial (issue #1265) is optional and boolean; both orders are
		// expressible, and `null` is the backend's own spelling of "no choice".
		assert.equal(
			desktopRequestSchema.safeParse({
				op,
				requestId: UUID,
				cwd: CWD,
				model: PICKED_FAST,
			}).success,
			true,
			`${op} must accept a fast pick`,
		);
		assert.equal(
			desktopRequestSchema.safeParse({
				op,
				requestId: UUID,
				cwd: CWD,
				model: { ...PICKED, fast_mode: null },
			}).success,
			true,
		);
		// Closed and typed: a bare string, a missing half or a smuggled field is not
		// a request this vocabulary can describe.
		for (const model of [
			"openrouter/openai/gpt-5",
			{ provider: "openrouter" },
			{ provider: "", model_id: "x", reasoning_effort: null },
			{ ...PICKED, reasoning_effort: undefined },
			{ ...PICKED, temperature: 0.5 },
			// The dial is a boolean and nothing else: `/fast on` is a COMMAND word,
			// not a value this wire carries, and a string here would be a body whose
			// meaning only the sender knows.
			{ ...PICKED, fast_mode: "on" },
		]) {
			assert.equal(
				desktopRequestSchema.safeParse({
					op,
					requestId: UUID,
					cwd: CWD,
					model,
				}).success,
				false,
				`${op} must refuse ${JSON.stringify(model)}`,
			);
		}
	}
});

/* ---- execute the shipped hook and effort adapter, not a source regex ----- */

/*
 * The old wiring assertions passed while an offered effort-first pick made no
 * request at all (R7). Transpile the actual hook/adapter bodies and invoke the
 * PickerHost callback they return, including another render after each receipt.
 *
 * This follows attachment-url.test.mjs's bounded hook-runtime pattern: the repo
 * has no DOM/test-renderer dependency. Only React state/query seams and the host
 * boundary are substituted; selection, precedence, options, refusal and receipt
 * control flow are the shipped code. Explicit renders preserve hook state, but
 * do NOT prove React scheduling, pointer events, browser focus or visible paint.
 * Those remain the blocked browser-tool acceptance matrix, not these tests.
 */
const pickerSource = readFileSync(
	join(ROOT, "src/renderer/src/features/chat/pickers/destination-pickers.tsx"),
	"utf8",
);
/*
 * From the helper the hook calls, not from the hook itself: `pick` resolves the
 * selector a confirmation names through the SAME function `ModelPicker` uses, so
 * a span that started at `useDraftPick` would leave it undefined and every carry
 * test would fail for a reason that has nothing to do with the carry.
 */
const hookStart = pickerSource.indexOf("function selectorOfResolution(");
const hookEnd = pickerSource.indexOf("export const ModelPicker:");
const effortStart = pickerSource.indexOf("export const EffortPicker:");
const effortEnd = pickerSource.indexOf("export const ThemePicker:");
assert.ok(hookStart >= 0 && hookEnd > hookStart);
assert.ok(effortStart >= 0 && effortEnd > effortStart);
const pickerCode = await transform(
	`${pickerSource.slice(hookStart, hookEnd)}\n${pickerSource.slice(effortStart, effortEnd)}\nexport { carriedRung, useDraftPick };`,
	{ loader: "tsx", jsx: "automatic", format: "cjs" },
);
let activePicker;
const pickerDependencies = {
	/*
	 * The picker's translated copy, from the English catalogue: the harness
	 * executes a sliced component, so `t` and the locale subscription are seams
	 * beside the React hooks. English only — locale negotiation is
	 * `scripts/i18n/`'s subject, not this file's.
	 */
	t: (key, values) => {
		const message = PICKERS_ENGLISH[key] ?? key;
		if (!values) return message;
		// The extracted messages are ICU with simple placeholders; this seam
		// interpolates them so a sentence's words - not `{label}` - are asserted.
		return message.replace(/\{(\w+)\}/g, (placeholder, name) =>
			Object.hasOwn(values, name) ? String(values[name]) : placeholder,
		);
	},
	useI18nLocale: () => {},
	NO_DRAFT_TARGET,
	draftPreviewQuery,
	selectionFromModel,
	selectionSelector,
	bandReadings,
	effortCarry,
	effortDisplay,
	effortLadder,
	effortLevel,
	effortState,
	modelSelector,
	specUnresolved,
	errorText,
	/* The result sentence's composition (round 2, D6), the app's own function: the
	 * harness renders the real `pick`, so a stub here would prove nothing. */
	pickResultText,
	PickerHost: () => null,
	useEntities: () => ({}),
	useOperation: () => ({
		busy: false,
		result: null,
		perform: async (work, describe) => {
			try {
				return describe(await work());
			} catch {
				return null;
			}
		},
	}),
	useSessionCommand: () => ({
		run: () => assert.fail("a draft must not issue a session command"),
	}),
	useQueryClient: () => activePicker.client,
	/*
	 * Durable settings intents (`features.settings_intents`). The picker gates
	 * them on `useSettingsIntentsEnabled() && !draft`, so the flag's value must
	 * not matter to a draft: each harness states it (`intentsEnabled`, default
	 * off) and one case below runs the draft pick with it ON. Every session-side
	 * seam fails loudly - a draft has no session to subscribe to or POST for.
	 */
	useSettingsIntentsEnabled: () => activePicker.intentsEnabled,
	useSessionSettingsIntents: (sessionId) => {
		assert.equal(sessionId, null, "a draft subscribes to no session's intents");
		return {};
	},
	submitSettingsIntent: () =>
		assert.fail("a draft must not submit a session settings intent"),
	intentOverride: () =>
		assert.fail("a draft has no pending session intent to read"),
	catalogueRungs: () =>
		assert.fail("a draft reads its ladder from the preview, not the catalogue"),
	PICKER_CATALOGUE_KEY: ["picker-catalogue"],
	/*
	 * The pane's capability document, and the app's own predicate over it. The
	 * pickers read `draft_fast` before they filter a draft's selection for the
	 * wire (round 2's F1 follow-up), so this harness states a backend that carries
	 * it - the behaviour every case below was written against.
	 */
	useDesktopCapabilities: () => ({
		data: { desktop_available: true, features: { draft_fast: 1 } },
	}),
	desktopFeatureEnabled,
	useCallback: (callback) => callback,
	useMemo: (compute) => compute(),
	useState: (initial) => {
		const instance = activePicker;
		const index = instance.index++;
		if (!(index in instance.states))
			instance.states[index] =
				typeof initial === "function" ? initial() : initial;
		return [
			instance.states[index],
			(value) => {
				instance.states[index] =
					typeof value === "function" ? value(instance.states[index]) : value;
			},
		];
	},
	/*
	 * The effort adapter keeps its default checkbox and in-flight flag in refs
	 * (the pick's continuation must read the box as it is when the owner
	 * answers). A ref is one more slot in the same per-instance hook index, so it
	 * survives the explicit re-renders this harness performs, as React's does.
	 */
	/*
	 * The effort adapter's one effect hands its accepted rung back to the live
	 * frame once the frame names it - a SESSION concern. A draft never accepts a
	 * rung through the owner, so running no effects loses nothing here.
	 */
	useEffect: () => {},
	useRef: (initial) => {
		const instance = activePicker;
		const index = instance.index++;
		if (!(index in instance.states))
			instance.states[index] = { current: initial };
		return instance.states[index];
	},
	useQuery: (query) => {
		activePicker.lastPreviewKey = query.queryKey;
		return {
			data: activePicker.preview(query.queryKey),
			isLoading: false,
			isError: false,
			isPlaceholderData: activePicker.previewPending,
		};
	},
};
const pickerModule = { exports: {} };
new Function(
	"require",
	"module",
	...Object.keys(pickerDependencies),
	pickerCode.code,
)(
	createRequire(import.meta.url),
	pickerModule,
	...Object.values(pickerDependencies),
);
const {
	EffortPicker: ExecutedEffortPicker,
	carriedRung,
	useDraftPick: executedDraftPick,
} = pickerModule.exports;

function pickerHarness({
	initial = null,
	resolved = frame(SPEC),
	intentsEnabled = false,
} = {}) {
	const instance = {
		intentsEnabled,
		states: [],
		index: 0,
		requests: [],
		selections: [],
		notes: [],
		reject: false,
		lastPreviewKey: null,
		/**
		 * The rungs a NAMED model's resolution reports, by selector. Empty means
		 * "answer with the SPEC's own ladder", which is what every test that does not
		 * care about the carrying question wants.
		 */
		ladders: {},
		/**
		 * How many leading resolutions to fail before answering. This is how a
		 * transient probe failure is reproduced: the probe fails, the pick's own
		 * resolution (a SECOND call, on the same or another key) would succeed.
		 */
		failing: 0,
		preview: (key) => {
			if (!key[5]) return resolved;
			const slash = key[5].indexOf("/");
			const model = {
				...SPEC,
				provider: key[5].slice(0, slash),
				model_id: key[5].slice(slash + 1),
				/*
				 * The backend's own cold resolution, which is what a real
				 * `sessions.preview` answers for a rung-less request: it names the
				 * level the model will actually run (`low` here, matching QA round 4's
				 * live rows), rather than echoing a null the pane would read as `auto`.
				 * A stub that echoed the request would make the clearing sentence name
				 * a level the pane does not show.
				 */
				reasoning_effort: key[6] ?? "low",
			};
			const rungs = instance.ladders[key[5]];
			if (rungs === "unreported")
				return frame({
					...model,
					reasoning_efforts: undefined,
					reasoning_default_effort: undefined,
				});
			/*
			 * The COLD shape `specUnresolved` exists for: every metadata field PRESENT
			 * and empty - an empty NAME beside an empty ladder - which `Array.isArray`
			 * alone reads as a known empty ladder (review round 5, F4's residual slot).
			 */
			if (rungs === "cold")
				return frame({
					...model,
					display_name: "",
					reasoning: false,
					reasoning_effort: undefined,
					reasoning_default_effort: undefined,
					reasoning_efforts: [],
				});
			if (!Array.isArray(rungs)) return frame(model);
			return frame({
				...model,
				reasoning_efforts: rungs,
				reasoning_default_effort: "low",
			});
		},
	};
	instance.client = {
		fetchQuery: async (query) => {
			instance.requests.push(query.queryKey);
			instance.lastPreviewKey = query.queryKey;
			if (instance.reject) throw new Error("The candidate was refused.");
			if (instance.failing > 0) {
				instance.failing -= 1;
				throw new Error("The resolution could not be reached.");
			}
			return instance.preview(query.queryKey);
		},
	};
	instance.draft = {
		target: { cwd: CWD, model: initial },
		select: (selection) => instance.selections.push(selection),
	};
	const note = (...args) => instance.notes.push(args);
	const run = (callback) => {
		activePicker = instance;
		instance.index = 0;
		return callback();
	};
	instance.hook = () => run(() => executedDraftPick(instance.draft, note));
	instance.render = () =>
		run(
			() =>
				ExecutedEffortPicker({
					sessionId: "",
					canonical: {},
					onClose: () => {},
					draft: instance.draft,
					note,
				}).props,
		);
	instance.pick = async (value) => {
		instance.render().onPick(value);
		await new Promise(setImmediate);
		return instance.render();
	};
	return instance;
}

// Two independently mounted adapters are allowed to overlap in the scrimless
// composer. The pane records the absolute model and rejects a stale relative rung.
for (const modelFirst of [true, false]) {
	test(`overlapping draft selections keep the new model (${modelFirst ? "model" : "effort"} receipt first)`, async () => {
		const original = {
			provider: "anthropic",
			model_id: "original",
			reasoning_effort: null,
		};
		const next = {
			provider: "openai",
			model_id: "new",
			reasoning_effort: null,
		};
		let selected = original;
		const record = [];
		const select = (candidate, condition) => {
			if (condition && selected !== condition.previous) return false;
			selected = candidate;
			record.push(candidate);
			return true;
		};
		const model = pickerHarness({ initial: original });
		const effort = pickerHarness({ initial: original });
		const deferred = (picker) => {
			let release;
			const pending = new Promise((resolve) => {
				release = resolve;
			});
			const fetch = picker.client.fetchQuery;
			picker.client.fetchQuery = async (query) => {
				await pending;
				return fetch(query);
			};
			picker.draft.select = select;
			return release;
		};
		const finishModel = deferred(model);
		const finishEffort = deferred(effort);
		const modelPick = model
			.hook()
			.pick(next, { describe: () => "Changed model" });
		effort.render().onPick("high");
		if (modelFirst) {
			finishModel();
			await modelPick;
			finishEffort();
		} else {
			finishEffort();
			await new Promise(setImmediate);
			finishModel();
			await modelPick;
		}
		await new Promise(setImmediate);
		assert.equal(selected, next);
		assert.deepEqual(
			record.map(({ model_id, reasoning_effort }) => [
				model_id,
				reasoning_effort,
			]),
			modelFirst
				? [["new", null]]
				: [
						["original", "high"],
						["new", null],
					],
		);
		assert.equal(
			effort.render().result?.tone,
			modelFirst ? "error" : "success",
		);
		// Once the pane publishes the new selection, the same open adapter can apply
		// a valid choice to it without repeating the obsolete model.
		effort.draft = {
			...effort.draft,
			target: { ...effort.draft.target, model: next },
		};
		assert.equal((await effort.pick("high")).result?.tone, "success");
		assert.deepEqual(selected, { ...next, reasoning_effort: "high" });
	});
}

test("a retained preview cannot offer the previous draft model's effort ladder", () => {
	const picker = pickerHarness();
	assert.ok(picker.render().options.length > 0);
	picker.previewPending = true;
	const pending = picker.render();
	assert.equal(pending.loading, true);
	assert.deepEqual(pending.options, []);
	picker.previewPending = false;
	assert.ok(picker.render().options.length > 0);
	assert.deepEqual(picker.selections, []);
});

test("effort first on an unpicked resolved draft previews and records its default model", async () => {
	const picker = pickerHarness();
	assert.deepEqual(
		picker.render().options.map((row) => row.value),
		SPEC.reasoning_efforts,
	);
	// The LABEL is the title-cased human form while `value` stays the raw rung -
	// the display-only boundary the picker's own rows must keep (review round 1,
	// minor 2: nothing otherwise pins `row.label`, so reverting the casing in
	// `destination-pickers.tsx` would stay green).
	assert.deepEqual(
		picker.render().options.map((row) => row.label),
		["Minimal", "Low", "Medium", "High"],
	);
	const settled = await picker.pick("high");
	assert.equal(picker.requests.length, 1);
	assert.deepEqual(picker.selections, [PICKED_RUNG]);
	assert.equal(settled.result.tone, "success");
	assert.equal(settled.busy, false);
	assert.equal(settled.options.find((row) => row.current)?.value, "high");
	assert.deepEqual(picker.notes, []);
	assert.equal(
		picker.draft.target.model,
		null,
		"the opened-on prop stays frozen",
	);
});

test("a draft's effort pick keeps the one resolver when durable settings intents are on", async () => {
	// The flag is a SESSION capability; with it on, a draft must still resolve
	// through the preview and record on the draft row, never POST an intent (the
	// seams above fail the test if it tried).
	const picker = pickerHarness({ intentsEnabled: true });
	const settled = await picker.pick("high");
	assert.equal(picker.requests.length, 1);
	assert.deepEqual(picker.selections, [PICKED_RUNG]);
	assert.equal(settled.result.tone, "success");
	assert.equal(settled.options.find((row) => row.current)?.value, "high");
});

test("model first then effort retains the explicit model while changing only its rung", async () => {
	const selected = {
		provider: "openai",
		model_id: "gpt-5",
		reasoning_effort: "low",
	};
	const picker = pickerHarness({ initial: selected });
	await picker.pick("high");
	assert.deepEqual(picker.selections, [
		{ ...selected, reasoning_effort: "high" },
	]);
	assert.equal(picker.requests.length, 1);
});

test("a remembered successful effort pick survives a later refusal on the same open adapter", async () => {
	const picker = pickerHarness();
	await picker.pick("high");
	const successfulKey = picker.lastPreviewKey;
	picker.reject = true;
	const refused = await picker.pick("low");
	assert.equal(picker.requests.length, 2);
	assert.deepEqual(picker.selections, [PICKED_RUNG]);
	assert.deepEqual(picker.lastPreviewKey, successfulKey);
	assert.equal(refused.options.find((row) => row.current)?.value, "high");
	assert.equal(refused.result.tone, "error");
	assert.match(refused.result.text, /The candidate was refused/);
	assert.deepEqual(picker.notes, [[refused.result.text, true]]);
	assert.equal(refused.busy, false);
});

test("the actual draft hook remembers a successful model candidate across a refused candidate", async () => {
	const picker = pickerHarness();
	const reading = {
		describe: () => "Chosen model.",
		refused: "The model was not changed.",
	};
	await picker.hook().pick(PICKED, reading);
	assert.deepEqual(picker.hook().selection, PICKED);
	picker.reject = true;
	await picker
		.hook()
		.pick(
			{ provider: "openai", model_id: "gpt-5", reasoning_effort: null },
			reading,
		);
	assert.deepEqual(picker.hook().selection, PICKED);
	assert.deepEqual(picker.hook().target.model, PICKED);
	assert.deepEqual(picker.selections, [PICKED]);
	assert.equal(picker.hook().busy, false);
	assert.equal(picker.hook().result.tone, "error");
});

test("effort options, identity and default fallback follow the strip's effective-first spec", async () => {
	const effective = {
		...SPEC,
		provider: "openai",
		model_id: "gpt-5",
		reasoning_efforts: ["low", "high"],
		reasoning_effort: "low",
	};
	const resolved = frame(SPEC);
	resolved.snapshot.effective_model = effective;
	const picker = pickerHarness({ resolved });
	const initial = picker.render();
	assert.deepEqual(
		initial.options.map((row) => row.value),
		["low", "high"],
	);
	assert.match(initial.description, /openai\/gpt-5 supports/);
	assert.equal(initial.options.find((row) => row.current)?.value, "low");
	await picker.pick("high");
	assert.deepEqual(picker.selections, [
		{ provider: "openai", model_id: "gpt-5", reasoning_effort: "high" },
	]);
});

test("a truly unresolved draft offers no rungs and refuses a forced candidate without a preview", async () => {
	const picker = pickerHarness({ resolved: frame(null) });
	assert.deepEqual(picker.render().options, []);
	const refused = await picker.pick("high");
	assert.deepEqual(picker.requests, []);
	assert.deepEqual(picker.selections, []);
	assert.match(refused.result.text, /has not resolved a model to change/);
});

test("a resolved ladderless model stays honestly non-adjustable and makes no request", () => {
	const picker = pickerHarness({
		resolved: frame({ ...SPEC, reasoning: false, reasoning_efforts: [] }),
	});
	const view = picker.render();
	assert.deepEqual(view.options, []);
	assert.match(view.description, /has no adjustable effort/);
	assert.equal(view.emptyText, "Effort is not adjustable on this model.");
	assert.deepEqual(picker.requests, []);
	assert.deepEqual(picker.selections, []);
});

/* ---- 7. the carry, driven through the SHIPPED hook the picker calls ------- */

/*
 * The missing level, named by review round 4: everything above pins `effortCarry`
 * as a pure decision and the call site as source text, and neither drives the
 * path a user's click takes. These tests call the REAL `useDraftPick` — the same
 * function `ModelPicker` calls, extracted from the shipped file and executed
 * against a stubbed transport — with the reading a model pick passes it.
 *
 * They are also where F1 and F2 are pinned, because both are properties of where
 * the check lives rather than of what it decides: the probe has to sit inside the
 * busy window, and a probe that cannot answer has to REFUSE the pick.
 */

const DRAFT_RUNG = {
	provider: "openrouter",
	model_id: "openai/gpt-5",
	reasoning_effort: "high",
};
const NEW_MODEL = {
	provider: "openrouter",
	model_id: "openai/gpt-6-astra",
	reasoning_effort: null,
};
const MODEL_READING = {
	describe: (resolved) =>
		`This conversation will run ${
			selectionSelector(
				resolved.snapshot.selected_model ?? resolved.snapshot.effective_model,
			) ?? "?"
		}.`,
	carry: "high",
	refused: "The model was not changed.",
};

test("a model pick carries the chosen rung through the shipped hook, and says the level", async () => {
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = [
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	];
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, MODEL_READING);
	const settled = picker.hook();
	assert.deepEqual(picker.selections, [
		{ ...NEW_MODEL, reasoning_effort: "high" },
	]);
	assert.equal(
		picker.requests.length,
		2,
		"carrying costs the probe and the pick",
	);
	assert.notDeepEqual(
		picker.requests[0],
		picker.requests[1],
		"the carried selection is a different key, which is why it is a second call",
	);
	assert.equal(settled.busy, false);
	assert.equal(settled.result.tone, "success");
	assert.match(settled.result.text, /at high effort\.$/);
	assert.deepEqual(picker.notes, []);
});

test("a model that does not offer the rung clears it, states the level, and costs one resolution", async () => {
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = ["low", "medium"];
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, MODEL_READING);
	const settled = picker.hook();
	assert.deepEqual(picker.selections, [NEW_MODEL], "no rung is recorded");
	/*
	 * Two CALLS in the stub, one in production: the stub has no cache, so the
	 * property to assert is the one that makes it free - the probe's key IS the
	 * pick's key once no rung is carried, so a real client serves the second from
	 * the entry the first wrote.
	 */
	assert.deepEqual(
		picker.requests[0],
		picker.requests[1],
		"the probe's key is the pick's own key",
	);
	assert.match(settled.result.text, /Its effort is now low/);
	assert.match(
		settled.result.text,
		/because high is not one of that model's levels/,
	);
});

test("F1: a probe that cannot answer REFUSES the pick instead of dropping the rung in silence", async () => {
	/*
	 * The defect the round-4 review filed: a caller-side probe's failure left the
	 * decision at its level-free default while the pick went ahead and recorded
	 * `reasoning_effort: null` - U1's original silence, on a narrower path. The
	 * pick's own resolution is a SECOND call and would have succeeded, so
	 * "the pick's refusal path reports it" was never true.
	 */
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = ["low", "medium", "high"];
	picker.failing = 1;
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, MODEL_READING);
	const settled = picker.hook();
	assert.deepEqual(picker.selections, [], "nothing is recorded");
	assert.equal(
		picker.requests.length,
		1,
		"the pick's own resolution is not attempted",
	);
	assert.equal(settled.result.tone, "error");
	/*
	 * Two refusal paths, and this is the transport's: a probe that THROWS is
	 * refused by the same `catch` every other failure goes through, so the sentence
	 * carries the transport's own words. The other is a resolution that answered
	 * without a ladder, which refuses on `checked` (the tests below) and states its
	 * own sentence - `decision.refusal`, since design round 5 (D19) moved the
	 * refusal out of this reading, where it was a second string that never printed.
	 * Both record NOTHING, which is the finding.
	 */
	assert.match(settled.result.text, /The model was not changed\./);
	assert.deepEqual(
		picker.notes,
		[[settled.result.text, true]],
		"said twice, as a refusal is",
	);
});

test("F4: an unreported ladder is refused, not read as an empty one", async () => {
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = "unreported";
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, MODEL_READING);
	const settled = picker.hook();
	assert.deepEqual(picker.selections, []);
	assert.equal(settled.result.tone, "error");
	assert.match(settled.result.text, /effort levels could not be read/);
});

test("F4: a PRESENT-but-unresolved ladder is refused, not read as an empty one", async () => {
	/*
	 * Review round 5's reproduction of F4's residual slot. `Array.isArray` alone
	 * separates an ABSENT key from an empty ladder; it cannot separate "nobody has
	 * read this ladder" from "this model has no rungs", and the shape that slips
	 * through it is the cold snapshot - every field present and empty, no display
	 * name. There the old decision was `checked: true` and the clearing sentence
	 * printed the chip's category word in a level slot: "Its effort falls to
	 * unknown". It is refused now.
	 */
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = "cold";
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, MODEL_READING);
	const settled = picker.hook();
	assert.deepEqual(picker.selections, [], "nothing is recorded");
	assert.equal(settled.result.tone, "error");
	assert.match(settled.result.text, /effort levels could not be read/);
	assert.doesNotMatch(settled.result.text, /unknown/);
});

test("F2: the busy window covers the probe, so a second click cannot commit behind it", async () => {
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/openai/gpt-6-astra"] = ["low", "high"];
	const hook = picker.hook();
	const pending = hook.pick(NEW_MODEL, MODEL_READING);
	assert.equal(
		picker.hook().busy,
		true,
		"busy is set before the probe, and it is the dialog's only guard",
	);
	await pending;
	assert.equal(
		picker.hook().busy,
		false,
		"and it clears when the pick settles",
	);
});

test("M1: the carry question is the DIALOG's live selection, not the snapshot it opened on", async () => {
	/*
	 * Review round 5, M1. `draft.target` is the snapshot the dialog MOUNTED with and
	 * does not move when the pane does - the hook's own comment says so, and the
	 * remembered `picked` exists precisely because of it. The call site read its
	 * carry QUESTION from that snapshot, so a second pick in the SAME open dialog
	 * asked to carry a rung the first pick had already dropped, and the back end
	 * resolved the new model at a level the pane was not showing.
	 *
	 * The question is executable only at the call site's own expression, and this
	 * repository deliberately has no DOM harness to render `ModelPicker`'s list. So
	 * the question lives in `carriedRung` - in the executed slice above, because it
	 * sits beside the hook - and this test drives the SHIPPED hook through the
	 * two-pick sequence with it, while the call site that must use it is pinned as
	 * source text, the way this file's other call-site facts are. Both halves fail
	 * on the old code: the function did not exist, and the call site read the frozen
	 * prop at `destination-pickers.tsx:598-601`.
	 */
	const llama = {
		provider: "openrouter",
		model_id: "meta/llama-4",
		reasoning_effort: null,
	};
	const picker = pickerHarness({ initial: DRAFT_RUNG });
	picker.ladders["openrouter/meta/llama-4"] = ["low", "medium"];
	picker.ladders["openrouter/openai/gpt-6-astra"] = ["low", "medium", "high"];
	const opened = picker.hook();
	assert.equal(
		carriedRung(opened.selection),
		"high",
		"the pane opened holding a rung",
	);
	await opened.pick(llama, {
		...MODEL_READING,
		carry: carriedRung(opened.selection),
	});
	assert.deepEqual(
		picker.selections,
		[llama],
		"the first pick clears the rung, because that model does not offer it",
	);
	/*
	 * The question has MOVED and the snapshot is the thing that has not. This
	 * comparison IS the defect, and it is what a second pick used to be answered
	 * from.
	 */
	const held = picker.hook();
	assert.equal(carriedRung(held.selection), "", "the pane holds no rung now");
	assert.equal(
		carriedRung(picker.draft.target.model),
		"high",
		"the snapshot the dialog opened on still answers with the rung it dropped",
	);
	await held.pick(NEW_MODEL, {
		...MODEL_READING,
		carry: carriedRung(held.selection),
	});
	assert.deepEqual(
		picker.selections[1],
		NEW_MODEL,
		"the second pick records no rung, rather than reinstating one the pane dropped",
	);
	assert.equal(
		picker.requests.length,
		3,
		"only the first pick pays for a probe: an empty question issues none",
	);
	/*
	 * And the call-site EXPRESSION itself, EXECUTED rather than pattern-matched.
	 *
	 * A regex could not carry this test: the old line matched no pattern this file
	 * pinned - the assertion that stood here pinned it as DESIRED, which is how the
	 * defect survived two rounds. So the slice is lifted out of the shipped file
	 * and evaluated with the same live hook bound to `draftPick`, and the question
	 * the picker actually asks is the one compared. On the old line `draft` is
	 * bound to the frozen target, this returns the rung the pane dropped, and the
	 * test fails with that value in the diff.
	 */
	const callSite = pickerSource.slice(
		pickerSource.indexOf("const carried ="),
		pickerSource.indexOf("const carriedFast ="),
	);
	assert.ok(callSite.length > 0, "the pick's carry question is still a local");
	const question = new Function(
		"carriedRung",
		"draft",
		"draftPick",
		`${callSite}\nreturn carried;`,
	)(carriedRung, picker.draft, held);
	assert.equal(
		question,
		"",
		"the question the picker asks is the live pane's, not the snapshot's",
	);
});

test("a model pick on a pane with no rung is unchanged, and passes no carry question", async () => {
	const picker = pickerHarness();
	const hook = picker.hook();
	await hook.pick(NEW_MODEL, { ...MODEL_READING, carry: "" });
	const settled = picker.hook();
	assert.deepEqual(picker.selections, [NEW_MODEL]);
	assert.equal(picker.requests.length, 1, "no probe without a rung to check");
	assert.match(
		settled.result.text,
		/This conversation will run openrouter\/openai\/gpt-6-astra\./,
	);
});

/* ---- 8. which model the picker thinks is running (UX round 1, U1, BLOCKER) -- */

/*
 * A HELD PICK USED TO POST A MODEL THE SESSION HAD NEVER RUN.
 *
 * During a reconnect the hook drops the authoritative `frontend` BY DESIGN (so
 * the replacement stream's frames are treated as replay) and the pane keeps the
 * readings it was last told in `heldFrontend`. The strip is handed
 * `frontend ?? heldFrontend`; this dialog read `canonical.frontend` alone, so it
 * mounted with NO current row marked and its cursor on catalogue row 0 — Enter
 * then POSTed whichever model sorted first, which the strip painted as pending.
 * The same press in the live phase marks the running row and re-picks the model
 * already in use, so the two phases disagreed about what a press MEANS.
 *
 * The shipped helper is EXECUTED rather than restated, because the claim is
 * about an expression and a copy of it here would pass while the component read
 * something else.
 */
test("U1: the picker's running model is the value the strip paints, held or live", () => {
	const source = readFileSync(PICKERS, "utf8");

	const body = source.match(
		/const runningFrontend = \(canonical: CanonicalSessionHandle\) =>\s*\n?\s*([^;]+);/,
	);
	assert.ok(
		body,
		"the picker must answer 'which model is running' in one place",
	);
	// eslint-disable-next-line no-new-func -- the shipped expression, executed
	const runningFrontend = new Function("canonical", `return (${body[1]});`);

	const running = { provider: "openrouter", model_id: "openai/gpt-5" };
	const other = { provider: "deepseek", model_id: "deepseek/deepseek-pro" };
	assert.equal(
		runningFrontend({ frontend: running, heldFrontend: null }),
		running,
		"a live pane answers with the authoritative frontend",
	);
	assert.equal(
		runningFrontend({ frontend: null, heldFrontend: running }),
		running,
		"a HELD pane answers with the held copy - the same value the strip paints",
	);
	assert.equal(
		runningFrontend({ frontend: null, heldFrontend: null }),
		null,
		"and a pane that never had a snapshot answers with nothing, not with a guess",
	);
	assert.notEqual(
		runningFrontend({ frontend: null, heldFrontend: running }),
		other,
		"which is what stops Enter from POSTing a model the session never ran",
	);

	/*
	 * AND EVERY READ ASKS IT THAT WAY. The reads that decided "the model this
	 * session is on" — the model picker, the effort picker, and the fast
	 * picker's dial (UX round 1, U2) — are pinned here so a later edit cannot
	 * quietly go back to the authoritative field at one of them — which is
	 * exactly how the two phases came apart.
	 *
	 * SEVEN CALLS, because the pin counts CALLS and not call sites: the three
	 * pickers above are two each (`effective_model` then `selected_model`) and the
	 * seventh is the reload receipt's title read (`ReloadPicker`'s `subject`, review
	 * R8) — same helper, same held-`frontend` pair, a different FIELD off the same
	 * reading. That read is what keeps the receipt naming the session the way the
	 * pane names it rather than falling back to the id on every live session, so it
	 * belongs in this set rather than beside it.
	 *
	 * #1299 adds an EIGHTH read for the conversation's CHOSEN effort while a
	 * fallback serves at another level (Max chosen, High in force). That read
	 * must use the same held/live snapshot, but it does not choose the running
	 * provider/model. Pin it separately: just raising the old count would hide
	 * losing one of the seven model/title reads behind the new effort read.
	 */
	const runningReads = source.match(/runningFrontend\(canonical\)/g) ?? [];
	const chosenEffortReads =
		source.match(/effortChosenRung\(runningFrontend\(canonical\)\)/g) ?? [];
	assert.equal(
		chosenEffortReads.length,
		1,
		"the chosen effort reads the same held/live frame as the running model",
	);
	assert.equal(
		runningReads.length - chosenEffortReads.length,
		7,
		"the seven running-model/title reads are retained independently of the chosen effort",
	);
	assert.match(
		source,
		/effortChosenRung\(runningFrontend\(canonical\)\)\s*\?\?\s*liveRung\s*\?\?\s*entities\.data\?\.current/,
		"chosen Max wins only for the effort selection; without it, use the live in-force rung then the entity read",
	);
	assert.doesNotMatch(
		source,
		/canonical\.frontend\?\.(effective_model|selected_model)/,
		"and no call site reads the authoritative frontend for the running model any more",
	);
});

/* ---- the mint: a pre-engaged runtime for a NEW chat ----------------------- */

/*
 * `ensureDraftWarm` is the first keystroke's half of the draft pre-engage: it
 * mints the id the pane's runtime is warmed on and, on send, the id `create`
 * adopts. The warm itself fires from the panel's hook once the minted id's own
 * subscription is open (pinned in `warm-session.test.mjs`); this file pins the
 * store's half - the capability gate, the stable receipt key, the drop rule,
 * and the create body's byte-identity when no mint happened.
 */

/** Flush the fire-and-forget mint's promise chain. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const MINTED = "d0d0d0d0d0d0";

/** The capability that publishes the draft routes, and nothing else. */
const advertiseDraftWarm = () =>
	useCanonicalSessionsStore.getState().setDraftWarmable(true);

/** Mint once and return the row's adopted id, with the transport answering. */
async function mintOnce(key, draftId = MINTED) {
	reply = (request) =>
		request.op === "sessions.draft"
			? { result: { draft_id: draftId } }
			: { result: {} };
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	return useCanonicalSessionsStore.getState().drafts[key].warmId;
}

test("the first keystroke mints a draft id, gated on the capability", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	const key = store.stageDraft();

	// Capability absent - the default, and every daemon that predates the routes:
	// no call at all, because a mint would spend a keystroke learning 404.
	useCanonicalSessionsStore.getState().setDraftWarmable(false);
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(wire().length, 0, "no capability, no mint call");

	advertiseDraftWarm();
	const id = await mintOnce(key);
	assert.equal(id, MINTED);
	assert.deepEqual(lastWire(), {
		path: "/v1/desktop/sessions/draft",
		method: "POST",
		body: { request_id: lastWire().body.request_id, cwd: CWD },
	});
	assert.match(lastWire().body.request_id, /^[0-9a-f-]{36}$/);

	// A second keystroke spends nothing: the id is already there.
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(wire().length, 1, "one mint per draft, not one per keystroke");
});

test("a lost answer is retried under the SAME receipt key, and the selection's drop re-mints fresh", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	const key = store.stageDraft();
	advertiseDraftWarm();

	// The transport loses the first two answers; the third lands.
	let attempts = 0;
	reply = (request) => {
		if (request.op !== "sessions.draft") return { result: {} };
		attempts += 1;
		if (attempts <= 2) throw new Error("lost response");
		return { result: { draft_id: MINTED } };
	};
	const mint = () => useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	mint();
	await settle();
	mint();
	await settle();
	const lost = wire();
	assert.equal(lost.length, 2, "two attempts, and nothing adopted");
	assert.equal(
		lost[0].body.request_id,
		lost[1].body.request_id,
		"ONE receipt key: the backend answers both with the same draft id",
	);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		undefined,
		"a lost answer adopts nothing",
	);
	mint();
	await settle();
	assert.equal(useCanonicalSessionsStore.getState().drafts[key].warmId, MINTED);

	/*
	 * THE DROP RULE. A model pick changes what the first turn will run, and v1
	 * does not re-aim a runtime it already engaged: the warm intent goes, and the
	 * next keystroke asks a FRESH question - re-asking under the old receipt key
	 * would return the previous selection's draft id (receipts replay the first
	 * answer), which is exactly the runtime the drop exists to abandon.
	 */
	const before = useCanonicalSessionsStore.getState().drafts[key];
	store.setDraftModel(key, PICKED);
	const dropped = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(dropped.warmId, undefined, "the pick drops the warm intent");
	assert.notEqual(
		dropped.draftRequestId,
		before.draftRequestId,
		"and the receipt key, so a re-mint cannot replay the superseded draft",
	);
	assert.notEqual(
		dropped.createRequestId,
		before.createRequestId,
		"the create's own key moves with the changed body, exactly as before",
	);
	const reminted = await mintOnce(key);
	assert.equal(reminted, MINTED, "the re-mint registers under the fresh key");
	assert.equal(lastWire().body.model, PICKED, "and asks for the NEW selection");
	assert.notEqual(
		lastWire().body.request_id,
		lost[0].body.request_id,
		"under a key the old receipt cannot answer",
	);
});

test("changing the staged directory drops the warm intent, and the re-mint asks for the new one", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	const key = store.stageDraft();
	advertiseDraftWarm();
	await mintOnce(key, "a1a1a1a1a1a1");
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		"a1a1a1a1a1a1",
	);

	const before =
		useCanonicalSessionsStore.getState().drafts[key].draftRequestId;
	useCanonicalSessionsStore.getState().setCwd("/tmp/other");
	const dropped = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(dropped.warmId, undefined, "a new directory is a new question");
	assert.notEqual(dropped.draftRequestId, before);
	const id = await mintOnce(key, "b2b2b2b2b2b2");
	assert.equal(id, "b2b2b2b2b2b2");
	assert.equal(lastWire().body.cwd, "/tmp/other");
});

test("an answer that arrives after the selection changed is not adopted", async () => {
	calls.length = 0;
	const original = globalThis.window.api.desktop.request;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	globalThis.window.api.desktop.request = async (request) => {
		calls.push(request);
		if (request.op === "sessions.draft") {
			await gate;
			return { status: 200, body: { result: { draft_id: "e1e1e1e1e1e1" } } };
		}
		return { status: 200, body: { result: {} } };
	};
	try {
		const store = useCanonicalSessionsStore.getState();
		store.setCwd(CWD);
		const key = store.stageDraft();
		advertiseDraftWarm();
		useCanonicalSessionsStore.getState().ensureDraftWarm(key);
		await settle();
		assert.equal(wire().length, 1, "the mint is in flight");

		// The user re-picks while the answer is in flight: the drop rule replaces
		// the receipt key, so this answer now belongs to a superseded question.
		store.setDraftModel(key, PICKED);
		release();
		await settle();
		await settle();
		assert.equal(
			useCanonicalSessionsStore.getState().drafts[key].warmId,
			undefined,
			"a superseded answer must not stamp the row",
		);
	} finally {
		globalThis.window.api.desktop.request = original;
	}
});

test("the send adopts the minted id, and a pane with no mint omits the field entirely", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	advertiseDraftWarm();
	reply = (request) => {
		if (request.op === "sessions.draft")
			return { result: { draft_id: "c3c3c3c3c3c3" } };
		if (request.op === "sessions.create")
			return {
				result: { session_id: "abcdef123456", binding: { kind: "none" } },
			};
		return { result: {} };
	};
	const key = store.stageDraft();
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	const admitted = await admitChatDraft(key, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(admitted, "abcdef123456");
	const create = wire().find((call) => call.path === "/v1/desktop/sessions");
	assert.equal(
		create?.body.draft_id,
		"c3c3c3c3c3c3",
		"the create adopts the pre-engaged draft",
	);

	// NO MINT (this pane never got a keystroke before the send): the body is the
	// one this app sent before the draft could be warmed - no key, not a null.
	calls.length = 0;
	const plainKey = store.stageDraft();
	await admitChatDraft(plainKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	const plainCreate = wire().find(
		(call) => call.path === "/v1/desktop/sessions",
	);
	assert.ok(
		!("draft_id" in plainCreate.body),
		"an unminted pane omits draft_id rather than sending null",
	);
});

test("the mint refuses where there is nothing to register", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	advertiseDraftWarm();

	// A row whose create already happened: a mint now would register an id
	// nothing will ever adopt.
	const sessioned = store.stageDraft();
	useCanonicalSessionsStore.getState().updateDraft(sessioned, {
		sessionId: "abcdef123456",
	});
	useCanonicalSessionsStore.getState().ensureDraftWarm(sessioned);
	await settle();
	assert.equal(wire().length, 0);

	// An empty staged directory fails the wire's own bound; there is nothing to
	// ask about yet.
	const dirless = store.stageDraft();
	useCanonicalSessionsStore.getState().setCwd("");
	useCanonicalSessionsStore.getState().ensureDraftWarm(dirless);
	await settle();
	assert.equal(wire().length, 0);

	// And a row that already holds an id mints nothing more.
	useCanonicalSessionsStore.getState().setCwd(CWD);
	const warm = store.stageDraft();
	await mintOnce(warm);
	assert.equal(wire().length, 1);
	useCanonicalSessionsStore.getState().ensureDraftWarm(warm);
	await settle();
	assert.equal(
		wire().length,
		1,
		"an id already in hand is not asked for twice",
	);
});

test("the minted id is stripped from what is persisted; the receipt key is not", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	advertiseDraftWarm();
	const key = store.stageDraft();
	await mintOnce(key);
	const state = useCanonicalSessionsStore.getState();
	assert.equal(
		state.drafts[key].warmId,
		MINTED,
		"in memory the row holds the id",
	);

	const persisted = useCanonicalSessionsStore.persist
		.getOptions()
		.partialize(state);
	assert.equal(
		persisted.drafts[key].warmId,
		undefined,
		"a reload cannot trust a registry entry it has no proof survives",
	);
	assert.equal(
		persisted.drafts[key].draftRequestId,
		state.drafts[key].draftRequestId,
		"but the receipt key persists: on a daemon that still holds the draft, the re-mint replays the same id",
	);
});

test("a cwd change drops the warm intent on INACTIVE draft rows too (review round 1, MAJOR-1)", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd("/x");
	advertiseDraftWarm();
	/*
	 * The reviewer's repro, in miniature: `cwd` is ONE value read by whatever
	 * pane mints and whatever pane sends, while agent/team-keyed rows are
	 * RE-USED by `stageDraft` when the user comes back to them. A warm left on
	 * an inactive row is a send waiting to adopt a runtime engaged for the
	 * previous directory, which is exactly what the drop rule exists to prevent.
	 */
	const agentKey = store.stageDraft({ kind: "agent", name: "agent-a" });
	assert.equal(await mintOnce(agentKey, "a1a1a1a1a1a1"), "a1a1a1a1a1a1");

	// Another pane becomes the active one; the directory then changes on it.
	const freshKey = store.stageDraft();
	assert.notEqual(freshKey, agentKey);
	useCanonicalSessionsStore.getState().setCwd("/y");
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[agentKey].warmId,
		undefined,
		"the INACTIVE row's stale warm must be gone: cwd is one value for every draft",
	);

	// Re-entering the reused row and sending must not adopt the /x runtime.
	calls.length = 0;
	reply = (request) =>
		request.op === "sessions.create"
			? {
					result: { session_id: "abcdef123456", binding: { kind: "none" } },
				}
			: { result: {} };
	store.stageDraft({ kind: "agent", name: "agent-a" });
	const admitted = await admitChatDraft(agentKey, {
		text: "hello",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: "/y",
	});
	assert.equal(admitted, "abcdef123456");
	const create = wire().find((call) => call.path === "/v1/desktop/sessions");
	assert.equal(create?.body.cwd, "/y");
	assert.ok(
		!("draft_id" in create.body),
		"no draft id: the /x warm was dropped, not adopted",
	);
});

test("the capability landing on a pane that already holds text re-arms the mint (review round 1, MINOR-1)", async () => {
	calls.length = 0;
	const store = useCanonicalSessionsStore.getState();
	store.setCwd(CWD);
	useCanonicalSessionsStore.getState().setDraftWarmable(false);
	const key = store.stageDraft();
	/*
	 * The cold-start race: the first keystroke's edge fires before the capability
	 * query answers, so the mint is refused - and the composer's edge is spent
	 * for the whole message. The pane's text is what says the intent is still
	 * there when the answer lands.
	 */
	useConversationInputStore.getState().setCurrentInput(key, "half a sentence");
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(
		wire().length,
		0,
		"no capability yet: nothing minted, nothing loud",
	);

	reply = (request) =>
		request.op === "sessions.draft"
			? { result: { draft_id: MINTED } }
			: { result: {} };
	useCanonicalSessionsStore.getState().setDraftWarmable(true);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		MINTED,
		"the arriving capability re-arms the mint for the text already typed",
	);
	assert.equal(
		wire().length,
		1,
		"exactly one mint: the same silent, receipt-stable call the edge makes",
	);

	// A pane with NO text still waits for its own keystroke.
	calls.length = 0;
	const empty = store.stageDraft();
	useCanonicalSessionsStore.getState().setDraftWarmable(false);
	useCanonicalSessionsStore.getState().setDraftWarmable(true);
	await settle();
	assert.equal(
		wire().length,
		0,
		"no text, no mint: the keystroke policy is intact",
	);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[empty].warmId,
		undefined,
	);
});
