import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE 2026-12-25 OPERATOR REPORT, AS STORE CONTRACTS.
 *
 * "He tried to send a message with a pasted screenshot; the send timed out ...
 * Pressing Send again then failed with: 'Pasted image could not be read (it may
 * have been moved or deleted), so this message was not sent.'" The retry had lost
 * the image.
 *
 * WHAT WAS WRONG. A pasted screenshot is a staged `blob:` preview URL plus a
 * pre-uploaded digest reference. At the optimistic echo the composer hands that
 * URL to the claim, and on a FAILED send `settleInFlight` revoked the preview.
 * `Send again` / `Edit` then re-encoded `draft.submittedAttachments` - a blob URL
 * whose registry entry was gone - which `encodeAttachments` reports as an
 * unreadable file, naming it "Pasted image". And persistence stripped every
 * `data:`/`blob:` entry from `submittedAttachments`, so a reload left `Edit` with
 * no attachment at all.
 *
 * THREE FACTS, ON THE REAL STORE AND THE REAL ENCODER:
 *
 *  1. after a failed send, the staged preview is STILL REGISTERED and
 *     `encodeAttachments(draft.submittedAttachments)` reports no failure - the
 *     exercise this file starts with (`unreadableAttachmentRefusal` was the
 *     operator's exact sentence before the fix);
 *  2. the persisted draft rewrites that URL to `artifact:<digest>` (the same
 *     spelling a restored composer image chip already uses) instead of dropping
 *     it, so a reload followed by `Send again` carries the picture and reuses the
 *     conversation the first attempt created rather than creating another
 *     "Untitled chat";
 *  3. a landed retry releases the preview; a draft that only holds a claim is not
 *     discarded by the composer's Clear (`clearMayDiscardDraft`).
 *
 * The node-level fixture mirrors `composer-send-failure.test.mjs`: the shipped
 * store and encoder are bundled and executed, with only the transport, the echo
 * registry and the window bridge faked. `stageImagePreviewUpload` runs for real,
 * so the blob preview and its multipart pre-upload are the shipped ones - which
 * is the point: a fake preview URL would not have the registry the bug is about.
 */

const values = new Map();
const RE_DESKTOP_API = /@shared\/api\/local-operator\/desktop-api/;
const RE_ECHO_HOOK = /@shared\/hooks\/use-canonical-session/;
const RE_ANY = /.*/;
const RAW_IMAGE = /blob:|data_b64|R0lGODlh/;
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

const calls = [];
const responses = [];
globalThis.__canonicalRequest = async (request) => {
	calls.push(request);
	// The catalogue read the create's answer issues is not a send: answer it
	// directly, exactly as `composer-send-failure.test.mjs` does.
	if (request.op === "sessions.list") return { sessions: [], truncated: false };
	const queued = responses.shift();
	if (queued instanceof Error) throw queued;
	return queued ?? {};
};

const echoes = [];
globalThis.__canonicalEcho = (event) => {
	echoes.push(event);
	return undefined;
};

const DIGEST = "d6ea66b4dc86094aa834bace5bb711ed";
const SESSION = "45ccf2db14c8";
const uploads = [];
globalThis.window = {
	api: {
		uploadAttachment: async (source) => {
			uploads.push(source);
			return {
				success: true,
				attachment: {
					digest: DIGEST,
					mime_type: source.mimeType,
					bytes: source.bytes.byteLength,
					name: source.name,
				},
			};
		},
	},
};

const bundle = await build({
	stdin: {
		contents: `
export {t} from "./src/i18n";
export * from "./src/renderer/src/shared/store/canonical-sessions-store";
export {useConversationInputStore, flushComposerDraftPersist} from "./src/renderer/src/shared/store/conversation-input-store";
export {
  encodeAttachments,
  stageImagePreviewUpload,
  stagedImagePreviewPromise,
  __resetStagedImagePreviews,
  rememberPersistedImageRefMeta,
} from "./src/renderer/src/features/chat/utils/attachment-encode";
export {isStagedImagePreviewUrl, parseStagedImageRefPath} from "./src/renderer/src/features/chat/utils/staged-image-meta";
export {unreadableAttachmentRefusal} from "./src/renderer/src/features/chat/utils/attachment-read";
export {durableClaimAttachments, claimAttachmentPaths, clearMayDiscardDraft} from "./src/renderer/src/features/chat/draft-claim-media";
export {unsentSessionTitles} from "./src/renderer/src/features/chat/draft-rows";
export {resolveChatTitle} from "./src/renderer/src/features/chat/chat-title";
export {DesktopControlError, UserFacingError} from "@shared/api/local-operator/desktop-api";
export {DESKTOP_DEADLINE_EXCEEDED_CODE} from "./src/shared/desktop-contract";
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	plugins: [
		{
			name: "draft-attachment-retention-fixture",
			setup(builder) {
				builder.onResolve({ filter: RE_DESKTOP_API }, () => ({
					path: "transport",
					namespace: "fixture",
				}));
				builder.onLoad({ filter: RE_ANY, namespace: "fixture" }, () => ({
					contents: `export {DesktopControlError, UserFacingError, userFacingMessage} from ${JSON.stringify(
						`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
					)}
export const desktopResult = request => globalThis.__canonicalRequest(request);`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve({ filter: RE_ECHO_HOOK }, () => ({
					path: "echo",
					namespace: "echo-fixture",
				}));
				builder.onLoad({ filter: RE_ANY, namespace: "echo-fixture" }, () => ({
					contents: `const registry = new Map();
globalThis.__pendingSendRegistry = registry;
export const paintPendingSend = (identity, send) => {
  globalThis.__canonicalEcho({ kind: "echo", sessionId: identity, id: send.id });
  let entries = registry.get(identity);
  if (!entries) { entries = new Map(); registry.set(identity, entries); }
  entries.set(send.id, { identity, id: send.id, text: send.text, images: send.images, settled: send.settled });
};
export const settlePendingSend = (identity, id) => {
  const entry = registry.get(identity)?.get(id);
  if (entry) entry.settled = true;
};
export const hasPendingSend = (identity, id) => Boolean(registry.get(identity)?.has(id));
export const pendingSendForView = (identity) => {
  const entries = registry.get(identity);
  if (!entries) return null;
  return [...entries.values()].find((entry) => entry.settled !== true) ?? null;
};
export const movePendingSendIdentity = (from, to) => {
  if (from === to) return;
  const entries = registry.get(from);
  if (!entries) return;
  registry.delete(from);
  const destination = registry.get(to) ?? new Map();
  for (const [id, entry] of entries) { entry.identity = to; destination.set(id, entry); }
  registry.set(to, destination);
};
export const replacePendingSendText = (identity, id, text) => {
  const entry = registry.get(identity)?.get(id);
  if (entry) entry.text = text;
};
export const resolvePendingSend = (identity, id) => {
  const entries = registry.get(identity);
  if (!entries) return;
  entries.delete(id);
  if (entries.size === 0) registry.delete(identity);
};
export const discardPendingSends = (identity) => { registry.delete(identity); };
export const retractLocalEcho = (sessionId, id) => { resolvePendingSend(sessionId, id); return "queued"; };
export const retractPendingUser = () => {};
export const peekLocalEcho = () => "unseen";
export const discardPendingEchoes = (identity) => { registry.delete(identity); };`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});
const module = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	t,
	admitChatDraft,
	composerIdentityFor,
	useCanonicalSessionsStore,
	useConversationInputStore,
	flushComposerDraftPersist,
	encodeAttachments,
	stageImagePreviewUpload,
	stagedImagePreviewPromise,
	__resetStagedImagePreviews,
	rememberPersistedImageRefMeta,
	isStagedImagePreviewUrl,
	parseStagedImageRefPath,
	unreadableAttachmentRefusal,
	durableClaimAttachments,
	claimAttachmentPaths,
	clearMayDiscardDraft,
	unsentSessionTitles,
	resolveChatTitle,
	DesktopControlError,
	DESKTOP_DEADLINE_EXCEEDED_CODE,
} = module;

const TEXT =
	"I noticed the favicon for the local operator site is low res when pulled by the local operator UI";

function reset() {
	// One-shot deadline refusals: these cases assert retention AFTER a failed
	// attempt and queue one response per press, so they opt out of the send
	// path's automatic transient-retry horizon (as composer-send-failure does).
	module.__resetAdmissionSignals?.();
	module.__setSendRetryTimingsForTests?.({ horizonMs: 0 });
	calls.length = 0;
	echoes.length = 0;
	responses.length = 0;
	uploads.length = 0;
	values.clear();
	__resetStagedImagePreviews();
	globalThis.__pendingSendRegistry?.clear();
	useCanonicalSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		activeDraftKey: null,
		drafts: {},
		draftsUndo: null,
		validatingSessionId: null,
		error: null,
	});
	useConversationInputStore.setState({ inputByConversation: {} });
}

/** A tiny real PNG file: small enough that the budget ladder leaves it alone. */
function shotFile() {
	const bytes = new Uint8Array([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
		0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	]);
	return new File([bytes], "shot.png", { type: "image/png" });
}

function draftRow(key) {
	return useCanonicalSessionsStore.getState().drafts[key];
}

/**
 * The press, as the shipped send path composes it: stage the paste, encode the
 * composer's attachment list into the wire's two halves, then admit the draft.
 * Returns the preview URL and the first attempt's wire images.
 */
async function press(
	draftKey,
	{ failWithDeadline = true, file = shotFile() } = {},
) {
	const preview = stageImagePreviewUpload(file);
	assert.ok(preview, "stageImagePreviewUpload returned a preview URL");
	assert.equal(preview.startsWith("blob:"), true);
	const previewRef = await stagedImagePreviewPromise(preview);
	assert.ok(
		previewRef,
		"the multipart pre-upload resolved to a digest reference",
	);
	const encoded = await encodeAttachments([preview], TEXT, { imageRefs: true });
	assert.deepEqual(encoded.failures, []);
	assert.equal(encoded.images.length, 1);
	assert.equal(encoded.images[0].digest, DIGEST);
	const chip = { id: "chip-1", path: preview };
	useConversationInputStore.getState().addAttachment(draftKey, chip);
	useConversationInputStore.getState().setCurrentInput(draftKey, TEXT);
	// What the composer does at the optimistic echo: the box and its chip leave
	// the row and are recorded as in flight. This is the state `settleInFlight`
	// acts on - without it the failure path would have nothing to release or
	// retain, and the test would not be the operator's sequence.
	useConversationInputStore
		.getState()
		.beginInFlight(
			draftKey,
			{ text: TEXT, attachments: [chip], replies: [] },
			true,
		);
	responses.push({ session_id: SESSION });
	responses.push(
		failWithDeadline
			? new DesktopControlError(
					504,
					"deadline_exceeded",
					undefined,
					DESKTOP_DEADLINE_EXCEEDED_CODE,
				)
			: {},
	);
	const admitted = admitChatDraft(
		draftKey,
		{
			text: TEXT,
			attachments: [preview],
			images: encoded.images,
			mode: "prompt",
			cwd: "/tmp",
		},
		undefined,
	);
	return { preview, encoded, admitted };
}

/** Read the persisted canonical state the way a reload would. */
function persistedCanonical() {
	const raw = values.get("canonical-sessions-storage");
	assert.ok(raw, "canonical state was persisted");
	return JSON.parse(raw).state;
}

/* ------------------------------------------------------------------ 1. live */

test("a failed send keeps its staged preview, so Send again can encode the screenshot again", async () => {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);

	const draft = draftRow(key);
	assert.equal(draft.admissionAttempted, true);
	assert.equal(draft.errorCode, "deadline_exceeded");
	assert.equal(draft.submittedAttachments?.length, 1);
	assert.equal(
		draft.submittedAttachments[0],
		preview,
		"the claim keeps the URL the composer handed over",
	);

	// `Send again` re-encodes `deliveryTurn.attachments` - the claim's own list.
	const retry = await encodeAttachments(draft.submittedAttachments, TEXT, {
		imageRefs: true,
	});
	assert.deepEqual(
		retry.failures,
		[],
		`the operator's retry sentence was: ${unreadableAttachmentRefusal(retry.failures) ?? "(none)"}`,
	);
	assert.equal(retry.images.length, 1);
	assert.equal(
		retry.images[0].digest,
		DIGEST,
		"the retry resolves the same uploaded reference the first attempt sent",
	);
	assert.notEqual(
		unreadableAttachmentRefusal(retry.failures),
		"Pasted image could not be read (it may have been moved or deleted), so this message was not sent. Attach it again, or remove it from the draft.",
	);
	assert.equal(
		isStagedImagePreviewUrl(preview),
		true,
		"the failed settle retained the staged preview instead of revoking it",
	);
});

async function timedOutEdit() {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	const draft = draftRow(key);
	const id = composerIdentityFor(key, draft.sessionId);
	const input = useConversationInputStore.getState();
	input.returnPayload(id, {
		text: draft.submittedText,
		attachments: draft.submittedAttachments,
		replies: [],
	});
	const row = () =>
		useConversationInputStore.getState().inputByConversation[id];
	assert.deepEqual(
		row().attachments.map((chip) => chip.path),
		[preview],
	);
	const retry = async () => {
		const attachments = draft.submittedAttachments;
		const { images, failures } = await encodeAttachments(attachments, TEXT, {
			imageRefs: true,
		});
		assert.deepEqual(failures, []);
		responses.push({});
		await admitChatDraft(key, {
			text: TEXT,
			attachments,
			images,
			mode: "prompt",
			cwd: "/tmp",
		});
		assert.equal(draftRow(key), undefined);
	};
	return { input, id, preview, row, retry };
}

test("Edit hands the screenshot back as a live chip whose re-send still encodes", async () => {
	const { row } = await timedOutEdit();
	const encoded = await encodeAttachments(
		row().attachments.map((chip) => chip.path),
		row().currentInput,
		{ imageRefs: true },
	);
	assert.deepEqual(encoded.failures, []);
	assert.equal(encoded.images[0].digest, DIGEST);
});

test("removing an edited chip leaves the timed-out original retryable", async () => {
	const { input, id, row, preview, retry } = await timedOutEdit();
	input.removeAttachment(id, row().attachments[0].id);
	await retry();
	await assert.rejects(fetch(preview));
});

test("retrying the original leaves a changed Edit sendable until Clear", async () => {
	const { input, id, row, preview, retry } = await timedOutEdit();
	input.setCurrentInput(id, "a different message");
	await retry();
	assert.equal(row().currentInput, "a different message");
	const encoded = await encodeAttachments(
		row().attachments.map((chip) => chip.path),
		row().currentInput,
		{ imageRefs: true },
	);
	assert.deepEqual(encoded.failures, []);
	assert.equal(encoded.images[0].digest, DIGEST);
	flushComposerDraftPersist();
	const saved = JSON.parse(values.get("conversation-input-store")).state
		.inputByConversation[id];
	assert.deepEqual(saved.attachments, [
		{
			id: row().attachments[0].id,
			path: `artifact:${DIGEST}`,
			digest: DIGEST,
			mimeType: "image/png",
			bytes: shotFile().size,
		},
	]);
	input.clearComposer(id);
	await assert.rejects(fetch(preview));
});

test("a server receipt retires the failed claim's staged bytes", async () => {
	reset();
	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	store.resolveHeldFromServer(
		SESSION,
		[{ id: draftRow(key).admissionRequestId }],
		false,
	);
	assert.equal(draftRow(key).submittedText, undefined);
	await assert.rejects(fetch(preview));
});

test("discard keeps staged bytes for Undo only until its offer is replaced", async () => {
	reset();
	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	store.discardDraft(key);
	assert.equal((await fetch(preview)).ok, true);
	store.restoreDraftsUndo();
	assert.equal(draftRow(key).submittedAttachments[0], preview);
	assert.equal((await fetch(preview)).ok, true);
	store.discardDrafts([key]);
	const second = store.stageDraft(undefined, true);
	const unsent = stageImagePreviewUpload(shotFile());
	useConversationInputStore
		.getState()
		.addAttachment(second, { id: "next", path: unsent });
	store.discardDraft(second);
	await assert.rejects(fetch(preview));
	assert.equal((await fetch(unsent)).ok, true);
	store.setDraftsUndo(null);
	await assert.rejects(fetch(unsent));
});

/* ------------------------------------------------------------- 2. persistence */

// As in chat-page's send(), not the pre-upload's warm metadata cache.
function seedImageRefs(draft) {
	for (const image of draft.submittedImages ?? []) {
		if ("digest" in image)
			rememberPersistedImageRefMeta(image.digest, image.mime_type, image.bytes);
	}
}

test("cold Edit after proven non-delivery keeps GIF MIME and size, not the File", async () => {
	reset();
	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft(undefined, true);
	const gif = Buffer.from(
		"R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
		"base64",
	);
	const file = new File([gif], "tiny.gif", { type: "image/gif" });
	const { preview, admitted } = await press(key, { file });
	await assert.rejects(admitted);
	const first = draftRow(key).admissionRequestId;
	store.resolveHeldFromServer(SESSION, [{ id: "older", ts: 1 }], true);
	assert.equal(draftRow(key).undelivered?.recordId, first);
	assert.notEqual(draftRow(key).admissionRequestId, first);
	await assert.rejects(fetch(preview));
	assert.doesNotMatch(values.get("canonical-sessions-storage"), RAW_IMAGE);
	__resetStagedImagePreviews();
	await useCanonicalSessionsStore.persist.rehydrate();
	const { text, attachments } = draftRow(key).undelivered;
	assert.deepEqual(attachments, [`artifact:${DIGEST}`]);
	const id = composerIdentityFor(key, SESSION);
	useConversationInputStore
		.getState()
		.returnPayload(id, { text, attachments, replies: [] });
	store.updateDraft(key, { undelivered: undefined });
	seedImageRefs(draftRow(key));
	const row = useConversationInputStore.getState().inputByConversation[id];
	const encoded = await encodeAttachments(
		row.attachments.map((chip) => chip.path),
		text,
		{ imageRefs: true },
	);
	assert.deepEqual(encoded.failures, []);
	assert.deepEqual(encoded.images, [
		{ digest: DIGEST, mime_type: file.type, bytes: file.size },
	]);
});

test("a failed claim persists a durable artifact attachment, not an empty list", async () => {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	flushComposerDraftPersist();

	const persisted = persistedCanonical();
	const stored = persisted.drafts[key];
	assert.equal(stored.sessionId, SESSION);
	assert.deepEqual(
		stored.submittedAttachments,
		[`artifact:${DIGEST}`],
		"the blob URL is rewritten to the digest spelling a reload can still resolve",
	);
	assert.deepEqual(stored.submittedImages, [
		{ digest: DIGEST, mime_type: "image/png", bytes: shotFile().size },
	]);
	assert.equal(
		persisted.drafts[key].submittedAttachments.includes(preview),
		false,
		"the ephemeral blob URL is not what reaches disk",
	);
});

test("durableClaimAttachments pairs image attachments with their pinned digest images in order", () => {
	const images = [
		{ digest: "a".repeat(32), mime_type: "image/png", bytes: 1 },
		{ digest: "b".repeat(32), mime_type: "image/jpeg", bytes: 2 },
	];
	assert.deepEqual(
		durableClaimAttachments(
			[
				"blob:one",
				"/tmp/report.pdf",
				"data:image/png;base64,AAAA",
				"/tmp/real.png",
			],
			images,
		),
		[
			`artifact:${"a".repeat(32)}`,
			"/tmp/report.pdf",
			`artifact:${"b".repeat(32)}`,
			"/tmp/real.png",
		],
		"only ephemeral image URLs are rewritten; disk paths and non-images pass through",
	);
	// Inline-only uploads (no digest) keep the old spelling, which the strip drops.
	assert.deepEqual(
		durableClaimAttachments(
			["data:image/png;base64,AAAA"],
			[{ data_b64: "AAAA", mime_type: "image/png" }],
		),
		["data:image/png;base64,AAAA"],
	);
});

/* -------------------------------------------------------------- 3. after reload */

test("a reloaded failed draft retries with its screenshot and reuses its conversation", async () => {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	const before = draftRow(key);
	const admissionRequestId = before.admissionRequestId;
	const originalCreateCalls = calls.filter(
		(c) => c.op === "sessions.create",
	).length;
	assert.equal(originalCreateCalls, 1);

	// A reload: process memory (the preview registry, the encoder's metadata and
	// both stores' in-memory state) is gone; only localStorage survives.
	__resetStagedImagePreviews();
	globalThis.__pendingSendRegistry.clear();
	const savedCanonical = values.get("canonical-sessions-storage");
	const savedComposer = values.get("conversation-input-store");
	assert.ok(savedCanonical);
	useCanonicalSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		activeDraftKey: null,
		drafts: {},
	});
	useConversationInputStore.setState({ inputByConversation: {} });
	// The reset above is itself a store write; the reload's disk is the state
	// captured before it, put back as a fresh process would find it.
	values.set("canonical-sessions-storage", savedCanonical);
	if (savedComposer !== undefined)
		values.set("conversation-input-store", savedComposer);
	await useCanonicalSessionsStore.persist.rehydrate();
	await useConversationInputStore.persist.rehydrate();

	const reloaded = draftRow(key);
	assert.ok(reloaded, "the failed draft came back from disk");
	assert.equal(reloaded.sessionId, SESSION);
	assert.deepEqual(reloaded.submittedAttachments, [`artifact:${DIGEST}`]);
	assert.equal(
		parseStagedImageRefPath(reloaded.submittedAttachments[0]),
		DIGEST,
	);
	assert.equal(
		isStagedImagePreviewUrl(preview),
		false,
		"the old blob URL is dead",
	);

	seedImageRefs(reloaded);
	const encoded = await encodeAttachments(
		reloaded.submittedAttachments,
		reloaded.submittedText,
		{ imageRefs: true },
	);
	assert.deepEqual(encoded.failures, []);
	assert.deepEqual(encoded.images, [
		{ digest: DIGEST, mime_type: "image/png", bytes: shotFile().size },
	]);

	// `Send again` after the reload: the unchanged payload replays under the same
	// admission id and reuses the session the first attempt created.
	calls.length = 0;
	responses.push({});
	await admitChatDraft(
		key,
		{
			text: reloaded.submittedText,
			attachments: reloaded.submittedAttachments,
			images: encoded.images,
			mode: "prompt",
			cwd: "/tmp",
		},
		undefined,
	);
	const created = calls.filter((c) => c.op === "sessions.create");
	assert.equal(
		created.length,
		0,
		"a retry of the same failed draft must not allocate another session",
	);
	const messages = calls.filter((c) => c.op === "sessions.message");
	assert.equal(messages.length, 1);
	assert.equal(
		messages[0].requestId,
		admissionRequestId,
		"the retry replays the first attempt's id so a landed message cannot duplicate",
	);
	assert.equal(
		messages[0].images?.[0]?.digest,
		DIGEST,
		"the screenshot rides again",
	);
	assert.equal(draftRow(key), undefined, "the landed send retires the draft");
});

test("a failed claim that lands on retry releases its retained preview", async () => {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	const { preview, admitted } = await press(key);
	await assert.rejects(admitted);
	assert.equal(isStagedImagePreviewUrl(preview), true);

	responses.push({});
	await admitChatDraft(
		key,
		{
			text: TEXT,
			attachments: [preview],
			images: [
				{ digest: DIGEST, mime_type: "image/png", bytes: shotFile().size },
			],
			mode: "prompt",
			cwd: "/tmp",
		},
		undefined,
	);
	assert.equal(draftRow(key), undefined);
	assert.equal(
		isStagedImagePreviewUrl(preview),
		false,
		"finishDraft releases the preview a failed attempt had pinned",
	);
});

/* ------------------------------------------------------------------- 4. clear */

test("Clear keeps the only copy: a draft holding a failed claim is not discarded", () => {
	assert.equal(clearMayDiscardDraft(undefined), true);
	assert.equal(clearMayDiscardDraft({}), true);
	assert.equal(
		clearMayDiscardDraft({ submittedText: TEXT }),
		false,
		"Clear empties the composer, it does not delete a claim that is the only copy",
	);
	assert.equal(
		clearMayDiscardDraft({
			undelivered: { recordId: "r", text: TEXT, attachments: [] },
		}),
		false,
		"nor a resolved-undelivered message's row",
	);
});

/* ------------------------------------------------------------------- 5. titles */

test("an unsent session is titled from its draft, not left as Untitled chat", () => {
	reset();
	const key = useCanonicalSessionsStore.getState().stageDraft(undefined, true);
	// The failed-send state under test, on a draft that has learned its session.
	useCanonicalSessionsStore.getState().updateDraft(key, {
		sessionId: SESSION,
		submittedText: TEXT,
		pending: false,
		error: "Couldn't confirm your message was sent. Sending it again is safe.",
		errorCode: "deadline_exceeded",
	});
	const titles = unsentSessionTitles(
		useCanonicalSessionsStore.getState().drafts,
	);
	assert.ok(
		titles[SESSION]?.startsWith(
			"Draft: I noticed the favicon for the local operator",
		),
	);
	assert.notEqual(
		titles[SESSION],
		t("ui.chat.canonical.untitled"),
		"the operator's two look-alike 'Untitled chat' rows were the report",
	);
	assert.equal(
		resolveChatTitle({
			draftKey: key,
			draftSessionId: SESSION,
			draftTarget: "lopdev",
			draftClaimTitle: titles[SESSION],
			catalogueTitle: "",
		}),
		titles[SESSION],
		"the pane header agrees with the row it sits over",
	);
	// A real title outranks the draft label once the owner names the chat.
	assert.equal(
		resolveChatTitle({
			draftKey: key,
			draftSessionId: SESSION,
			draftTarget: "lopdev",
			draftClaimTitle: titles[SESSION],
			catalogueTitle: "Favicon resolution",
		}),
		"Favicon resolution",
	);
	// And a pending first send keeps the first-send name it had.
	assert.equal(
		resolveChatTitle({
			draftKey: key,
			draftSessionId: SESSION,
			draftClaimTitle: titles[SESSION],
			firstSendTitle: "New chat",
		}),
		"New chat",
	);
	// The claim helper covers both places a failed attachment list can live.
	assert.deepEqual(
		claimAttachmentPaths({
			submittedAttachments: ["blob:a"],
			undelivered: { recordId: "r", text: "", attachments: ["artifact:b"] },
		}),
		["blob:a", "artifact:b"],
	);
});
